import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { BillingArchivedTabsPage } from '../../../Pages/superadmin/sa.billing-archived-tabs.page';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3954 — on PKV-Abrechnung and Zuzahlungsverwaltung, Invoice Amount, Invoice Date and Invoice
 * Status sort the way they read. READ-ONLY: every request is a GET; the screen is navigated and its
 * column headers pressed.
 *
 * The oracle is the SAME request the table sends (`order[invoice.amount|invoice.issueDate|invoice.status]`
 * on `/prescriptions` with the tab's own filter), read over every page, and each row's SHOWN value
 * rebuilt the way the cell renders it: the row's invoice is the active one or else its newest cancelled
 * one; the amount is its `invoiceAmount`; the date is `issueDate ?? createdAt`; a row with no invoice
 * shows "-" in all three.
 *
 * AC1 (corrected 14 Oct 2026): rows whose amount was never SAVED sort last — that is expected for
 * staging-only test invoices (the six OLD-TEST-* seeded on 10 Sep and invoices made straight through the
 * API, which carry no number). The five legacy invoices the lock command saved on 13 Oct must sit by
 * their shown amount.
 */

const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;

/** AC3's process order. */
const STATUS_ORDER = ['not_sent', 'sent', 'overdue', 'sent_to_optica', 'reminded', 'to_send_to_dc', 'sent_to_dc', 'paid', 'cancelled', 'on_hold'];
/** The legacy invoices the 13 Oct lock command gave a saved amount (staging). */
const LOCKED = ['R326-10', '126-11', 'R426-43', '426-25', 'R726-22'];
/** Staging-only invoices with no saved amount, which the corrected AC1 expects last. */
const isStagingOnlyUnsaved = (number: string | null | undefined) => !number || /^OLD-TEST-/.test(number);

const LISTS = [
  { name: 'PKV-Abrechnung "Alle"', q: 'pkvBilling=true' },
  { name: 'PKV-Abrechnung "Alle mit Rechnung"', q: 'pkvBilling=true&pkvBilling[allWithInvoice]=true' },
  { name: 'Zuzahlungsverwaltung "Alle"', q: 'copaymentBilling=true' },
  { name: 'Zuzahlungsverwaltung "Alle mit Rechnung"', q: 'copaymentBilling=true&copaymentBilling[allWithInvoice]=true' },
];

type Row = { vo: string; number: string | null; amount: number | null; date: string | null; status: string | null };

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: ADMIN.email, password: ADMIN.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 180_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  /** Every row of a list, in the order the table's own sort request returns them. */
  const sorted = async (q: string, key: string, dir: 'asc' | 'desc'): Promise<Row[]> => {
    const out: Row[] = [];
    for (let p = 1; ; p++) {
      const b = await get(`/prescriptions?page=${p}&itemsPerPage=100&order[${key}]=${dir}&${q}&groups[]=billing:read&groups[]=hono:read`);
      for (const m of b.member ?? []) {
        const shown = m.invoice ?? [...(m.cancelledInvoices ?? [])].sort((a: any, z: any) => String(a.createdAt).localeCompare(String(z.createdAt))).at(-1) ?? null;
        out.push({
          vo: m.prescriptionId,
          number: shown?.invoiceNumber ?? null,
          amount: shown ? Number(shown.invoiceAmount) : null,
          date: shown ? String(shown.issueDate ?? shown.createdAt).slice(0, 10) : null,
          status: shown?.status ?? null,
        });
      }
      if (out.length >= b.totalItems || !(b.member ?? []).length) break;
    }
    return out;
  };
  return { get, sorted };
}

/** Index of the first row that breaks a non-decreasing (asc) / non-increasing (desc) order of `key`, among rows that have a value. */
function firstBreak<T>(rows: T[], val: (r: T) => number | string | null, dir: 'asc' | 'desc'): number {
  let prev: number | string | null = null;
  for (let i = 0; i < rows.length; i++) {
    const v = val(rows[i]);
    if (v === null) continue;
    if (prev !== null && (dir === 'asc' ? v < prev : v > prev)) return i;
    prev = v;
  }
  return -1;
}

