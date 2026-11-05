import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3851 — the internal tool `app:internal:create-invoice-test-data` seeds GKV and PKV test
 * invoices that match today's overdue windows (21 d GKV, 30 d PKV, 14 d Reminded → Inkasso), each
 * with a case just short of its deadline.
 *
 * READ-ONLY, from the RECORD of the developer's 13 Oct 2026 run: the seed (13:28:23 UTC) and the real
 * `app:invoice:check-overdue` (13:33:40 UTC) are console commands, so the eight invoices they left
 * (ids 928–935) and their `invoice_logs` are read instead. The invoice's own creation entry dates the
 * seed, so every age is measured against it, never against today.
 */

const API = 'https://api.staging.therapios.de';
const DAY = 86_400_000;
const GKV_WINDOW = 21, PKV_WINDOW = 30, DC_WINDOW = 14;

/** AC1's table: invoice id, number, VO insurance, the date field the case ages, its age, the result. */
const CASES = [
  { id: 928, nr: 'TEST-GKV-OVERDUE-001', ins: 'public', field: 'sentDate', age: 22, after: 'overdue' },
  { id: 929, nr: 'TEST-GKV-NOT-YET-002', ins: 'public', field: 'sentDate', age: 20, after: 'sent' },
  { id: 930, nr: 'TEST-PKV-OVERDUE-003', ins: 'private', field: 'sentDate', age: 31, after: 'overdue' },
  { id: 931, nr: 'TEST-PKV-NOT-YET-004', ins: 'private', field: 'sentDate', age: 29, after: 'sent' },
  { id: 932, nr: 'TEST-PKV-TO-DC-005', ins: 'private', field: 'remindedDate', age: 15, after: 'to_send_to_dc' },
  { id: 933, nr: 'TEST-PKV-REM-NOT-006', ins: 'private', field: 'remindedDate', age: 10, after: 'reminded' },
] as const;
const ON_HOLD = { id: 934, nr: 'TEST-ONHOLD-003' };
const HELD = { id: 935, nr: 'TEST-HOLD-006' };

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const invoice = async (id: number) => {
    const inv = await get(`/invoices/${id}`);
    const logs = ((await get(`/invoice_logs?invoice=${id}&itemsPerPage=100`)).member ?? [])
      .sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt));
    const vo = await get(inv.prescription);
    const created = logs.find((l: any) => l.type === 'invoice_created');
    return { inv, logs, vo, createdAt: Date.parse(created.createdAt), moves: logs.filter((l: any) => l.type === 'status_change') };
  };
  return { invoice };
}

const days = (from: string, to: number) => Math.floor((to - Date.parse(from)) / DAY);

test.describe('#3851 invoice test-data tool matches the current windows', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 — the six cases were seeded at the ages and on the insurance types of the table', { tag: ['@SuperAdmin', '@InvoiceSeed3851', '@ReadOnly'] }, async ({ request }) => {
    const { invoice } = await api(request);
    for (const c of CASES) {
      const { inv, vo, createdAt } = await invoice(c.id);
      expect(inv.invoiceNumber, `${c.id}`).toBe(c.nr);
      expect(vo.insuranceType, `${c.nr} VO ${vo.prescriptionId}`).toBe(c.ins);
      expect(days(inv[c.field], createdAt), `${c.nr} ${c.field} age at seeding`).toBe(c.age);
      console.log(`${c.nr}  VO ${vo.prescriptionId} (${vo.insuranceType})  ${c.field} ${inv[c.field].slice(0, 10)} = ${c.age} d at seeding`);
    }
  });

  test('AC1 — the real overdue run moved cases 1, 3, 5 and left 2, 4, 6 alone', { tag: ['@SuperAdmin', '@InvoiceSeed3851', '@ReadOnly'] }, async ({ request }) => {
    const { invoice } = await api(request);
    const all = await Promise.all(CASES.map(async (c) => ({ c, ...(await invoice(c.id)) })));
    // The developer's real run is the one moment cases 1, 3 and 5 all moved.
    const run = all.find((x) => x.c.id === 928)!.moves[0]?.createdAt;
    expect(run, 'case 1 moved').toBeTruthy();
    for (const { c, inv, moves, createdAt } of all) {
      const atRun = moves.filter((m: any) => m.createdAt === run);
      if (c.after === 'sent' || c.after === 'reminded') {
        expect(atRun, `${c.nr} untouched by the run at ${run}`).toHaveLength(0);
        // Any later move must come from its window running out, never before.
        for (const m of moves) {
          const age = days(inv[c.field], Date.parse(m.createdAt));
          const window = c.field === 'remindedDate' ? DC_WINDOW : c.ins === 'private' ? PKV_WINDOW : GKV_WINDOW;
          expect(age, `${c.nr} moved at ${m.createdAt}, ${age} d`).toBeGreaterThanOrEqual(window);
          console.log(`${c.nr}: later nightly move at ${m.createdAt} (${age} d against ${window}) → now ${inv.status}`);
        }
        if (moves.length === 0) expect(inv.status, c.nr).toBe(c.after);
      } else {
        expect(atRun, `${c.nr} moved by the run`).toHaveLength(1);
        expect(moves, `${c.nr} moved once`).toHaveLength(1);
        expect(inv.status, c.nr).toBe(c.after);
      }
      expect(createdAt).toBeLessThan(Date.parse(run));
    }
    console.log(`real run ${run}: moved ${all.filter((x) => x.moves.some((m: any) => m.createdAt === run)).map((x) => x.c.nr).join(', ')}`);
  });

  test('Out of Scope — the two on-hold cases keep their numbers and are not moved early', { tag: ['@SuperAdmin', '@InvoiceSeed3851', '@ReadOnly'] }, async ({ request }) => {
    const { invoice } = await api(request);
    const h = await invoice(ON_HOLD.id);
    expect(h.inv.invoiceNumber).toBe(ON_HOLD.nr);
    expect(h.vo.insuranceType).toBe('public');
    expect(days(h.inv.sentDate, h.createdAt)).toBe(20);
    expect(h.inv.totalOnHoldDays).toBe(7);
    for (const m of h.moves) expect(days(h.inv.sentDate, Date.parse(m.createdAt)) - 7, `${ON_HOLD.nr} effective age at its move`).toBeGreaterThanOrEqual(GKV_WINDOW);
    const held = await invoice(HELD.id);
    expect(held.inv.invoiceNumber).toBe(HELD.nr);
    expect(held.inv.status).toBe('on_hold');
    expect(held.moves).toHaveLength(0);
    console.log(`${ON_HOLD.nr} ${h.inv.status} (${h.moves.length} moves); ${HELD.nr} ${held.inv.status}`);
  });
});
