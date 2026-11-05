import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, prodLogin, prodGet, servedAppJs, bundleHas } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { readForm, targetOf, CAP } from '../../../Pages/superadmin/sa.order-target-count.page';

/**
 * PRODUCTION — RC 3.17 #4043: the target count (`desiredCount` on `/v2/prescriptions`) and the first order form
 * ("Anforderung von Folgeverordnungen"): the "Änderung (bitte ausstellen)" column, one facility name per group, the
 * ER / Teltow versions, the note box only with a change, Montserrat at the ticket's sizes, and the address dialog's
 * new line. Staging: sa_order_target_count_epic_4042.spec.ts.
 *
 * READ-ONLY: the form is RENDERED through the app's own preview (`POST /preview {template: 'order', …}` — a render;
 * the increase status is stamped by a separate call on "Download PDF", #4045). A leak guard re-reads every previewed
 * VO's `increaseStatus`, `updatedAt` and log count. Fixtures are picked LIVE from the ordering cycle, one per row of
 * the AC2 table that production holds. The PDFs hold patient names: they are read in memory and only counts, codes
 * and fixed texts are logged.
 */
const CYCLE = 'followupStatus[]=order&followupStatus[]=ordered&followupStatus[]=in_delivery&followupStatus[]=tracking';
const NOTE = 'Hinweis zur höheren Verordnungsmenge';
const has = (s: string, sub: string) => s.replace(/\s+/g, ' ').includes(sub);
const today = () => new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' });