test.describe('#3954 Invoice Amount, Date and Status sort the way they read', () => {
  test.describe.configure({ mode: 'serial' });

  for (const dir of ['asc', 'desc'] as const) {
    test(`AC1 Invoice Amount ${dir} — rows sit by the amount they show; "-" rows and staging-only unsaved test invoices last`, {
      tag: ['@SuperAdmin', '@BillingSort3954', '@ReadOnly'],
    }, async ({ request }) => {
      test.setTimeout(600_000);
      const a = await api(request);
      for (const l of LISTS) {
        const rows = await a.sorted(l.q, 'invoice.amount', dir);
        // The tail AC1 expects: rows with no invoice ("-") and staging-only invoices with no saved amount.
        let cut = rows.length;
        while (cut > 0 && (rows[cut - 1].amount === null || isStagingOnlyUnsaved(rows[cut - 1].number))) cut--;
        const head = rows.slice(0, cut);
        const tail = rows.slice(cut);
        const brk = firstBreak(head, (r) => r.amount, dir);
        const noAmountInHead = head.filter((r) => r.amount === null).map((r) => r.vo);
        const locked = LOCKED.map((n) => ({ n, i: rows.findIndex((r) => r.number === n) })).filter((x) => x.i >= 0);
        console.log(`[#3954] ${l.name} amount ${dir}: ${rows.length} rows; ordered ${head.length}, tail ${tail.length} (${tail.filter((r) => r.amount === null).length} "-", ${tail.filter((r) => r.amount !== null).map((r) => r.number).join(', ') || 'no unsaved test invoices'}); legacy locked: ${locked.map((x) => `${x.n}@${x.i + 1} (${rows[x.i].amount})`).join(', ') || 'none on this list'}`);
        if (brk >= 0) console.log(`[#3954]   BREAK at row ${brk + 1}: ${JSON.stringify(head.slice(Math.max(0, brk - 2), brk + 2))}`);
        expect(brk, `${l.name}: every row above the tail is in amount order`).toBe(-1);
        expect(noAmountInHead, `${l.name}: no "-" row before a row with an amount`).toEqual([]);
        // Every locked legacy invoice is inside the ordered part, i.e. sits by its amount.
        for (const x of locked) expect(x.i, `${x.n} sorts by its amount`).toBeLessThan(cut);
      }
    });
  }

  for (const dir of ['asc', 'desc'] as const) {
    test(`AC2 Invoice Date ${dir} — dated rows in order, rows showing "-" after every dated row`, {
      tag: ['@SuperAdmin', '@BillingSort3954', '@ReadOnly'],
    }, async ({ request }) => {
      test.setTimeout(600_000);
      const a = await api(request);
      let undatedSeen = 0;
      for (const l of LISTS) {
        const rows = await a.sorted(l.q, 'invoice.issueDate', dir);
        const firstUndated = rows.findIndex((r) => r.date === null);
        const undated = rows.filter((r) => r.date === null);
        undatedSeen += undated.length;
        console.log(`[#3954] ${l.name} date ${dir}: ${rows.length} rows, first ${rows[0]?.date}, last dated ${rows.filter((r) => r.date).at(-1)?.date}; "-" rows ${undated.length} (${undated.map((r) => r.vo).join(', ')})`);
        expect(firstBreak(rows, (r) => r.date, dir), `${l.name}: dated rows in order`).toBe(-1);
        if (firstUndated >= 0) expect(rows.slice(firstUndated).every((r) => r.date === null), `${l.name}: nothing dated after a "-" row`).toBe(true);
      }
      expect(undatedSeen, 'a "-" row exists somewhere, so the rule is exercised').toBeGreaterThan(0);
    });
  }

  for (const dir of ['asc', 'desc'] as const) {
    test(`AC3 Invoice Status ${dir} — process order (reverse when descending), rows with no invoice last`, {
      tag: ['@SuperAdmin', '@BillingSort3954', '@ReadOnly'],
    }, async ({ request }) => {
      test.setTimeout(600_000);
      const a = await api(request);
      const seen = new Set<string>();
      for (const l of LISTS) {
        // 116002-1 is the PM's own fixture holding TWO live invoices: R1026-3 (Nicht gesendet), which the
        // row shows, and a numberless one made straight through the API for #3922 and set to "sent", which
        // the sort follows. The app never creates two live invoices for one VO (0 such VOs in production),
        // so that one row is left out — exactly as the PM's own run did.
        const rows = (await a.sorted(l.q, 'invoice.status', dir)).filter((r) => r.vo !== '116002-1');
        const rank = (r: Row) => (r.status === null ? null : STATUS_ORDER.indexOf(r.status));
        const unknown = rows.filter((r) => r.status !== null && STATUS_ORDER.indexOf(r.status) < 0).map((r) => r.status);
        const firstNone = rows.findIndex((r) => r.status === null);
        rows.forEach((r) => r.status && seen.add(r.status));
        const runs: string[] = [];
        for (const r of rows) { const s = r.status ?? '(no invoice)'; if (runs.at(-1)?.split(' ×')[0] !== s) runs.push(`${s} ×1`); else runs[runs.length - 1] = `${s} ×${Number(runs.at(-1)!.split(' ×')[1]) + 1}`; }
        console.log(`[#3954] ${l.name} status ${dir}: ${runs.join(' → ')}`);
        expect(unknown, 'every status is one of the ten').toEqual([]);
        expect(firstBreak(rows, rank, dir), `${l.name}: statuses in process order`).toBe(-1);
        if (firstNone >= 0) expect(rows.slice(firstNone).every((r) => r.status === null), `${l.name}: no-invoice rows last`).toBe(true);
      }
      console.log(`[#3954] statuses present across the lists: ${STATUS_ORDER.filter((s) => seen.has(s)).join(', ')}`);
      expect(seen.has('cancelled') && seen.has('on_hold'), 'Storniert and Pausiert both occur, so their 9/10 placement is exercised').toBe(true);
    });
  }

  test('On screen — pressing each header sends that sort, ascending then descending, and the first painted row is the first row of that sort', {
    tag: ['@SuperAdmin', '@BillingSort3954', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    const sorts: string[] = [];
    page.on('request', (r) => {
      const m = decodeURIComponent(r.url()).match(/order\[(invoice\.(?:amount|issueDate|status))\]=(asc|desc)/);
      if (m && r.url().includes('pkvBilling')) sorts.push(`${m[1]}=${m[2]}`);
    });
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung', ADMIN);
    for (const [header, key] of [['Invoice Amount', 'invoice.amount'], ['Invoice Date', 'invoice.issueDate'], ['Invoice Status', 'invoice.status']] as const) {
      for (const dir of ['asc', 'desc'] as const) {
        const before = sorts.length;
        await page.getByText(header, { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
        await expect.poll(() => sorts.slice(before).includes(`${key}=${dir}`), { timeout: 60_000, message: `${header} ${dir} requested` }).toBe(true);
        const first = (await a.sorted('pkvBilling=true', key, dir))[0];
        await expect(page.getByText(first.vo, { exact: true }).first(), `${header} ${dir}: ${first.vo} painted`).toBeVisible({ timeout: 60_000 });
        console.log(`[#3954] "${header}" pressed → order[${key}]=${dir}; first row ${first.vo} (${first.number}, ${first.amount ?? '-'} / ${first.date ?? '-'} / ${first.status ?? '-'}) painted`);
      }
    }
  });
});
