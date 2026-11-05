import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4261 (PR #4282): the facility report (Berichte), its session export and the patient's
 * "Behandlungen" list count a session exactly when it was delivered — not planned, and not refused without a
 * signature (a refusal WITH a signature counts; an empty type counts).
 *
 * STRICTLY READ-ONLY (GETs + `/auth`). The oracle is the sessions themselves (`/activities?prescription[]=` of
 * every VO at the facility and therapy), compared with the screens' own reads: `/prescriptions/reports-data`
 * (rows: `id` = the VO, `prescribedTreatments` = "# Beh.", `latestTreatmentDate` = "Letzte Beh.", `section`
 * main | inactive = "Patienten ohne Rezept"), `/prescriptions/session-report` with the same selection
 * ("Behandlungen exportieren") and with `patient=` (the Patient Management list). The tiles are computed in the app
 * from "# Beh." (Σ rows, rows > 0). Fixtures: facility/therapy pairs where production holds planned sessions and
 * refusals with a signature in October 2026 — the two kinds the old rule got wrong. NO PATIENT DATA is logged.
 */
const PERIOD = { start: '2026-10-01', end: '2026-10-31' };
const PAIRS: [number, string][] = [[88, 'physiotherapy'], [197, 'ergotherapy'], [171, 'physiotherapy'], [112, 'physiotherapy'], [20, 'physiotherapy'], [250, 'physiotherapy'], [39, 'ergotherapy'], [143, 'ergotherapy']];
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const day = (a: any) => String(a.date).slice(0, 10);
const delivered = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true);
const oldRule = (a: any) => a.rejectedTreatment !== true; // before: planned sessions (saved without a start time) counted, every refusal dropped
const dmy = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const minusDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

type Pair = { er: number; dept: string; vos: any[]; acts: any[]; report: any[]; sessions: any[] };