test.describe('PRODUCTION #4043 the first order form shows the target count (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rq: APIRequestContext; let tok = '';
  let rows: any[] = []; let cat = new Map<string, number>();
  const items = new Map<number, any>();
  const previewed = new Set<number>(); const before: Record<number, string> = {};
  const footprint = async (id: number) => { const v = await prodGet(rq, tok, `/prescriptions/${id}`, 'application/json'); const n = (await prodGet(rq, tok, `/prescription_logs?prescription=${id}&itemsPerPage=1`)).totalItems; return JSON.stringify([v.increaseStatus ?? null, v.updatedAt, n]); };
  const item = async (id: number) => { if (!items.has(id)) items.set(id, await prodGet(rq, tok, `/prescriptions/${id}`, 'application/json')); return items.get(id); };
  const preview = async (address: 'ER' | 'Teltow Office', ids: number[]) => {
    for (const id of ids) if (!previewed.has(id)) { previewed.add(id); before[id] = await footprint(id); }
    const data = { date: today(), rows: ids.map((id) => ({ prescriptionId: id, patientName: 'x', birthDate: 'N/A', treatmentText: 'x', ech: null })), address, erName: null };
    const r = await rq.post(`${PROD_API}/preview`, { headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, data: { template: 'order', data }, timeout: 180_000 });
    expect(r.status(), 'POST /preview order').toBe(200);
    return readForm(Buffer.from(await r.body()));
  };
  /** Treatment-kind lines of a VO: [code, count]. */
  const lines = async (id: number) => ((await item(id)).prescribedTreatments ?? []).filter((l: any) => l.treatment?.kind === 'treatment').map((l: any) => [l.treatment.code, Number(l.numberOfTreatments)] as [string, number]);

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    for (let p = 1; p < 10; p++) { const page = await prodGet(rq, tok, `/remedy_catalogs?itemsPerPage=100&page=${p}`, 'application/json'); for (const c of page) if (c.maxQuantityPerPrescription != null) cat.set(c.diagnosisGroup, c.maxQuantityPerPrescription); if (page.length < 100) break; }
    for (let p = 1; p < 80; p++) { const page = await prodGet(rq, tok, `/v2/prescriptions?${CYCLE}&itemsPerPage=100&page=${p}`, 'application/json'); rows.push(...page); if (page.length < 100) break; }
  });
  test.afterAll(async () => {
    for (const id of previewed) expect(await footprint(id), `VO ${id}: the preview wrote nothing`).toBe(before[id]);
    console.log(`  leak guard: ${previewed.size} previewed VOs unchanged`);
    await rq?.dispose();
  });

  test('AC1 — desiredCount on every VO in the ordering cycle equals the ticket\'s rule', {
    tag: ['@SuperAdmin', '@FirstOrderForm4043', '@ReadOnly'],
  }, async () => {
    const bad: string[] = []; const tally: Record<string, number> = {};
    for (const r of rows) {
      const want = targetOf(r, cat); const got = r.desiredCount ?? null;
      const k = want === null ? `none (${r.insuranceType !== 'public' ? r.insuranceType : r.blankoVO ? 'Blanko' : !r.diagnosisGroup ? 'no group' : 'group not listed'})` : r.lhbBvbStatus ? 'LHB/BVB → 12' : `catalogue → ${want}`;
      tally[k] = (tally[k] ?? 0) + 1;
      if (want !== got) bad.push(`${r.prescriptionId} ${r.insuranceType} blanko=${!!r.blankoVO} lhb=${r.lhbBvbStatus ?? '-'} dg=${r.diagnosisGroup ?? '-'}: served ${got}, rule ${want}`);
    }
    console.log(`  catalogue: ${cat.size} groups (WS ${cat.get('WS')}, EN1 ${cat.get('EN1')}, PS2 ${cat.get('PS2')}, SP4 ${cat.get('SP4')}); ${rows.length} VOs in the ordering cycle: ${JSON.stringify(tally)}; mismatches ${bad.length}`);
    expect(rows.length, 'anti-vacuity').toBeGreaterThan(500);
    expect(rows.every((r) => (r.desiredCount ?? 0) <= CAP), 'never above 12').toBe(true);
    expect(bad.slice(0, 20)).toEqual([]);
  });

  test('AC2/AC3/AC6 — one live VO per AC2 row: the printed "Heilmittel" and "Änderung" cells, the note box only with a change', {
    tag: ['@SuperAdmin', '@FirstOrderForm4043', '@ReadOnly'],
  }, async () => {
    test.setTimeout(1_200_000);
    // Classify the cycle by the AC2 rows, then pick the first VO of each class whose treatment lines confirm it.
    const classes: Record<string, (r: any, ls: [string, number][]) => boolean> = {
      'LHB/BVB, below 12': (r, ls) => !!r.lhbBvbStatus && r.desiredCount === 12 && ls.length === 1 && ls[0][1] < 12,
      'LHB/BVB, at 12': (r, ls) => !!r.lhbBvbStatus && r.desiredCount === 12 && ls.length === 1 && ls[0][1] === 12,
      'LHB/BVB, above 12': (r, ls) => !!r.lhbBvbStatus && r.desiredCount === 12 && ls.length === 1 && ls[0][1] > 12,
      'catalogue, below its maximum': (r, ls) => !r.lhbBvbStatus && r.desiredCount != null && ls.length === 1 && ls[0][1] < r.desiredCount,
      'catalogue, at its maximum': (r, ls) => !r.lhbBvbStatus && r.desiredCount != null && ls.length === 1 && ls[0][1] >= r.desiredCount,
      'GKV, no / unlisted Diagnosegruppe': (r) => r.insuranceType === 'public' && !r.blankoVO && !r.lhbBvbStatus && r.desiredCount == null,
      'Blanko': (r) => !!r.blankoVO,
      'private / BG / Privat Basis': (r) => r.insuranceType !== 'public' && !r.blankoVO,
      'two Heilmittel': (r, ls) => r.desiredCount != null && ls.length === 2,
    };
    const picked: Record<string, any> = {};
    for (const r of rows) {
      const open = Object.keys(classes).filter((k) => !picked[k]);
      if (!open.length) break;
      // Cheap pre-filter on the list row before reading the item.
      if (!open.some((k) => (k === 'Blanko' ? r.blankoVO : k.startsWith('private') ? r.insuranceType !== 'public' : k.startsWith('GKV, no') ? r.insuranceType === 'public' && r.desiredCount == null && !r.blankoVO : r.desiredCount != null))) continue;
      const ls = await lines(r.id);
      for (const k of open) if (classes[k](r, ls)) { picked[k] = { r, ls }; break; }
    }
    console.log(`  rows of AC2 present on production: ${Object.keys(picked).length}/${Object.keys(classes).length}; missing: ${JSON.stringify(Object.keys(classes).filter((k) => !picked[k]))}`);
    const bad: string[] = [];
    for (const [k, { r, ls }] of Object.entries(picked) as [string, any][]) {
      const f = await preview('ER', [r.id]);
      const declined = r.increaseStatus === 'declined';
      const wantChange = r.blankoVO || r.desiredCount == null || declined ? [] : ls.filter(([, n]: [string, number]) => n < r.desiredCount).map(() => `${r.desiredCount}x`);
      const gotChange = f.changeCounts.map((c) => c.match(/^\d+x/)?.[0]);
      const gotCurrent = f.currentCounts.map((c) => Number(c.match(/^(\d+)x/)?.[1]));
      const note = has(f.text, NOTE);
      console.log(`  ${k}: ${r.prescriptionId} (${r.insuranceType}, lhb ${r.lhbBvbStatus ?? '-'}, dg ${r.diagnosisGroup ?? '-'}, target ${r.desiredCount ?? '-'}${declined ? ', declined' : ''}) lines ${ls.map(([c, n]: [string, number]) => `${c} ${n}`).join(' + ')} → Heilmittel ${JSON.stringify(gotCurrent)} | Änderung ${JSON.stringify(gotChange)} | note box ${note}`);
      if (JSON.stringify(gotChange) !== JSON.stringify(wantChange)) bad.push(`${k} ${r.prescriptionId}: Änderung ${JSON.stringify(gotChange)}, expected ${JSON.stringify(wantChange)}`);
      if (!r.blankoVO && JSON.stringify(gotCurrent) !== JSON.stringify(ls.map(([, n]: [string, number]) => n))) bad.push(`${k} ${r.prescriptionId}: Heilmittel ${JSON.stringify(gotCurrent)}, expected the current counts`);
      if (note !== wantChange.length > 0) bad.push(`${k} ${r.prescriptionId}: note box ${note}, expected ${wantChange.length > 0}`);
    }
    expect(picked['LHB/BVB, below 12'] ?? picked['catalogue, below its maximum'], 'a VO below its target (the case that changes)').toBeTruthy();
    expect(bad).toEqual([]);
  });

  test('AC4/AC5/AC6 — layout over several facilities: title, headers, one facility name per group, sizes, Montserrat, no ", Germany", ER vs Teltow closings', {
    tag: ['@SuperAdmin', '@FirstOrderForm4043', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    // One practice's Bestellen VOs at several facilities, at least one below its target — a real "Generate Initial Order Form" selection.
    const byPractice = new Map<string, any[]>();
    for (const r of rows) if (r.followupStatus === 'order' && r.elderlyCareHome) { const k = String(r.practice?.['@id'] ?? r.practice?.id ?? r.practice); (byPractice.get(k) ?? byPractice.set(k, []).get(k)!).push(r); }
    const pick = [...byPractice.values()].map((vs) => vs.slice(0, 12)).find((vs) => new Set(vs.map((v) => v.elderlyCareHome?.id ?? v.elderlyCareHome?.['@id'])).size >= 2 && vs.some((v) => v.desiredCount != null))!;
    expect(pick, 'a practice with Bestellen VOs at two or more facilities').toBeTruthy();
    const ids = pick.map((v) => v.id);
    const facs = [...new Set(pick.map((v) => (v.elderlyCareHome?.name ?? '').trim()))].filter(Boolean);
    const er = await preview('ER', ids); const tel = await preview('Teltow Office', ids);
    const flat = (s: string) => s.replace(/\s+/g, ' ');
    const sizes = { title: er.sizeOf(/^Anforderung von Folgeverordnungen/), header: er.sizeOf(/^Pat\.name$/), cell: er.sizeOf(/^\d+x\b/), greeting: er.sizeOf(/^Sehr geehrtes Praxisteam/), note: er.sizeOf(/^Eine höhere Behandlungszahl/) };
    console.log(`  ${pick.length} VOs, ${facs.length} facilities; ${er.pages.length} page(s); sizes ${JSON.stringify(sizes)}; Montserrat ${/Montserrat/.test(er.raw)}; change cells ${er.changeCounts.length}; note box ${has(er.text, NOTE)}`);
    expect(has(er.text, 'Anforderung von Folgeverordnungen')).toBe(true);
    expect(has(er.text, today()), 'today\'s date').toBe(true);
    expect(has(er.text, 'Sehr geehrtes Praxisteam,')).toBe(true);
    expect(has(er.text, 'im Auftrag unserer Patient:innen bitten wir um Ausstellung von folgenden Verordnungen:')).toBe(true);
    for (const h of ['Einrichtung', 'Pat.name', 'Geb.datum', 'Heilmittel']) expect(er.has(h), `header ${h}`).toBe(true);
    expect(flat(er.text)).toMatch(/Änderung\s*\(bitte\s*ausstellen\)/);
    const x = (re: RegExp) => er.segs.find((g) => re.test(g.text))!.x;
    const order = [/^Einrichtung$/, /^Pat\.name$/, /^Geb\.datum$/, /^Heilmittel$/, /^Änderung/].map(x);
    expect(order, 'AC4: column order').toEqual([...order].sort((a, b) => a - b));
    // A long facility name wraps inside its narrow column, so read the column itself, whitespace ignored.
    const colX0 = x(/^Einrichtung$/);
    const facCol = er.segs.filter((g) => Math.abs(g.x - colX0) < 3 && g.text !== 'Einrichtung').sort((a, b) => a.page - b.page || b.y - a.y).map((g) => g.text).join('').replace(/\s+/g, '');
    const once = facs.map((f) => facCol.split(f.replace(/\s+/g, '')).length - 1);
    console.log(`  facility names in the Einrichtung column: ${JSON.stringify(once)}`);
    for (const [i, f] of facs.entries()) expect(once[i], `AC4: "${f.slice(0, 3)}…" printed once for its group`).toBe(1);
    expect(has(er.text, 'Germany'), 'AC4: no trailing ", Germany"').toBe(false);
    expect(sizes.title[0]).toBe(15); expect(sizes.header[0]).toBe(11); expect(sizes.cell[0]).toBe(9); expect(sizes.greeting[0]).toBe(11);
    if (has(er.text, NOTE)) expect(sizes.note[0]).toBe(10.5);
    expect(/Montserrat/.test(er.raw), 'AC4: Montserrat').toBe(true);
    expect(has(er.text, NOTE), 'AC6: note box iff a change').toBe(er.changeCounts.length > 0);
    expect(has(er.text, 'Bitte senden Sie die Verordnungen per Post direkt in die Einrichtung.'), 'AC5: ER closing').toBe(true);
    expect(has(tel.text, 'Bitte senden Sie die Verordnungen per Post an unsere Büroadresse:'), 'AC5: Teltow closing').toBe(true);
    expect(flat(tel.text)).toMatch(/Curano - Verordnungsmanagement - Rheinstr\. 7F 14513 Teltow/);
    for (const s of ['kostenlose Freiumschläge', 'kurze Rückmeldung per Fax', 'Bei sonstigen Rückfragen sind wir unter 03328 / 477 23 70 erreichbar.', 'Mit freundlichen Grüßen']) expect(has(er.text, s), s).toBe(true);
    // AC5 facility cell: ER prints the address under the name, Teltow the name only.
    const colX = x(/^Einrichtung$/);
    const col = (f: typeof er) => f.segs.filter((g) => Math.abs(g.x - colX) < 3 && g.text !== 'Einrichtung').length;
    console.log(`  facility-column lines: ER ${col(er)}, Teltow ${col(tel)}`);
    expect(col(er), 'AC5: ER adds the address lines').toBeGreaterThan(col(tel));
  });

  test('AC5 — the address dialog\'s new line ships, the old one is gone (served app)', {
    tag: ['@SuperAdmin', '@FirstOrderForm4043', '@ReadOnly'],
  }, async () => {
    const { js } = await servedAppJs(rq);
    const neu = bundleHas(js, 'Versand per Post direkt an die Einrichtung'); const alt = bundleHas(js, 'Hinterlegung in der ER Berlin');
    console.log(`  "Versand per Post direkt an die Einrichtung" ${neu}; "Hinterlegung in der ER Berlin" ${alt}; control "Teltow Office" ${bundleHas(js, 'Teltow Office')}`);
    expect(bundleHas(js, 'Teltow Office'), 'control').toBe(true);
    expect(neu).toBe(true);
    expect(alt).toBe(false);
  });
});
