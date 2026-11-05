import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3938 — new and re-created invoices use the prices of the VO's CURRENT insurance type, at the
 * price valid on each session's own date.
 *
 * READ-ONLY, verified from the RECORD of the PM's run (12–13 Oct 2026) on their own test VOs: every route
 * of AC1 creates or cancels a real invoice (and route b a Stornorechnung), and an insurance-type
 * correction resets a VO's billing validation (#3562 AC5), so none of it is re-driven here.
 *
 * The ORACLE is the treatment's own price ladder (`/treatment_price_histories?treatment=`): the expected
 * session price is the latest entry of the VO's current tariff with an effective date on or before the
 * session date. Every live invoice must equal its sessions' sum (copayment invoices are left out — their
 * amount is the patient's share, not the session prices). `GET …/invoice-regeneration-preview` (what the
 * three re-create dialogs show) is read too, and the session prices are re-read after it (AC5).
 */

const API = 'https://api.staging.therapios.de';
const TARIFF: Record<string, string> = { public: 'GKV', private: 'PRIVAT', privat_basis: 'PRIVAT_BASIS', accident: 'BG' };

/** The PM's test VOs on Gesellschaft FT3815/FT3950 ("… Preis FT3938P16"), with the route each one shows. */
const FIXTURES: [string, string][] = [
  ['116016-1', 'route a (PKV ↔ Privat Basis), last corrected back to PKV'],
  ['116017-1', 'route b (issued → Storno + new), PKV → Privat Basis'],
  ['116019-1', 'route e (VO form "Stornieren und neu erstellen")'],
  ['116020-1', 'route g (Gesellschaft changed, re-validated)'],
  ['116023-1', 'AC6 (route e failed, then cancel + "Neue Rechnung")'],
  ['116024-1', 'AC7 (never corrected; PKV price rose after the sessions)'],
  ['116025-1', 'route f (first automatic invoice)'],
  ['116028-2', 'route a/c across all directions'],
  ['116037-1', 'route f after a correction'],
  ['116040-1', 'route d'],
  ['116041-1', 'route d (GKV → PKV, then "Rechnung erstellen")'],
];

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string, accept = 'application/ld+json'): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const ladders = new Map<number, any[]>();
  /** The price of a treatment for a tariff on a date: the latest history entry on or before it. */
  const priceOn = async (treatmentId: number, tariff: string, date: string) => {
    if (!ladders.has(treatmentId)) ladders.set(treatmentId, (await get(`/treatment_price_histories?treatment=${treatmentId}&itemsPerPage=200`)).member ?? []);
    const steps = ladders.get(treatmentId)!.filter((h) => h.tariffType === tariff && String(h.effectiveDate).slice(0, 10) <= date)
      .sort((a, b) => String(a.effectiveDate).localeCompare(String(b.effectiveDate)));
    return steps.length ? Number(steps.at(-1).price) : null;
  };
  /** A VO's carried-out sessions' Heilmittel rows: code, date, served price. */
  const sessionRows = async (voId: number) => {
    const acts = (await get(`/activities?prescription[]=${voId}&itemsPerPage=200`)).member ?? [];
    const date = new Map(acts.map((a: any) => [a['@id'], String(a.date).slice(0, 10)]));
    const rows = (await get(`/activity_treatments?prescription[]=${voId}&itemsPerPage=200`)).member ?? [];
    return rows.map((r: any) => ({ id: r.id, treatment: r.treatment.id, code: r.treatment.code, date: date.get(r.activity) as string, price: Number(r.resolvedTariff), qty: Number(r.quantity ?? 1) }));
  };
  return { get, priceOn, sessionRows };
}

