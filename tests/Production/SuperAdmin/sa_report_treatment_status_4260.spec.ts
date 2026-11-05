import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_APP, prodLogin } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4260: on Reports (Berichte) the column "Beh. Status (#/#)" shows the VO's progress so far
 * (the Admin Board's count), whatever period is selected; the PDF's "Status VO (#/#)" shows the same value.
 *
 * STRICTLY READ-ONLY (GETs + `/auth`). The oracle is the Reports screen's own request,
 * `GET /prescriptions/reports-data?startDate&endDate&elderlyCareHome&department` (`statusVo` per row, `id` = the
 * VO), compared with the VO's `activityCount` and `totalTreatments` — the fields the Admin Board's "Beh. Status"
 * paints. The busiest facilities are read for a week, a different week and a whole month, so the same VO is
 * seen under several periods. NO PATIENT DATA is logged: VO ids and counts only.
 */

let rq: APIRequestContext; let tok = '';
async function get(path: string): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${PROD_API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' }, timeout: 180_000 }).catch(() => null);
    if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
    expect(r!.status(), `GET ${path}`).toBe(200);
    return r!.json();
  }
}
const PERIODS = [['2026-10-26', '2026-11-01'], ['2026-10-12', '2026-10-18'], ['2026-10-01', '2026-10-31']] as const;
const DEPTS = ['physiotherapy', 'ergotherapy', 'speech_therapy'];

test.describe('PRODUCTION #4260 Reports: treatment status is the VO\'s progress (read-only)', () => {
  test.setTimeout(900_000);
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1–AC3/AC5 — every main-section row reads the Admin Board count, independent of the period', {
    tag: ['@SuperAdmin', '@ReportStatus4260', '@ReadOnly', '@Slow'],
  }, async () => {
    // The facilities with the most open VOs.
    const erBody = await get('/elderly_care_homes?itemsPerPage=1000');
    const ers = erBody.member ?? erBody;
    const busy = [...ers].sort((a: any, b: any) => (b.openPrescriptionsCount ?? 0) - (a.openPrescriptionsCount ?? 0)).slice(0, 4);
    const rows: { vo: number; period: string; dept: string; section: string; status: string }[] = [];
    for (const er of busy) for (const dept of DEPTS) for (const [from, to] of PERIODS) {
      const r = await get(`/prescriptions/reports-data?startDate=${from}&endDate=${to}&elderlyCareHome=${er.id}&department=${dept}`);
      for (const x of r as any[]) rows.push({ vo: Number(x.id), period: `${from}/${to}`, dept, section: x.section, status: String(x.statusVo) });
    }
    const ids = [...new Set(rows.map((r) => r.vo))];
    const vos = new Map<number, any>();
    for (let i = 0; i < ids.length; i += 40) for (const v of (await get(`/prescriptions?${ids.slice(i, i + 40).map((x) => `id[]=${x}`).join('&')}&itemsPerPage=40`)).member ?? []) vos.set(v.id, v);
    const expected = (v: any) => `${v.activityCount ?? 0}/${v.blankoVO ? 'BV' : v.totalTreatments}`;
    const bad: string[] = []; const byVo = new Map<number, Set<string>>(); let blanko = 0; let lowerRows = 0;
    for (const r of rows) {
      const v = vos.get(r.vo); if (!v) continue;
      if (v.blankoVO) blanko++;
      if (r.section !== 'main') lowerRows++;
      if (r.status !== expected(v)) bad.push(`VO ${v.prescriptionId} ${r.period} ${r.section}: report ${r.status}, Admin Board ${expected(v)}`);
      if (r.section === 'main') byVo.set(r.vo, new Set([...(byVo.get(r.vo) ?? []), r.status]));
    }
    const multi = [...byVo.values()].filter((s) => s.size > 1).length;
    console.log(`  ${busy.length} facilities × ${DEPTS.length} therapies × ${PERIODS.length} periods: ${rows.length} rows over ${ids.length} VOs (Blanko rows ${blanko}, lower-section rows ${lowerRows}); mismatches ${bad.length}; VOs reading differently across periods: ${multi}`);
    if (bad.length) console.log(`  ${bad.slice(0, 15).join('\n  ')}`);
    expect(rows.length, 'the reports have rows').toBeGreaterThan(20);
    expect(bad, 'Beh. Status = the Admin Board count on every row').toEqual([]);
    expect(multi, 'the same VO reads the same under every period').toBe(0);
  });

  test('AC4 — the PDF export column is built from the same value (served app)', {
    tag: ['@SuperAdmin', '@ReportStatus4260', '@ReadOnly'],
  }, async () => {
    const html = await (await rq.get(`${PROD_APP}/`)).text();
    let js = '';
    for (const m of html.matchAll(/src="([^"]+\.js)"/g)) js += await (await rq.get(new URL(m[1], PROD_APP).toString())).text();
    const pdfCol = js.includes('Status VO (#/#)');
    const uses = (js.match(/statusVo/g) ?? []).length;
    console.log(`  "Status VO (#/#)" in the app: ${pdfCol}; references to statusVo: ${uses}`);
    expect(pdfCol).toBe(true);
    expect(uses, 'screen and PDF read the served statusVo').toBeGreaterThan(1);
  });
});
