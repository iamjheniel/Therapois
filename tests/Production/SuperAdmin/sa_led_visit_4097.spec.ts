import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, servedAppJs, bundleHas } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4097 (L-ED documented as its own visit; PRs #4132, #4379); staging:
 * sa_led_visit_epic_4114 / _screens_4114 / _gaps_4114 (every AC on throw-away VOs).
 *
 * STRICTLY READ-ONLY (GETs + `/auth`): no visit is documented. Checked on production: the dialog's new texts ship;
 * the L-ED price list is AC10's table; `ledVisitAvailable` (what the dialog offers, AC1) on every running and
 * completed speech VO agrees with the rule re-derived from the VO's lines and sessions; and ARMED (no L-ED visit
 * exists yet on 3 Nov): every L-ED visit carries only L-ED (+ HB-L), is priced on its own day, adds no unit (AC5,
 * AC9, AC10), and no session saved since 3.17.0 went live carries L-ED unless it is a visit (AC9).
 * NO PATIENT DATA is logged: VO numbers, codes and counts only.
 */
const LIVE = '2026-11-02T23:40:00Z';
const LED = 37;
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const TARIFF: Record<string, string> = { public: 'GKV', privat_basis: 'PRIVAT_BASIS', private: 'PRIVAT', accident: 'BG' };
const delivered = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true);
const codes = (a: any) => (a.activityTreatments ?? []).map((r: any) => r.treatment?.code);