test.describe('#3938 new and re-created invoices use the current insurance type\'s prices', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1/AC2/AC7 — every session is priced at the VO\'s current type on its own date, and every live PKV/Privat Basis invoice equals that sum', {
    tag: ['@SuperAdmin', '@InvoiceCurrentType3938', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const ladder = (await a.get('/treatment_price_histories?treatment=74&itemsPerPage=200')).member
      .filter((h: any) => ['PRIVAT', 'PRIVAT_BASIS'].includes(h.tariffType) && String(h.effectiveDate) >= '2026')
      .map((h: any) => `${h.tariffType} ${h.price} from ${String(h.effectiveDate).slice(0, 10)}`);
    console.log(`[#3938] KMT price ladder 2026: ${ladder.join(' · ')}`);
    for (const [n, why] of FIXTURES) {
      const v = (await a.get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0];
      const tariff = TARIFF[v.insuranceType];
      const rows = await a.sessionRows(v.id);
      const lines: string[] = [];
      let expectedSum = 0;
      for (const r of rows) {
        const want = await a.priceOn(r.treatment, tariff, r.date);
        lines.push(`${r.code}@${r.date} ${r.price}${want === r.price ? '' : ` (ladder ${want})`}`);
        expect(r.price, `${n} ${r.code} on ${r.date}: the ${tariff} price valid that day`).toBe(want);
        expectedSum += (want ?? 0) * r.qty;
      }
      const invoices = (await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read&itemsPerPage=50`)).member ?? [];
      const live = invoices.filter((i: any) => i.status !== 'cancelled' && i.invoiceType === 'pkv');
      console.log(`[#3938] ${n.padEnd(9)} ${v.insuranceType.padEnd(12)} ${why}: sessions ${lines.join(', ')} = ${expectedSum.toFixed(2)} | live ${live.map((i: any) => `${i.invoiceNumber} ${i.status} ${i.invoiceAmount}`).join(', ') || 'none'} | history ${invoices.map((i: any) => `${i.invoiceNumber}:${i.status}:${i.invoiceAmount}`).join(' ')}`);
      for (const i of live) expect(Number(i.invoiceAmount), `${n} ${i.invoiceNumber} = the sessions at current-type prices`).toBeCloseTo(expectedSum, 2);
    }
  });

  test('AC2 — the ticket\'s two-date example on real data: Privat Basis sessions on 01.10 and 08.10 are 21,63 + 22,50 = 44,13, each at its own date\'s price', {
    tag: ['@SuperAdmin', '@InvoiceCurrentType3938', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    for (const n of ['116017-1', '116019-1', '116023-1']) {
      const v = (await a.get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0];
      const rows = await a.sessionRows(v.id);
      const live = ((await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? []).find((i: any) => i.status === 'not_sent' && i.invoiceType === 'pkv');
      const cancelled = ((await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? []).filter((i: any) => i.status === 'cancelled').map((i: any) => `${i.invoiceNumber} ${i.invoiceAmount}`);
      console.log(`[#3938] ${n}: ${rows.map((r) => `${r.date} ${r.price}`).join(' + ')} = ${live?.invoiceAmount} (${live?.invoiceNumber}); replaced the PKV invoice ${cancelled.join(', ')}`);
      expect(rows.map((r) => r.price).sort()).toEqual([21.63, 22.5]);
      expect(Number(live.invoiceAmount)).toBeCloseTo(44.13, 2);
      expect(cancelled.some((c) => c.endsWith(' 57'))).toBe(true);
    }
  });

  test('AC3 — a VO whose Heilmittel has no PKV price gets no PKV invoice (0,00 check at current-type prices)', {
    tag: ['@SuperAdmin', '@InvoiceCurrentType3938', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    const v = (await a.get('/prescriptions?exact[prescriptionId]=116029-1&itemsPerPage=1')).member[0];
    const rows = await a.sessionRows(v.id);
    const pkvPrice = await a.priceOn(rows[0].treatment, 'PRIVAT', rows[0].date);
    const invoices = ((await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? []).map((i: any) => `${i.invoiceNumber}:${i.invoiceType}:${i.status}:${i.invoiceAmount}`);
    console.log(`[#3938] 116029-1 (${v.insuranceType}): ${rows.map((r) => `${r.code}@${r.date}`).join(', ')}; PKV price ${pkvPrice ?? 'none'}; invoices ${invoices.join(' ')}`);
    expect(v.insuranceType).toBe('private');
    expect(pkvPrice ?? 0).toBe(0);
    expect(invoices.some((i: string) => /:pkv:(not_sent|sent)/.test(i)), 'no PKV invoice was created for 0,00').toBe(false);
  });

  test('AC5 — the re-create preview shows the current type\'s amount, and reading it changes no session price', {
    tag: ['@SuperAdmin', '@InvoiceCurrentType3938', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    for (const n of ['116016-1', '116017-1', '116024-1']) {
      const v = (await a.get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0];
      const before = (await a.sessionRows(v.id)).map((r) => `${r.id}:${r.price}`).sort();
      const p = await a.get(`/prescriptions/${v.id}/invoice-regeneration-preview`, 'application/json');
      const after = (await a.sessionRows(v.id)).map((r) => `${r.id}:${r.price}`).sort();
      const sum = (await a.sessionRows(v.id)).reduce((s, r) => s + r.price * r.qty, 0);
      console.log(`[#3938] ${n}: preview mode ${p.mode}, old ${JSON.stringify(p.old?.amount ?? p.old?.total ?? p.old)?.slice(0, 80)}, new ${JSON.stringify(p.new?.amount ?? p.new?.total ?? p.new)?.slice(0, 120)}; sessions sum ${sum.toFixed(2)}; session prices unchanged ${JSON.stringify(before) === JSON.stringify(after)}`);
      expect(after, 'opening the preview changes no session price').toEqual(before);
      const newAmount = Number(p.new?.amount ?? p.new?.total ?? NaN);
      if (!Number.isNaN(newAmount)) expect(newAmount).toBeCloseTo(sum, 2);
    }
  });
});
