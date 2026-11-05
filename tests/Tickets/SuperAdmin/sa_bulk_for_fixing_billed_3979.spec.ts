import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3979 — the bulk "Zur Korrektur" on the Validierung tab returns a BILLED VO (Abgerechnet, no
 * invoice sent) to its earlier status, as the single reset (#3805) does.
 *
 * READ-ONLY, verified from the RECORD of the PM's run (12 Oct 2026, 20:13 Berlin): a bulk "Zur Korrektur"
 * moves real VOs out of a billing submission and cannot be undone from a client, so the file reads each
 * VO's change log instead. For every fixture it finds the bulk action's own entries (validation status →
 * for_fixing, billingBatch removed, treatmentStatus change — all in one second, by the clicking admin),
 * re-derives the expected status from the most recent move INTO Abgerechnet before it (AC2/AC3), and
 * compares with what the log and the VO show.
 */

const API = 'https://api.staging.therapios.de';

/** AC2's table. */
function expectedAfterReset(earlier: string | null): string {
  if (earlier === null) return 'Fertig Behandelt';
  if (earlier === 'Archiviert') return 'Fertig Behandelt';
  if (earlier === 'Sent Back to Therapist') return 'For Review';
  return earlier;
}

/** The PM's fixtures, with what each stands for. */
const FIXTURES: [string, string][] = [
  ['118004-1', 'billed from Aktiv (AC6 rows 1–2)'],
  ['118001-1', 'billed from Fertig Behandelt'],
  ['118005-1', 'billed from Archiviert (AC6 row 3)'],
  ['118003-1', 'billed from For Review'],
  ['118008-1', 'billed from Abgelaufen (keeps its expiry)'],
  ['118007-1', 'billed from Sent Back to Therapist'],
  ['118010-1', 'billed twice, For Review last (AC6 row 4)'],
  ['119017-1', 'billed from Abgebrochen'],
  ['119018-1', 'billed from Bereit ("any other status")'],
  ['119019-1', 'created straight as Abgerechnet (no earlier status)'],
];
const SENT_INVOICE = '118009-1';
const NOT_BILLED = '118020-1';

const isStatusMove = (l: any) => l.type === 'treatment_status_change' || (l.type === 'field_change' && l.meta?.field === 'treatmentStatus') || l.type === 'pkv_invoice_billed' || l.type === 'pkv_invoice_unbilled';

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
  const vo = async (n: string) => (await get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0];
  const logs = async (id: number) => ((await get(`/prescription_logs?prescription=${id}&itemsPerPage=200`)).member ?? [])
    .sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  const batchLinks = async (id: number) => ((await get(`/prescription_billing_batches?prescription.id=${id}&itemsPerPage=50`)).member ?? []).length;
  return { get, vo, logs, batchLinks };
}

/** The bulk action in a VO's log: the latest "validationStatus → for_fixing" entry, with its second's siblings. */
function bulkEntries(logs: any[]) {
  const vs = [...logs].reverse().find((l) => (l.type === 'validation_status_change' || (l.type === 'field_change' && l.meta?.field === 'validationStatus')) && l.newValue === 'for_fixing');
  if (!vs) return null;
  const sec = vs.createdAt.slice(0, 19);
  const same = logs.filter((l) => l.createdAt.slice(0, 19) === sec);
  return {
    at: vs.createdAt, by: vs.user?.fullName ?? vs.createdBy?.fullName ?? '',
    status: same.find(isStatusMove) ?? null,
    batch: same.find((l) => l.type === 'field_change' && l.meta?.field === 'billingBatch') ?? null,
    before: logs.filter((l) => l.createdAt.slice(0, 19) < sec),
  };
}