test.describe('PRODUCTION #4097 L-ED as its own visit (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  let rq: APIRequestContext; let tok = '';
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });
  const list = async (p: string) => { const b = await prodGet(rq, tok, p, 'application/json'); return (Array.isArray(b) ? b : b.member ?? []) as any[]; };
  const total = async (p: string) => (await prodGet(rq, tok, p)).totalItems as number;
  const actsOf = async (ids: number[]) => { const out: any[] = []; for (let i = 0; i < ids.length; i += 30) out.push(...await list(`/activities?${ids.slice(i, i + 30).map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=3000`)); return out; };
  const ladder = async () => (await list(`/treatment_price_histories?treatment=${LED}&itemsPerPage=100`)).map((h) => ({ type: h.tariffType, price: Number(h.price), from: String(h.effectiveDate).slice(0, 10) }));
  const priceOn = (l: { type: string; price: number; from: string }[], type: string, day: string) => l.filter((h) => h.type === type && h.from <= day).sort((a, b) => a.from.localeCompare(b.from)).at(-1)?.price;

  test('AC1/AC2 — the dialog\'s "Besuch" choice ships in the served app', {
    tag: ['@SuperAdmin', '@LedVisit4097', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const { js } = await servedAppJs(rq);
    const found = ['Erstdiagnostik (L-ED)', 'Besuch', "'l_ed'"].map((t) => [t, bundleHas(js, t)] as const);
    console.log(`  ${found.map(([t, ok]) => `${t}: ${ok ? 'shipped' : 'MISSING'}`).join('; ')}`);
    for (const [t, ok] of found) expect(ok, t).toBe(true);
  });

  test('AC10 — the L-ED price list is the ticket\'s production table', {
    tag: ['@SuperAdmin', '@LedVisit4097', '@ReadOnly'],
  }, async () => {
    const l = await ladder();
    const at = (type: string, day: string) => priceOn(l, type, day);
    const got = { gkvJun: at('GKV', '2026-06-30'), gkvJul: at('GKV', '2026-07-01'), pbJun: at('PRIVAT_BASIS', '2026-06-30'), pbJul: at('PRIVAT_BASIS', '2026-07-01'), pkv: at('PRIVAT', '2026-11-03'), bg: at('BG', '2026-11-03') };
    console.log(`  ${JSON.stringify(got)}`);
    expect(got).toEqual({ gkvJun: 117.27, gkvJul: 120.86, pbJun: 117.27, pbJul: 120.86, pkv: 150, bg: 117.27 });
  });

  test('AC1 — `ledVisitAvailable` on every running/completed speech VO agrees with the rule', {
    tag: ['@SuperAdmin', '@LedVisit4097', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    const vos: any[] = [];
    for (const st of ['Aktiv', 'Fertig Behandelt']) {
      const n = await total(`/prescriptions?therapyType=speech_therapy&treatmentStatus=${encodeURIComponent(st)}&itemsPerPage=1`);
      for (let p = 1; p <= Math.ceil(n / 100); p++) vos.push(...await list(`/prescriptions?therapyType=speech_therapy&treatmentStatus=${encodeURIComponent(st)}&itemsPerPage=100&page=${p}`));
    }
    const acts = await actsOf(vos.map((v) => v.id));
    const by = new Map<number, any[]>(); for (const a of acts) by.set(idOf(a.prescription), [...(by.get(idOf(a.prescription)) ?? []), a]);
    const bad: string[] = []; const tally: Record<string, number> = {};
    for (const v of vos) {
      const it = await prodGet(rq, tok, `/prescriptions/${v.id}`, 'application/json');
      const lists = (it.prescribedTreatments ?? []).some((l: any) => l.treatment?.code === 'L-ED');
      // L-ED counts as documented when it sits on a session (legacy), or on a visit unless refused without a signature.
      const documented = (by.get(v.id) ?? []).some((a) => codes(a).includes('L-ED') && (a.visitKind !== 'l_ed' || !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true)));
      const expected = lists && !documented;
      const row = !lists ? 'does not list L-ED' : documented ? 'L-ED documented' : `lists L-ED, none yet (${it.treatmentStatus})`;
      tally[`${row} → ${it.ledVisitAvailable}`] = (tally[`${row} → ${it.ledVisitAvailable}`] ?? 0) + 1;
      if (it.ledVisitAvailable !== expected) bad.push(`${it.prescriptionId}: ${row}, served ${it.ledVisitAvailable}`);
    }
    console.log(`  ${vos.length} speech VOs: ${JSON.stringify(tally, null, 1)}`);
    if (bad.length) console.log(`  ${bad.slice(0, 20).join('\n  ')}`);
    expect(vos.length).toBeGreaterThan(50);
    expect(Object.keys(tally).some((k) => k.endsWith('→ true')), 'some VO is offered the visit (the rule is exercised both ways)').toBe(true);
    expect(bad).toEqual([]);
  });

  test('AC5/AC9/AC10/AC13 ARMED — L-ED rows: legacy ones stay on their session, visits carry only L-ED (+HB-L) at the day\'s price and add no unit', {
    tag: ['@SuperAdmin', '@LedVisit4097', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    const l = await ladder();
    const n = await total(`/activity_treatments?treatment=${LED}&itemsPerPage=1`);
    const rows: any[] = []; for (let p = 1; p <= Math.ceil(n / 200); p++) rows.push(...await list(`/activity_treatments?treatment=${LED}&itemsPerPage=200&page=${p}`));
    const voIds = [...new Set(rows.map((r) => idOf(r.prescription)))];
    const acts = await actsOf(voIds); const byAct = new Map(acts.map((a) => [a.id, a]));
    const bad: string[] = []; let legacy = 0; const visits: any[] = [];
    for (const r of rows) {
      const a = byAct.get(idOf(r.activity));
      if (!a) { bad.push(`row ${r.id}: session not readable`); continue; }
      if (a.visitKind === 'l_ed') { visits.push({ r, a }); continue; }
      legacy++;
      if (a.createdAt >= LIVE) bad.push(`row ${r.id}: L-ED added to a treatment session saved since 3.17.0 (AC9)`);
    }
    const vo = new Map<number, any>();
    for (const id of new Set(visits.map((x) => idOf(x.a.prescription)))) vo.set(id, await prodGet(rq, tok, `/prescriptions/${id}`, 'application/json'));
    for (const { r, a } of visits) {
      const v = vo.get(idOf(a.prescription))!; const day = String(a.date).slice(0, 10);
      const extra = codes(a).filter((c: string) => c !== 'L-ED' && c !== 'HB-L');
      if (extra.length) bad.push(`${v.prescriptionId} visit ${a.id}: carries ${extra.join('+')} (AC9)`);
      const want = priceOn(l, TARIFF[v.insuranceType], day);
      if (want !== undefined && Math.abs(Number(r.calculatedTariff) - want) > 0.005) bad.push(`${v.prescriptionId} visit ${day}: L-ED ${r.calculatedTariff}, price of the day ${want} (AC10)`);
      if (a.calculatedTreatmentDuration !== undefined && Number(a.calculatedTreatmentDuration) !== 60) bad.push(`${v.prescriptionId} visit ${day}: ${a.calculatedTreatmentDuration} min (AC8)`);
    }
    for (const v of vo.values()) {
      const counted = acts.filter((a) => idOf(a.prescription) === v.id && a.visitKind !== 'l_ed' && delivered(a)).length;
      if (v.activityCount !== counted) bad.push(`${v.prescriptionId}: activityCount ${v.activityCount}, delivered treatments ${counted} (AC5)`);
    }
    // AC9: no treatment session saved since the release carries L-ED. Walk activities back from the end.
    const at = await total('/activities?itemsPerPage=1'); let since = 0; let ledOnNew = 0;
    for (let p = Math.ceil(at / 200); p >= 1; p--) {
      const page = await list(`/activities?itemsPerPage=200&page=${p}`);
      for (const a of page) if (a.createdAt >= LIVE) { since++; if (a.visitKind !== 'l_ed' && codes(a).includes('L-ED')) ledOnNew++; }
      if (page.every((a) => a.createdAt < LIVE)) break;
    }
    console.log(`  L-ED rows ${rows.length} on ${voIds.length} VOs: on treatment sessions (before the change) ${legacy}, on L-ED visits ${visits.length}; sessions saved since ${LIVE}: ${since}, treatment sessions with L-ED ${ledOnNew}; problems ${bad.length}`);
    if (bad.length) console.log(`  ${bad.slice(0, 20).join('\n  ')}`);
    if (!visits.length) test.info().annotations.push({ type: 'armed', description: 'no L-ED visit documented on production yet' });
    expect(rows.length, 'production holds L-ED rows').toBeGreaterThan(0);
    expect(ledOnNew, 'AC9: no new treatment session carries L-ED').toBe(0);
    expect(bad).toEqual([]);
  });
});
