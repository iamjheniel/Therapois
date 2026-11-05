import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4034 (commits 28d342155, PR #4074, PR #4401): a VO's revenue everywhere equals the sum of
 * its sessions' priced rows. Staging: sa_revenue_rows_bulk_add_4034_4037.spec.ts (same oracle).
 *
 * STRICTLY READ-ONLY (GETs + `/auth`; the one screen runs behind the 418 write guard and never opens the billing
 * validation page, which re-runs the checks on open). Oracle: `totalRevenue` = Σ `calculatedTariff` of every row
 * not in `uncountedActivityTreatmentIds` ("Zählt nicht"), the Heilmittel rows once more on a legacy
 * Doppelbehandlung session, plus each counted session without rows at its `revenueFromVoList`. Checked on a book
 * sample, against the V2 list and against the SQL engine (risk list `revenue`); AC7 on the ticket's two invoiced
 * VOs through the read-only re-create preview. NO PATIENT DATA is logged: VO numbers and amounts only.
 */
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const r2 = (n: number) => Math.round(n * 100) / 100;

function rowSum(item: any, acts: any[]) {
  const unc = new Set<number>(item.uncountedActivityTreatmentIds ?? []);
  let sum = 0;
  for (const a of acts) {
    const counted = a.treatmentType !== 'planned' && !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true);
    if (counted && !(a.activityTreatments ?? []).length && a.revenueFromVoList) sum += Number(a.revenueFromVoList.heilmittel ?? 0) * (a.doubleTreatment === true ? 2 : 1) + Number(a.revenueFromVoList.fees ?? 0);
  }
  for (const a of acts) for (const r of a.activityTreatments ?? []) {
    if (unc.has(idOf(r))) continue;
    sum += Number(r.calculatedTariff ?? 0);
    if (a.doubleTreatment === true && r.treatment?.kind === 'treatment') sum += Number(r.calculatedTariff ?? 0);
  }
  return r2(sum);
}