test.describe('PRODUCTION #4261 the facility report counts delivered sessions only (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rq: APIRequestContext; let tok = '';
  const data: Pair[] = [];
  const get = (p: string) => prodGet(rq, tok, p, 'application/json');
  const list = async (p: string) => { const b = await get(p); return (Array.isArray(b) ? b : b.member ?? []) as any[]; };
  const actsOf = async (ids: number[]) => { const out: any[] = []; for (let i = 0; i < ids.length; i += 30) out.push(...await list(`/activities?${ids.slice(i, i + 30).map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=5000`)); return out; };

  test.beforeAll(async () => {
    test.setTimeout(1_800_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const sel = (er: number, dept: string) => `startDate=${PERIOD.start}&endDate=${PERIOD.end}&elderlyCareHome=${er}&department=${dept}`;
    for (const [er, dept] of PAIRS) {
      const n = (await prodGet(rq, tok, `/prescriptions?elderlyCareHome=${er}&therapyType=${dept}&itemsPerPage=1`)).totalItems;
      const vos: any[] = []; for (let p = 1; p <= Math.ceil(n / 100); p++) vos.push(...await list(`/prescriptions?elderlyCareHome=${er}&therapyType=${dept}&itemsPerPage=100&page=${p}`));
      data.push({ er, dept, vos, acts: await actsOf(vos.map((v) => v.id)), report: await list(`/prescriptions/reports-data?${sel(er, dept)}`), sessions: await list(`/prescriptions/session-report?${sel(er, dept)}`) });
    }
  });
  test.afterAll(async () => { await rq?.dispose(); });

  const inPeriod = (a: any) => day(a) >= PERIOD.start && day(a) <= PERIOD.end;
  const patientOf = (p: Pair) => new Map(p.vos.map((v) => [v.id, idOf(v.patient)]));

  test('fixtures — October holds the sessions the old rule got wrong (planned, refused with a signature)', {
    tag: ['@SuperAdmin', '@ReportDelivered4261', '@ReadOnly'],
  }, async () => {
    let planned = 0; let signed = 0; let unsigned = 0; let empty = 0; let dbl = 0;
    for (const p of data) for (const a of p.acts.filter(inPeriod)) {
      if (a.treatmentType === 'planned') planned++;
      if (a.rejectedTreatment === true) (a.rejectedTreatmentWithSignature === true ? signed++ : unsigned++);
      if (a.treatmentType === undefined || a.treatmentType === '') empty++;
      if (a.doubleTreatment === true) dbl++;
    }
    console.log(`  ${data.length} facility/therapy pairs, ${data.reduce((s, p) => s + p.vos.length, 0)} VOs, October sessions: planned ${planned}, refused with signature ${signed}, refused without ${unsigned}, empty type ${empty}, Doppelbehandlung ${dbl}`);
    expect(planned, 'planned sessions in the period').toBeGreaterThan(0);
    expect(signed, 'refusals with a signature in the period').toBeGreaterThan(0);
  });

  test('AC1/AC2 — "# Beh." and "Letzte Beh." of every main row are the patient\'s delivered sessions', {
    tag: ['@SuperAdmin', '@ReportDelivered4261', '@ReadOnly'],
  }, async () => {
    const bad: string[] = []; let rows = 0; let moved = 0; let notAvailable = 0;
    for (const p of data) {
      const pat = patientOf(p);
      for (const r of p.report.filter((x) => x.section === 'main')) {
        rows++;
        const patient = pat.get(Number(r.id));
        const mine = p.acts.filter((a) => pat.get(idOf(a.prescription)) === patient);
        const want = mine.filter((a) => inPeriod(a) && delivered(a)).length;
        const old = mine.filter((a) => inPeriod(a) && oldRule(a)).length;
        const last = mine.filter(delivered).map(day).sort().at(-1);
        const wantLast = last ? dmy(last) : 'Nicht verfügbar';
        if (old !== want) moved++;
        if (!last) notAvailable++;
        if (Number(r.prescribedTreatments) !== want) bad.push(`er${p.er} VO id ${r.id}: # Beh. ${r.prescribedTreatments}, delivered ${want} (old rule ${old})`);
        if (r.latestTreatmentDate !== wantLast && !(wantLast === 'Nicht verfügbar' && !r.latestTreatmentDate)) bad.push(`er${p.er} VO id ${r.id}: Letzte Beh. ${r.latestTreatmentDate}, delivered ${wantLast}`);
      }
    }
    console.log(`  ${rows} main rows: mismatches ${bad.length}; rows whose "# Beh." differs under the old rule ${moved}; rows with no delivered session ever ${notAvailable}`);
    if (bad.length) console.log(`  ${bad.slice(0, 20).join('\n  ')}`);
    expect(rows).toBeGreaterThan(50);
    expect(moved, 'the old and new rule disagree on some row (the check discriminates)').toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  test('AC2 lower section — "Patienten ohne Rezept" are patients with no main row and a delivered session in the 4 weeks before', {
    tag: ['@SuperAdmin', '@ReportDelivered4261', '@ReadOnly'],
  }, async () => {
    const from = minusDays(PERIOD.start, 28); const to = minusDays(PERIOD.start, 1);
    const bad: string[] = []; let lower = 0; let candidates = 0;
    for (const p of data) {
      const pat = patientOf(p);
      const main = new Set(p.report.filter((x) => x.section === 'main').map((x) => pat.get(Number(x.id))));
      const listed = new Set(p.report.filter((x) => x.section !== 'main').map((x) => pat.get(Number(x.id))));
      lower += listed.size;
      const inWindow = (a: any) => day(a) >= from && day(a) <= to && delivered(a);
      const hadSession = new Set(p.acts.filter(inWindow).map((a) => pat.get(idOf(a.prescription))));
      for (const x of listed) if (!hadSession.has(x)) bad.push(`er${p.er}: a listed patient has no delivered session ${from}…${to}`);
      for (const x of hadSession) if (!main.has(x)) { candidates++; if (!listed.has(x)) {
        // The section's other conditions: the patient's newest VO here not deceased / no follow-up.
        const newest = p.vos.filter((v) => idOf(v.patient) === x).sort((a, b) => a.id - b.id).at(-1);
        if (!['deceased', 'no_follow_up'].includes(newest?.followupStatus)) bad.push(`er${p.er}: a patient with a delivered session before the period is missing (newest VO ${newest?.prescriptionId}, follow-up ${newest?.followupStatus ?? 'none'})`);
      } }
      // Only planned / refused-without-signature sessions before the period never list a patient.
      for (const x of listed) if (!p.acts.some((a) => pat.get(idOf(a.prescription)) === x && inWindow(a))) bad.push(`er${p.er}: listed on a non-delivered session only`);
      for (const r of p.report.filter((y) => y.section !== 'main')) if (Number(r.prescribedTreatments) !== 0) bad.push(`er${p.er} lower row ${r.id}: # Beh. ${r.prescribedTreatments}`);
    }
    console.log(`  lower-section patients ${lower}; patients with a delivered session in the 4 weeks before and no main row ${candidates}; problems ${bad.length}`);
    if (bad.length) console.log(`  ${bad.slice(0, 20).join('\n  ')}`);
    expect(bad).toEqual([]);
  });

  test('AC4 — "Behandlungen exportieren" lists exactly the delivered sessions, as many as the tile', {
    tag: ['@SuperAdmin', '@ReportDelivered4261', '@ReadOnly'],
  }, async () => {
    const bad: string[] = []; let total = 0;
    for (const p of data) {
      const want = new Set(p.acts.filter((a) => inPeriod(a) && delivered(a)).map((a) => a.id));
      const got = new Set(p.sessions.map((s) => Number(s.id)));
      const tile = p.report.filter((x) => x.section === 'main').reduce((s, x) => s + Number(x.prescribedTreatments), 0);
      const missing = [...want].filter((x) => !got.has(x)); const extra = [...got].filter((x) => !want.has(x));
      const extraKinds = extra.map((id) => p.acts.find((a) => a.id === id)).map((a) => (a ? (a.treatmentType === 'planned' ? 'planned' : a.rejectedTreatment ? 'refused-unsigned' : 'other') : 'not at this facility'));
      console.log(`  er${p.er} ${p.dept}: export ${got.size}, delivered ${want.size}, tile "Behandlungen durchgeführt" ${tile}; missing ${missing.length}, extra ${extra.length} ${JSON.stringify(extraKinds)}`);
      total += got.size;
      if (missing.length || extra.length) bad.push(`er${p.er}: missing ${missing.length}, extra ${extra.length}`);
      if (got.size !== tile) bad.push(`er${p.er}: export ${got.size} ≠ tile ${tile}`);
    }
    expect(total).toBeGreaterThan(100);
    expect(bad).toEqual([]);
  });

  test('AC3 — the patient\'s "Behandlungen" list is exactly their delivered sessions', {
    tag: ['@SuperAdmin', '@ReportDelivered4261', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    // The patients carrying a planned session or a refusal with a signature in October.
    const ids = new Set<number>();
    for (const p of data) { const pat = patientOf(p); for (const a of p.acts.filter(inPeriod)) if (a.treatmentType === 'planned' || (a.rejectedTreatment && a.rejectedTreatmentWithSignature)) ids.add(pat.get(idOf(a.prescription))!); }
    const sample = [...ids].slice(0, 20);
    const bad: string[] = []; let shown = 0; let planned = 0; let signed = 0;
    for (const pid of sample) {
      const vos = await list(`/prescriptions?patient.id=${pid}&itemsPerPage=200`);
      const acts = await actsOf(vos.map((v) => v.id));
      planned += acts.filter((a) => a.treatmentType === 'planned').length;
      signed += acts.filter((a) => a.rejectedTreatment && a.rejectedTreatmentWithSignature).length;
      const want = new Set(acts.filter(delivered).map((a) => a.id));
      const got = new Set((await list(`/prescriptions/session-report?patient=${pid}`)).map((s) => Number(s.id)));
      shown += got.size;
      const missing = [...want].filter((x) => !got.has(x)).length; const extra = [...got].filter((x) => !want.has(x)).length;
      if (missing || extra) bad.push(`patient #${sample.indexOf(pid) + 1}: listed ${got.size}, delivered ${want.size} (missing ${missing}, extra ${extra})`);
    }
    console.log(`  ${sample.length} patients: ${shown} listed sessions; their planned sessions ${planned}, refusals with a signature ${signed}; problems ${bad.length}`);
    if (bad.length) console.log(`  ${bad.join('\n  ')}`);
    expect(sample.length).toBeGreaterThan(5);
    expect(bad).toEqual([]);
  });
});