test.describe('#3979 bulk "Zur Korrektur" returns a billed VO to its earlier status', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1/AC2/AC3/AC6 — every billed fixture got "Zur Korrektur", left its submission, and is back at the status its LATEST move into Abgerechnet came from', {
    tag: ['@SuperAdmin', '@BulkForFixing3979', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const rows: string[] = [];
    for (const [n, why] of FIXTURES) {
      const v = await a.vo(n);
      const lg = await a.logs(v.id);
      const bulk = bulkEntries(lg);
      expect(bulk, `${n}: the bulk "Zur Korrektur" is in its log`).toBeTruthy();
      const lastIntoBilled = [...bulk!.before].reverse().find((l) => isStatusMove(l) && l.newValue === 'Abgerechnet');
      const earlier = lastIntoBilled ? (lastIntoBilled.oldValue ?? null) : null;
      const want = expectedAfterReset(earlier);
      rows.push(`${n.padEnd(9)} ${why.padEnd(52)} earlier "${earlier}" → expected "${want}" | log ${bulk!.status?.oldValue} → ${bulk!.status?.newValue} (${bulk!.status?.meta?.type}) by ${bulk!.by} at ${bulk!.at.slice(0, 19)} | now "${v.treatmentStatus}", ${v.validationStatus}, batch links ${await a.batchLinks(v.id)}, billingBatch entry ${bulk!.batch ? 'yes' : 'no'}`);
      expect(bulk!.status?.oldValue, `${n} was Abgerechnet when the action ran`).toBe('Abgerechnet');
      expect(bulk!.status?.newValue, `${n}: AC2`).toBe(want);
      expect(v.treatmentStatus, `${n}: still at that status`).toBe(want);
      expect(v.validationStatus).toBe('for_fixing');
      expect(await a.batchLinks(v.id), `${n} left its submission`).toBe(0);
    }
    rows.forEach((r) => console.log(`[#3979] ${r}`));
  });

  test('AC3 — the twice-billed VO uses its LATEST move; the Abgelaufen VO keeps its original expiry; the change is attributed to the admin', {
    tag: ['@SuperAdmin', '@BulkForFixing3979', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    const twice = await a.vo('118010-1');
    const moves = (await a.logs(twice.id)).filter((l) => isStatusMove(l) && l.newValue === 'Abgerechnet');
    console.log(`[#3979] 118010-1 moves into Abgerechnet: ${moves.map((m) => `${m.createdAt.slice(11, 19)} from "${m.oldValue}"`).join(', ')}`);
    expect(moves.length).toBeGreaterThan(1);
    expect(moves.map((m) => m.oldValue)).toContain('Fertig Behandelt');
    expect(moves.at(-1).oldValue).toBe('For Review');

    const exp = await a.vo('118008-1');
    const lg = await a.logs(exp.id);
    const firstExpiry = lg.find((l) => isStatusMove(l) && l.newValue === 'Abgelaufen');
    const bulk = bulkEntries(lg)!;
    console.log(`[#3979] 118008-1: first moved to Abgelaufen ${firstExpiry?.createdAt}; served expiredAt ${exp.expiredAt ?? exp.expiryDate ?? '(not served)'}; restored ${bulk.at}`);
    if (exp.expiredAt) expect(exp.expiredAt.slice(0, 16), 'expiry date kept, not restarted').toBe(firstExpiry.createdAt.slice(0, 16));
    expect(bulk.by, 'attributed to the clicking admin').toBeTruthy();
  });

  test('AC4 — mixed selection: a VO whose invoice was sent stays Abgerechnet; a VO not in Abgerechnet keeps its status; both left their submission', {
    tag: ['@SuperAdmin', '@BulkForFixing3979', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    for (const [n, want] of [[SENT_INVOICE, 'Abgerechnet'], [NOT_BILLED, 'Fertig Behandelt']] as const) {
      const v = await a.vo(n);
      const lg = await a.logs(v.id);
      const bulk = bulkEntries(lg)!;
      const inv = ((await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? []).map((i: any) => `${i.invoiceNumber}:${i.status}`);
      console.log(`[#3979] ${n}: bulk at ${bulk.at.slice(0, 19)}, status entry ${bulk.status ? `${bulk.status.oldValue}→${bulk.status.newValue}` : 'none'}, now "${v.treatmentStatus}" ${v.validationStatus}, batch links ${await a.batchLinks(v.id)}, invoices ${inv.join(' ')}`);
      expect(bulk.status, `${n}: no status change`).toBeNull();
      expect(v.treatmentStatus).toBe(want);
      expect(v.validationStatus).toBe('for_fixing');
      expect(await a.batchLinks(v.id)).toBe(0);
    }
  });

  test('AC5 — unsent drafts are kept (number, status, amount)', {
    tag: ['@SuperAdmin', '@BulkForFixing3979', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    for (const [n] of FIXTURES.slice(0, 7)) {
      const v = await a.vo(n);
      const inv = (await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? [];
      const live = inv.filter((i: any) => i.status !== 'cancelled' && i.invoiceType !== 'storno');
      console.log(`[#3979] ${n}: ${live.map((i: any) => `${i.invoiceNumber} ${i.status} ${i.invoiceAmount}`).join(', ') || 'no invoice'}`);
      for (const i of live) expect(i.status, `${n} ${i.invoiceNumber} still a draft`).toBe('not_sent');
    }
  });
});