test.describe('PRODUCTION #4034 revenue = the sum of the session rows (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rq: APIRequestContext; let tok = '';
  let uncountedVo: { id: number; prescriptionId: string; total: number } | null = null;
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });
  const get = (p: string) => prodGet(rq, tok, p, 'application/json');
  const list = async (p: string) => { const b = await get(p); return (Array.isArray(b) ? b : b.member ?? []) as any[]; };
  const actsOf = async (ids: number[]) => { const out: any[] = []; for (let i = 0; i < ids.length; i += 30) out.push(...await list(`/activities?${ids.slice(i, i + 30).map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=3000`)); return out; };

  test('AC7 — 8609-1 and 10248-1: issued invoices unchanged, a re-created invoice leaves out AB-P', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly'],
  }, async () => {
    for (const [vo, inv, issued] of [['8609-1', 'R426-36', 378], ['10248-1', 'R126-456', 236]] as const) {
      const v = (await list(`/prescriptions?prescriptionId[]=${vo}`)).find((x) => x.prescriptionId === vo);
      const it = await get(`/prescriptions/${v.id}`);
      const acts = await actsOf([v.id]);
      const onSessions = acts.some((a) => (a.activityTreatments ?? []).some((r: any) => r.treatment?.code === 'AB-P'));
      const invoices = await list(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`);
      const prev = await get(`/prescriptions/${v.id}/invoice-regeneration-preview`);
      const items = (prev.new?.items ?? []).map((x: any) => `${x.description} ×${x.count}`);
      console.log(`  ${vo}: lists AB-P ${it.prescribedTreatments.some((l: any) => l.treatment?.code === 'AB-P')}, AB-P on a session ${onSessions}; revenue ${r2(it.totalRevenue)} = rows ${rowSum(it, acts)}; invoices ${invoices.map((i) => `${i.invoiceNumber} ${i.status} ${i.invoiceAmount}`).join(', ')}; re-create ${prev.new?.amount} [${items.join(' | ')}]`);
      expect(onSessions, `${vo}: AB-P sits on the VO only`).toBe(false);
      expect(r2(it.totalRevenue)).toBe(rowSum(it, acts));
      const i = invoices.find((x) => x.invoiceNumber === inv);
      expect(i?.status, `${inv} stays paid`).toBe('paid');
      expect(Number(i?.invoiceAmount), `${inv} keeps its issued amount (AC6/AC7)`).toBe(issued);
      expect(prev.old?.invoiceNumber).toBe(inv);
      expect(items.some((s: string) => /Arztbericht|AB-P/.test(s)), 'a re-created invoice has no AB-P line').toBe(false);
      expect(r2(prev.new?.amount), 're-create = the live revenue').toBe(r2(it.totalRevenue));
    }
  });

  test('AC1/AC3/AC5 — a book sample: every VO\'s total equals its counted rows, and the V2 list equals the item', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(1_800_000);
    const total = (await prodGet(rq, tok, '/prescriptions?itemsPerPage=1')).totalItems;
    const last = Math.ceil(total / 30);
    const pages = [...new Set([...[...Array(10)].map((_, i) => Math.floor((i + 0.5) * last / 10) + 1), last - 3, last - 2, last - 1, last])];
    let n = 0; const bad: string[] = []; const v2bad: string[] = []; let unc = 0; let dbl = 0; let rowless = 0;
    for (const pg of pages) {
      const l = await list(`/prescriptions?itemsPerPage=30&page=${pg}`);
      const acts = await actsOf(l.map((p) => p.id));
      const by = new Map<number, any[]>(); for (const a of acts) by.set(idOf(a.prescription), [...(by.get(idOf(a.prescription)) ?? []), a]);
      const v2 = await list(`/v2/prescriptions?${l.map((p) => `prescriptionId[]=${encodeURIComponent(p.prescriptionId)}`).join('&')}&itemsPerPage=100`);
      const v2by = new Map(v2.map((x: any) => [x.prescriptionId, x.totalRevenue]));
      for (const p of l) {
        const as = by.get(p.id) ?? []; if (!as.length) continue;
        const item = await get(`/prescriptions/${p.id}`);
        n++;
        if ((item.uncountedActivityTreatmentIds ?? []).length) { unc++; if (r2(item.totalRevenue) > (uncountedVo?.total ?? 0)) uncountedVo = { id: p.id, prescriptionId: p.prescriptionId, total: r2(item.totalRevenue) }; }
        if (as.some((a) => a.doubleTreatment === true)) dbl++;
        if (as.some((a) => a.revenueFromVoList)) rowless++;
        const rows = rowSum(item, as);
        if (Math.abs(rows - r2(item.totalRevenue ?? 0)) > 0.011) bad.push(`${p.prescriptionId} total ${r2(item.totalRevenue)} rows ${rows}`);
        if (v2by.has(p.prescriptionId) && Math.abs(Number(v2by.get(p.prescriptionId) ?? 0) - Number(item.totalRevenue ?? 0)) > 0.011) v2bad.push(`${p.prescriptionId} v2 ${v2by.get(p.prescriptionId)} item ${item.totalRevenue}`);
      }
    }
    console.log(`  ${n} VOs with sessions over pages ${pages.join(',')}: rows≠total ${bad.length}, V2≠item ${v2bad.length}; with a "Zählt nicht" row ${unc}, with a Doppelbehandlung ${dbl}, with a session priced from the VO list ${rowless}`);
    for (const b of [...bad, ...v2bad].slice(0, 20)) console.log(`    ${b}`);
    expect(n).toBeGreaterThan(200);
    expect(bad).toEqual([]);
    expect(v2bad).toEqual([]);
  });

  test('AC5 — the SQL engine (risk list "Wert") equals the PHP total on a 150-VO sample', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    const risks = await get('/kpis/orga/risks?pagination=false');
    const rows: any[] = (Array.isArray(risks) ? risks[0] : risks.member?.[0] ?? risks).rows;
    const byId = new Map<number, number>(); for (const x of rows) byId.set(Number(x.prescriptionId), Number(x.revenue ?? 0));
    const ids = [...byId.keys()]; const step = Math.max(1, Math.floor(ids.length / 150));
    const sample = ids.filter((_, i) => i % step === 0).slice(0, 150);
    let ok = 0; const bad: string[] = [];
    for (const id of sample) {
      const item = await get(`/prescriptions/${id}`);
      if (Math.abs(byId.get(id)! - Number(item.totalRevenue ?? 0)) < 0.011) ok++; else bad.push(`${item.prescriptionId} SQL ${byId.get(id)} PHP ${item.totalRevenue}`);
    }
    console.log(`  risk rows ${rows.length}; sample ${ok + bad.length}: SQL == PHP ${ok}`); for (const b of bad) console.log(`    ${b}`);
    expect(ok + bad.length).toBeGreaterThan(140);
    expect(bad).toEqual([]);
  });

  test('AC5 row 1 — on screen: the VO form\'s Behandlungsverlauf shows "Gesamt VO Wert" = the API total (no write)', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    test.skip(!uncountedVo, 'no VO with a "Zählt nicht" row in the sample');
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1800, height: 1100 });
    try {
      await page.goto(`/vo-management/${uncountedVo!.id}/edit`, { waitUntil: 'commit' });
      await page.getByText(`VO bearbeiten [${uncountedVo!.prescriptionId}]`, { exact: true }).waitFor({ timeout: 180_000 });
      await page.waitForTimeout(4_000);
      await page.getByRole('button', { name: 'Weitere Aktionen' }).click({ timeout: 20_000 });
      await page.getByText('Behandlungsverlauf', { exact: true }).last().click({ timeout: 20_000 });
      const shown = async () => (await page.locator('body').innerText()).match(/Gesamt VO Wert:?\s*([\d.]+(?:,\d+)?)\s*€/)?.[1];
      await expect.poll(shown, { timeout: 90_000 }).toBeTruthy();
      const value = Number((await shown())!.replace(/\./g, '').replace(',', '.'));
      const notCounted = await page.getByText('Zählt nicht', { exact: false }).count();
      console.log(`  ${uncountedVo!.prescriptionId}: "Gesamt VO Wert" ${value} € · API ${uncountedVo!.total} € · "Zählt nicht" labels painted ${notCounted}; writes tried ${unexpected().length}`);
      expect(value).toBe(uncountedVo!.total);
      expect(unexpected(), 'the screen tried no write').toEqual([]);
    } finally { await ctx.close(); }
  });
});
