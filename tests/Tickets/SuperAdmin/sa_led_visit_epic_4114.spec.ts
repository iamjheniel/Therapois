import { test, expect } from '../../fixtures/session';
import { LedVisitApi, TR, CHECK, T, addMonths, addDays, type Vo } from '../../../Pages/superadmin/sa.led-visit.page';

/**
 * RC 3.17 epic #4114 — L-ED documented as its own visit, with same-day and double-billing checks.
 * API half; the screens are in `sa_led_visit_screens_4114.spec.ts`. All five PRs (#4132, #4140, #4133,
 * #4135, #4150) are on `release/3.17.0`; staging reports 3.17.0.
 *
 * WRITES: every test builds throw-away speech VOs (shaped from the PM's 6430-5) on QA patients that hold
 * no speech VO, documents through the Doku endpoint, and SOFT-DELETES them in `finally`. One patient per
 * ticket (and separate calendar years for #4117), because the same-day rule and two of the warnings look
 * across all of a patient's VOs. Nothing of the PM's patient 6430 is written except the check re-run of the
 * #4118 fixtures, which is exactly what opening their billing validation page does.
 *
 * Staging prices L-ED at 117,27 (GKV / BG) and 150,00 (PKV) — it has no 1 Jul 2026 price, so production's
 * 120,86 is not expected here (#4097 Testing Guidance).
 */
const P4097 = 9144; const P4097_DATES = 9132; const P4115 = 9134; const P4116 = 9597; const P4118 = 9141;
const noWarning = (v: { passed: boolean | null } | null) => v === null || v.passed !== false;

test.describe('#4114 L-ED epic — API', () => {
  test('Deployment — the three checks are registered with the ticket scope; L-ED is in the catalogue', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ request }) => {
    const api = new LedVisitApi(request);
    const checks = await api.get('/validations?itemsPerPage=200');
    const by = (d: string) => checks.find((c: any) => c.description === d);
    for (const [d, ins, scope] of [
      ['repeat_l_ed_within_6_months', ['public', 'privat_basis'], 'patient'],
      ['diagnostic_units_per_calendar_year', ['public', 'privat_basis'], 'patient'],
      ['l_ed_documented', ['public', 'private', 'privat_basis', 'accident'], 'vo'],
    ] as const) {
      const c = by(d);
      console.log(`  ${d}: id ${c?.id} ${c?.timing} ${c?.severity} ${c?.category} ${JSON.stringify(c?.applicableInsuranceTypes)} ${JSON.stringify(c?.applicableTherapyAreas)} scope ${c?.scope}`);
      expect(c, d).toBeTruthy();
      expect([c.timing, c.severity, c.category, c.scope]).toEqual(['billing', 'warning', 'plausibility', scope]);
      expect([...c.applicableInsuranceTypes].sort()).toEqual([...ins].sort());
      expect(c.applicableTherapyAreas).toEqual(['speech_therapy']);
    }
    const led = (await api.get('/treatments?code=L-ED&itemsPerPage=5')).find((t: any) => t.code === 'L-ED');
    console.log(`  L-ED: id ${led.id} ${led.kind} ${led.duration} min, GKV ${led.tariffGkv} PKV ${led.tariffPrivat} BG ${led.tariffBg}`);
    expect([led.id, led.duration]).toEqual([TR.LED, 60]);
  });

  // ─────────────────────────────── #4097 ───────────────────────────────
  test('#4097 AC1/2/5/6/7/8/9/11 — an L-ED visit on a GKV VO: offered, own rows, 0 units, start + validity, copayment', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const api = new LedVisitApi(request);
    try {
      const A = await api.vo('A', { patient: P4097, issued: '2026-10-01', lines: [[TR.LE30H, '10'], [TR.LED, '1'], [TR.HBL, '10'], [TR.ABL, '1']] });
      const N = await api.vo('N no L-ED', { patient: P4097, issued: '2026-10-01', lines: [[TR.LE30H, '10'], [TR.HBL, '10']] });
      expect((await api.item(A.id)).ledVisitAvailable, 'AC1 row 1: lists L-ED, none yet → offered').toBe(true);
      expect((await api.item(N.id)).ledVisitAvailable, 'AC1 row 2: does not list L-ED → not offered').toBe(false);
      const n = await api.visit(N, '2026-10-20');
      expect([n.status, n.body?.violations?.[0]?.code], 'AC1 row 2: the server refuses it too').toEqual([422, 'ACTIVITY_LED_VISIT_UNAVAILABLE']);

      // Ticket AC7 row 1: VO issued Thu 1 Oct 2026, only an L-ED visit on Tue 20 Oct 2026.
      const r = await api.visit(A, '2026-10-20');
      expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
      const [v] = await api.sessions(A.id);
      const led = v.activityTreatments.find((x: any) => x.treatment.code === 'L-ED');
      console.log(`  visit ${v.id}: kind ${v.visitKind}, rows ${LedVisitApi.rows(v).join('+')}, L-ED ${led.calculatedTariff}, ${v.calculatedTreatmentDuration} min`);
      expect(v.visitKind).toBe('l_ed');
      expect(LedVisitApi.rows(v), 'AC9: the visit carries L-ED + HB-L only (no AB-L, no Heilmittel)').toEqual(['HB-L', 'L-ED']);
      expect(led.calculatedTariff, 'AC10: L-ED at its day\'s price (staging 117,27)').toBeCloseTo(117.27, 2);
      expect(v.calculatedTreatmentDuration, 'AC8: the L-ED duration, not the VO\'s 30').toBe(60);
      const it = await api.item(A.id);
      console.log(`  A after: ${it.activityCount}/${it.totalTreatments}, status ${it.treatmentStatus}, start ${it.treatmentStartDate}, validity ${it.validityDate}, revenue ${it.totalRevenue}, copayment ${it.copaymentAmount}, ledVisitAvailable ${it.ledVisitAvailable}`);
      expect(it.activityCount, 'AC5: 0 / 10').toBe(0);
      expect(it.treatmentStatus, 'AC5: status unchanged').toBe('Aktiv');
      expect(String(it.treatmentStartDate).slice(0, 10), 'AC6: started on the L-ED day').toBe('2026-10-20');
      expect(String(it.validityDate).slice(0, 10), 'AC7 row 1: validity ends 18 May 2027').toBe('2027-05-18');
      expect(it.ledVisitAvailable, 'AC1 row 3: a delivered visit → not offered again').toBe(false);
      expect(it.totalRevenue).toBeCloseTo(117.27 + 22.38, 2);
      expect(it.copaymentAmount, 'AC11: copayment 10 % of L-ED + HB-L, plus 10 EUR').toBeCloseTo(Math.round((0.1 * (117.27 + 22.38) + 10) * 100) / 100, 2);
      const second = await api.visit(A, '2026-10-21');
      expect([second.status, second.body?.violations?.[0]?.code], 'a second visit is refused').toEqual([422, 'ACTIVITY_LED_VISIT_UNAVAILABLE']);
      const sd = await api.verdict(A.id, CHECK.START_DEADLINE);
      console.log(`  start-deadline check: ${JSON.stringify(sd)}`);
      expect(noWarning(sd), 'AC7 row 1: the start-deadline check passes').toBe(true);

      // A treatment after the visit: own Heilmittel + fees, AB-L lands here and not on the visit; no L-ED.
      expect((await api.treatment(A, '2026-10-21')).status).toBe(200);
      const t1 = (await api.sessions(A.id)).find((x) => x.visitKind === 'treatment')!;
      console.log(`  first treatment ${t1.id}: ${LedVisitApi.rows(t1).join('+')}`);
      expect(LedVisitApi.rows(t1), 'AC9: the first treatment carries its own Heilmittel and fees, AB-L, and no L-ED').toEqual(['AB-L', 'HB-L', 'L-E30H']);
      expect((await api.item(A.id)).activityCount, 'AC5: the treatment counts, the visit does not').toBe(1);
    } finally { await api.cleanup(); }
  });

  test('#4097 AC1/AC3/AC4/AC5 — planned and unsigned-refused visits; Completed VO; edit, delete; prefill skips the visit', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(500_000);
    const api = new LedVisitApi(request);
    try {
      const C = await api.vo('C planned', { patient: P4097, issued: '2026-10-01' });
      expect((await api.visit(C, '2026-10-06', { treatmentType: 'planned' })).status).toBe(200);
      expect((await api.item(C.id)).ledVisitAvailable, 'AC1 row 3: a planned visit counts → not offered').toBe(false);
      const D = await api.vo('D refused', { patient: P4097, issued: '2026-10-01' });
      expect((await api.visit(D, '2026-10-06', { rejectedTreatment: true, rejectedTreatmentWithSignature: false })).status).toBe(200);
      expect((await api.item(D.id)).ledVisitAvailable, 'AC1 row 3: refused without signature does not count → offered again').toBe(true);

      // AC1 row 5 + AC5: 1 prescribed treatment, documented → Completed; the visit is still offered and saves.
      const E = await api.vo('E one unit', { patient: P4097, issued: '2026-10-01', lines: [[TR.LE30H, '1'], [TR.LED, '1'], [TR.HBL, '1']] });
      expect((await api.treatment(E, '2026-10-07')).status).toBe(200);
      let e = await api.item(E.id);
      console.log(`  E after its only treatment: ${e.activityCount}/${e.totalTreatments} ${e.treatmentStatus}, ledVisitAvailable ${e.ledVisitAvailable}`);
      expect(e.treatmentStatus).toBe('Fertig Behandelt');
      expect(e.ledVisitAvailable, 'AC1 row 5: Completed and L-ED missing → offered').toBe(true);
      const ev = await api.visit(E, '2026-10-08');
      expect(ev.status, `AC5: never the "no more treatments" stop — ${JSON.stringify(ev.body).slice(0, 200)}`).toBe(200);
      e = await api.item(E.id);
      expect([e.activityCount, e.treatmentStatus], 'AC5: 1 / 1, never 2 / 1; status unchanged').toEqual([1, 'Fertig Behandelt']);
      const tr = await api.treatment(E, '2026-10-09');
      console.log(`  E: a further treatment → ${tr.status} ${tr.body?.violations?.[0]?.code ?? ''}`);
      expect(tr.status, 'AC1 row 5: only the visit, never another treatment').toBe(422);

      // AC4: treatment, then a later visit → the VO's last notes are the treatment's, not the visit's.
      const B = await api.vo('B prefill', { patient: P4097, issued: '2026-10-01' });
      expect((await api.treatment(B, '2026-10-12', { notes: 'QA #4097 AC4 treatment note' })).status).toBe(200);
      expect((await api.visit(B, '2026-10-13', { notes: 'QA #4097 AC4 visit note' })).status).toBe(200);
      const lastNotes = (await api.get(`/prescriptions?id[]=${B.id}`))[0].lastNotes;
      console.log(`  B lastNotes: "${lastNotes}"`);
      expect(lastNotes, 'AC4: "Letzte Doku übernehmen" reads the last entry that is not a visit').toBe('QA #4097 AC4 treatment note');

      // AC3: edit keeps the kind and the rows; delete re-offers the visit.
      const visit = (await api.sessions(B.id)).find((x) => x.visitKind === 'l_ed')!;
      const p = await api.send('PATCH', `/activities/${visit.id}`, { notes: 'QA #4097 AC3 edited', date: '2026-10-14T09:00:00+00:00' }, 'application/merge-patch+json');
      expect(p.status, JSON.stringify(p.body).slice(0, 200)).toBe(200);
      const edited = (await api.sessions(B.id)).find((x) => x.id === visit.id)!;
      console.log(`  edited visit: ${edited.date.slice(0, 10)} ${edited.visitKind} ${LedVisitApi.rows(edited).join('+')}`);
      expect([edited.visitKind, LedVisitApi.rows(edited), edited.date.slice(0, 10)], 'AC3: still a visit, still L-ED + HB-L, new date').toEqual(['l_ed', ['HB-L', 'L-ED'], '2026-10-14']);
      expect((await api.send('DELETE', `/activities/${visit.id}`)).status).toBe(204);
      const b = await api.item(B.id);
      console.log(`  after delete: ledVisitAvailable ${b.ledVisitAvailable}, revenue ${b.totalRevenue}`);
      expect(b.ledVisitAvailable, 'AC3: deleting the visit offers it again').toBe(true);
      expect(b.totalRevenue, 'AC3: L-ED leaves the VO\'s billing').toBeCloseTo(52.12 + 22.38, 2);
    } finally { await api.cleanup(); }
  });

  test('#4097 AC6/AC7 — the visit is an appointment for the interruption and weekly-frequency checks', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(500_000);
    const api = new LedVisitApi(request);
    try {
      // Ticket AC7 rows 4-6: L-ED visit Mon 5 Oct; first treatment 14 / 15 days later; or two more in the week.
      const X = await api.vo('X gap 15', { patient: P4097_DATES, issued: '2026-10-01' });
      const Y = await api.vo('Y gap 14', { patient: P4097_DATES, issued: '2026-10-01' });
      const Z = await api.vo('Z week', { patient: P4097_DATES, issued: '2026-10-01' });
      for (const [vo, d] of [[X, '2026-10-05'], [Y, '2026-10-05'], [Z, '2026-10-05']] as [Vo, string][]) expect((await api.visit(vo, d)).status).toBe(200);
      expect((await api.treatment(X, '2026-10-20')).status).toBe(200);
      expect((await api.treatment(Y, '2026-10-19')).status).toBe(200);
      expect((await api.treatment(Z, '2026-10-07')).status).toBe(200);
      expect((await api.treatment(Z, '2026-10-09')).status).toBe(200);
      const gx = await api.verdict(X.id, CHECK.INTERRUPTION); const gy = await api.verdict(Y.id, CHECK.INTERRUPTION); const fz = await api.verdict(Z.id, CHECK.FREQUENCY);
      console.log(`  X interruption: ${JSON.stringify(gx)}\n  Y interruption: ${JSON.stringify(gy)}\n  Z frequency: ${JSON.stringify(fz)}`);
      expect(gx?.passed, 'AC7: 5 Oct → 20 Oct (15 days) reports a gap').toBe(false);
      expect(gx?.note ?? '').toMatch(/05\.10\.2026[\s\S]*20\.10\.2026/);
      expect(noWarning(gy), 'AC7: 5 Oct → 19 Oct (14 days) is no gap').toBe(true);
      expect(fz?.passed, 'AC7: visit Mon + treatments Wed and Fri = 3 in the week → fails').toBe(false);
    } finally { await api.cleanup(); }
  });

  test('#4097 AC10 — L-ED priced per insurance type on the visit\'s day (Privat Basis = GKV, PKV 150, BG list)', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const api = new LedVisitApi(request);
    try {
      const want: Record<string, number> = { privat_basis: 117.27, private: 150, accident: 117.27 };
      let d = 15;
      for (const [ins, price] of Object.entries(want)) {
        const vo = await api.vo(ins, { patient: P4097, issued: '2026-10-01', ins });
        expect((await api.visit(vo, `2026-10-${d++}`)).status).toBe(200);
        const [s] = await api.sessions(vo.id);
        const led = s.activityTreatments.find((x: any) => x.treatment.code === 'L-ED');
        const uncounted = (await api.item(vo.id)).uncountedActivityTreatmentIds ?? [];
        console.log(`  ${ins}: L-ED ${led.calculatedTariff} (resolved ${led.resolvedTariff}), uncounted ${JSON.stringify(uncounted)}`);
        expect(led.calculatedTariff, ins).toBeCloseTo(price, 2);
        expect(uncounted.map(Number), `${ins}: no "Zählt nicht" for L-ED`).not.toContain(led.id);
      }
    } finally { await api.cleanup(); }
  });

  test('#4097 AC12/AC13 — 6430-5 (L-ED added before the change) keeps its session, units and price', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ request }) => {
    const api = new LedVisitApi(request);
    const it = await api.item(32473);
    const [first] = await api.sessions(32473);
    console.log(`  6430-5: ${it.activityCount}/${it.totalTreatments}, ledVisitAvailable ${it.ledVisitAvailable}; session ${first.id} ${first.date.slice(0, 10)} ${first.visitKind} ${LedVisitApi.rows(first).join('+')}`);
    expect(first.visitKind, 'AC13: an old session stays a treatment').toBe('treatment');
    expect(LedVisitApi.rows(first)).toEqual(['HB-L', 'L-E30H', 'L-ED']);
    expect(first.activityTreatments.find((x: any) => x.treatment.code === 'L-ED').calculatedTariff).toBeCloseTo(117.27, 2);
    expect(it.activityCount).toBe(8);
    expect(it.ledVisitAvailable, 'AC1 row 4: L-ED already on a session → not offered').toBe(false);
  });

  // ─────────────────────────────── #4115 ───────────────────────────────
  test('#4115 AC1/AC2/AC4/AC5/AC6/AC8 — an L-ED visit and a treatment on one day are refused, across VOs', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(700_000);
    const api = new LedVisitApi(request);
    const same = (r: any) => ({ status: r.status, codes: (r.body?.violations ?? []).map((v: any) => `${v.code}|${v.message}|${v.payload?.date}|${v.payload?.voNumber}`) });
    try {
      const A = await api.vo('A treatments', { patient: P4115, issued: '2026-10-01', lines: [[TR.LE30H, '20'], [TR.LED, '1'], [TR.HBL, '20'], [TR.LBD, '2']] });
      const mk = (l: string, ins = 'public') => api.vo(l, { patient: P4115, issued: '2026-10-01', ins });
      const [B, C, D, E, F, PB, PKV, BG] = [await mk('B'), await mk('C'), await mk('D'), await mk('E'), await mk('F'), await mk('PB', 'privat_basis'), await mk('PKV', 'private'), await mk('BG', 'accident')];
      const log = (k: string, r: any) => { const s = same(r); console.log(`  ${k}: ${s.status} ${s.codes.join(' ; ')}`); return s; };

      expect((await api.treatment(A, '2026-10-13')).status).toBe(200);
      let s = log('row 1: visit B on a treatment day (13.10, VO A)', await api.visit(B, '2026-10-13'));
      expect(s).toEqual({ status: 422, codes: [`ACTIVITY_LED_TREATMENT_SAME_DAY|controls.activity.led_same_day_led_visit|2026-10-13|${A.prescriptionId}`] });
      s = log('row 1 same VO: visit A on its own treatment day', await api.visit(A, '2026-10-13'));
      expect(s.status).toBe(422);
      expect((await api.visit(C, '2026-10-14')).status, 'row 4: a visit the day after a treatment saves').toBe(200);
      s = log('row 3: treatment A on the visit day 14.10 (VO C)', await api.treatment(A, '2026-10-14'));
      expect(s).toEqual({ status: 422, codes: [`ACTIVITY_LED_TREATMENT_SAME_DAY|controls.activity.led_same_day_treatment|2026-10-14|${C.prescriptionId}`] });
      expect((await api.treatment(A, '2026-10-15')).status, 'row 5: a treatment the day after a visit saves').toBe(200);
      s = log('row 6: visit D + treatment A on 16.10 in one save', await api.save([{ vo: D, date: '2026-10-16', kind: 'visit' }, { vo: A, date: '2026-10-16' }]));
      expect(s.status).toBe(422);
      expect(s.codes.map((c) => c.split('|')[1]).sort(), 'row 6: both refused, each with its own message').toEqual(['controls.activity.led_same_day_led_visit', 'controls.activity.led_same_day_treatment']);
      s = log('row 7: Privat Basis visit on the GKV treatment day 13.10', await api.visit(PB, '2026-10-13'));
      expect(s.status, 'row 7 / AC2: Privat Basis takes part').toBe(422);
      expect((await api.visit(PKV, '2026-10-13')).status, 'AC2: a full PKV visit is never refused').toBe(200);
      expect((await api.visit(BG, '2026-10-15')).status, 'AC2: a BG/UV visit is never refused').toBe(200);
      expect((await api.treatment(A, '2026-10-17')).status).toBe(200);
      // AC2: a refused-without-signature treatment is not delivered → no clash; a visit on a PT-VO day neither.
      expect((await api.treatment(A, '2026-10-20', { rejectedTreatment: true, rejectedTreatmentWithSignature: false })).status).toBe(200);
      expect((await api.visit(F, '2026-10-20')).status, 'AC2: an unsigned-refused treatment does not count').toBe(200);

      // AC4: planned → performed, and a date change, are checked as they will be.
      expect((await api.visit(E, '2026-10-19')).status).toBe(200);
      expect((await api.treatment(A, '2026-10-19', { treatmentType: 'planned' })).status, 'AC2: a planned entry is not checked when saved').toBe(200);
      const planned = (await api.sessions(A.id)).find((x) => x.date.startsWith('2026-10-19'))!;
      let p = await api.send('PATCH', `/activities/${planned.id}`, { treatmentType: 'done' }, 'application/merge-patch+json');
      console.log(`  AC4 planned → performed: ${p.status} ${JSON.stringify(p.body?.violations ?? p.body).slice(0, 200)}`);
      expect(p.status).toBe(422);
      expect((await api.sessions(A.id)).find((x) => x.id === planned.id)!.treatmentType, 'it stays planned').toBe('planned');
      const cVisit = (await api.sessions(C.id))[0];
      p = await api.send('PATCH', `/activities/${cVisit.id}`, { date: '2026-10-15T09:00:00+00:00' }, 'application/merge-patch+json');
      console.log(`  AC4 visit C moved onto treatment day 15.10: ${p.status} ${JSON.stringify(p.body?.violations ?? p.body).slice(0, 200)}`);
      expect(p.status).toBe(422);
      expect((await api.sessions(C.id))[0].date.slice(0, 10), 'it keeps its old date').toBe('2026-10-14');

      // AC5: "Heilmittel hinzufügen".
      const t13 = (await api.sessions(A.id)).find((x) => x.date.startsWith('2026-10-13'))!;
      const add = (session: any, treatment: number, vo: Vo) => api.send('POST', '/activity_treatments', { activity: `/activities/${session.id}`, treatment: T(treatment), prescription: `/prescriptions/${vo.id}`, durationOverride: treatment === TR.LBD ? 30 : 60 });
      s = log('AC5: add L-ED to the 13.10 treatment session', await add(t13, TR.LED, A));
      expect(s.status).toBe(422);
      expect(s.codes[0]).toContain('led_same_day_led_visit');
      s = log('AC5: add L-BD to visit C', await add(cVisit, TR.LBD, C));
      expect(s.status).toBe(422);
      expect(s.codes[0]).toContain('led_same_day_treatment');
      expect((await add(t13, TR.LBD, A)).status, 'AC5: a treatment code on a treatment session is added').toBeLessThan(300);

      // AC6: the bulk add, as a dry run (writes nothing).
      const bulk = async (vo: Vo, treatment: number, ids: number[]) => (await api.send('POST', '/activity_treatments/bulk', { prescription: vo.id, treatment, activities: ids, addToPrescription: false, dryRun: true })).body;
      const b1 = await bulk(C, TR.LBD, [cVisit.id]);
      const aIds = (await api.sessions(A.id)).filter((x) => x.treatmentType === 'done' && !x.rejectedTreatment).map((x) => x.id);
      const b2 = await bulk(A, TR.LED, aIds);
      const b3 = await bulk(A, TR.LBD, aIds);
      const ab = (b: any) => `added ${b.added} / skipped ${b.skipped}`;
      console.log(`  AC6 dry runs: L-BD on visit C → ${ab(b1)}; L-ED on A's ${aIds.length} sessions → ${ab(b2)}; L-BD on A's sessions → ${ab(b3)}`);
      expect([b1.added, b1.skipped], 'L-BD on an L-ED visit is skipped').toEqual([0, 1]);
      expect(b2.added, 'L-ED onto a treatment day is never added').toBe(0);
      expect(b3.added, 'L-BD on treatment sessions is added as before').toBeGreaterThan(0);

      // AC8: two identical treatments of one VO on one day → the existing duplicate refusal.
      // An exact resend (same note) is absorbed as an offline retry; a second, different entry is the duplicate.
      const n15 = (await api.sessions(A.id)).filter((x) => x.date.startsWith('2026-10-15')).length;
      s = log('AC8: an identical resend of the 15.10 treatment', await api.treatment(A, '2026-10-15'));
      expect((await api.sessions(A.id)).filter((x) => x.date.startsWith('2026-10-15')).length, 'an exact resend stores nothing').toBe(n15);
      s = log('AC8: a second 15.10 treatment with another note', await api.treatment(A, '2026-10-15', { notes: 'QA #4115 AC8 second entry' }));
      expect(s.codes[0]?.split('|')[0], 'AC8: the existing duplicate refusal').toBe('ACTIVITY_DUPLICATE_CONFLICT');
      expect(s.codes[0]?.split('|')[1]).toBe('controls.activity.limit');
    } finally { await api.cleanup(); }
  });

  // ─────────────────────────────── #4116 ───────────────────────────────
  test('#4116 AC1/2/4/5/6 — repeat L-ED within 6 months: every row of both tables, one ICD code per case', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(1_500_000);
    const api = new LedVisitApi(request);
    const D0 = '2026-10-13';
    type Case = { row: string; icd: number; other: { issued: string; icd?: number; entity?: number; doctor?: number; ins?: string; visit?: Record<string, unknown>; after?: 'cancel' | 'delete' }; thisIns?: string; thisWarns: boolean; otherWarns?: boolean };
    const cases: Case[] = [
      { row: 'issued 14 Apr (5 m 29 d before)', icd: 4, other: { issued: '2026-04-14' }, thisWarns: true },
      { row: 'issued 13 Apr (exactly 6 months)', icd: 6, other: { issued: '2026-04-13' }, thisWarns: false },
      { row: '2 Jul, a different doctor', icd: 8, other: { issued: '2026-07-02', doctor: 1 }, thisWarns: true },
      { row: '2 Jul, same code G12, other Diagnosegruppe', icd: 344, other: { issued: '2026-07-02', icd: 343 }, thisWarns: true },
      { row: '2 Jul, a different ICD code', icd: 28, other: { issued: '2026-07-02', icd: 96 }, thisWarns: false },
      { row: '2 Jul, a different Gesellschaft', icd: 99, other: { issued: '2026-07-02', entity: 15 }, thisWarns: false },
      { row: '2 Jul, its only L-ED planned', icd: 101, other: { issued: '2026-07-02', visit: { treatmentType: 'planned' } }, thisWarns: false },
      { row: '2 Jul, its only L-ED refused without signature', icd: 129, other: { issued: '2026-07-02', visit: { rejectedTreatment: true, rejectedTreatmentWithSignature: false } }, thisWarns: false },
      { row: '2 Jul and cancelled', icd: 150, other: { issued: '2026-07-02', after: 'cancel' }, thisWarns: true },
      { row: '2 Jul and deleted', icd: 169, other: { issued: '2026-07-02', after: 'delete' }, thisWarns: false },
      { row: 'issued 13 Oct (same day) — both warn', icd: 176, other: { issued: D0 }, thisWarns: true, otherWarns: true },
      { row: 'issued 20 Oct (after) — only the later warns', icd: 184, other: { issued: '2026-10-20' }, thisWarns: false, otherWarns: true },
      { row: 'AC4 GKV ← Privat Basis', icd: 190, other: { issued: '2026-07-02', ins: 'privat_basis' }, thisWarns: true },
      { row: 'AC4 Privat Basis ← GKV', icd: 300, thisIns: 'privat_basis', other: { issued: '2026-07-02' }, thisWarns: true },
      { row: 'AC4 full PKV ← GKV', icd: 301, thisIns: 'private', other: { issued: '2026-07-02' }, thisWarns: false },
      { row: 'AC4 BG/UV ← GKV', icd: 302, thisIns: 'accident', other: { issued: '2026-07-02' }, thisWarns: false },
      { row: 'AC4 GKV ← full PKV', icd: 303, other: { issued: '2026-07-02', ins: 'private' }, thisWarns: false },
      { row: 'AC4 GKV ← BG/UV', icd: 304, other: { issued: '2026-07-02', ins: 'accident' }, thisWarns: false },
    ];
    const results: string[] = []; const bad: string[] = [];
    try {
      for (const c of cases) {
        const other = await api.vo(`other ${c.row}`, { patient: P4116, issued: c.other.issued, icd: c.other.icd ?? c.icd, entity: c.other.entity, doctor: c.other.doctor, ins: c.other.ins });
        const self = await api.vo(`this ${c.row}`, { patient: P4116, issued: D0, icd: c.icd, ins: c.thisIns });
        const otherVisit = c.other.issued === '2026-10-20' ? '2026-10-21' : addDays(c.other.issued, 1);
        expect((await api.visit(other, otherVisit, c.other.visit ?? {})).status, `${c.row}: other visit`).toBe(200);
        expect((await api.visit(self, '2026-10-14')).status, `${c.row}: this visit`).toBe(200);
        if (c.other.after === 'cancel') expect((await api.send('PATCH', `/prescriptions/${other.id}`, { treatmentStatus: 'Abgebrochen' }, 'application/merge-patch+json')).status).toBe(200);
        if (c.other.after === 'delete') { await api.send('PATCH', `/prescriptions/${other.id}/delete`, { reason: 'other', note: 'QA #4116 deleted case', parentChoice: 'unchanged' }, 'application/merge-patch+json'); api.created.splice(api.created.indexOf(other.id), 1); }
        const v = await api.verdict(self.id, CHECK.REPEAT_LED);
        const warns = v?.passed === false;
        let line = `${c.row}: this ${self.prescriptionId} → ${warns ? 'WARN' : 'no'} ${v?.note ? `"${v.note}"` : ''}`;
        if (warns !== c.thisWarns) bad.push(line);
        if (warns) {
          const expected = `L-ED bereits auf VO ${other.prescriptionId} am ${otherVisit.split('-').reverse().join('.')}`;
          if (v?.note !== expected) bad.push(`${c.row}: note "${v?.note}" ≠ "${expected}"`);
        }
        if (c.otherWarns !== undefined) {
          const o = await api.verdict(other.id, CHECK.REPEAT_LED);
          line += ` | other ${other.prescriptionId} → ${o?.passed === false ? 'WARN' : 'no'} ${o?.note ?? ''}`;
          if ((o?.passed === false) !== c.otherWarns) bad.push(line);
        }
        results.push(line);
      }
    } finally {
      console.log(results.map((l) => `  ${l}`).join('\n'));
      await api.cleanup();
    }
    expect(bad, 'every row as the ticket says').toEqual([]);
  });

  // ─────────────────────────────── #4117 ───────────────────────────────
  test('#4117 AC1/2/3/5 — third diagnostic unit per calendar year: every row, one patient-year per case', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(1_500_000);
    const api = new LedVisitApi(request);
    const lines: [number, string][] = [[TR.LE30H, '10'], [TR.LED, '1'], [TR.HBL, '10'], [TR.LBD, '2']];
    const vo = (l: string, patient: number, issued: string, o: Record<string, any> = {}) => api.vo(l, { patient, issued, lines, ...o });
    const lbd = (v: Vo, d: string) => api.treatment(v, d, { treatments: [T(TR.LBD)], duration: 30 });
    const fmtD = (d: string) => d.split('-').reverse().join('.');
    const out: string[] = []; const bad: string[] = [];
    const check = async (label: string, v: Vo, warns: boolean, note?: string) => {
      const r = await api.verdict(v.id, CHECK.UNITS_PER_YEAR);
      const w = r?.passed === false;
      out.push(`${label}: ${v.prescriptionId} → ${w ? 'WARN' : 'no'}${r?.note ? ` "${r.note.replace(/\n/g, ' / ')}"` : ''}`);
      if (w !== warns) bad.push(`${label}: expected ${warns ? 'warning' : 'none'}`);
      if (note !== undefined && r?.note !== note) bad.push(`${label}: note "${r?.note}" ≠ "${note}"`);
    };
    const ok = async (p: Promise<any>, what: string) => { const r = await p; expect(r.status, `${what}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200); };
    try {
      // Rows 1 + 6 (patient 9136, 2026): A L-ED 2 Jul; B L-ED 13 Oct + L-BD 20 Oct; C L-ED 21 Oct.
      const A = await vo('r1 A', 9136, '2026-07-01'); const B = await vo('r1 B', 9136, '2026-10-12'); const C = await vo('r6 C', 9136, '2026-10-14');
      await ok(api.visit(A, '2026-07-02'), 'A'); await ok(api.visit(B, '2026-10-13'), 'B'); await ok(lbd(B, '2026-10-20'), 'B L-BD'); await ok(api.visit(C, '2026-10-21'), 'C');
      await check('row 1 VO A (first unit)', A, false);
      await check('row 1 VO B (third unit)', B, true, `Frühere Einheit: L-ED am 02.07.2026 auf VO ${A.prescriptionId}\nFrühere Einheit: L-ED am 13.10.2026 auf VO ${B.prescriptionId}`);
      await check('row 6 VO C (fourth unit)', C, true, `Frühere Einheit: L-ED am 02.07.2026 auf VO ${A.prescriptionId}\nFrühere Einheit: L-ED am 13.10.2026 auf VO ${B.prescriptionId}\nFrühere Einheit: L-BD am 20.10.2026 auf VO ${B.prescriptionId}`);
      // Row 4 (9136, 2025): two units + a planned third.
      const R4a = await vo('r4 a', 9136, '2025-03-01'); const R4b = await vo('r4 b', 9136, '2025-05-01');
      await ok(api.visit(R4a, '2025-03-02'), 'r4 a'); await ok(lbd(R4a, '2025-03-09'), 'r4 a L-BD'); await ok(api.visit(R4b, '2025-05-02', { treatmentType: 'planned' }), 'r4 b planned');
      await check('row 4 planned third', R4b, false);
      // Row 10 (9136, 2024): two units on a deleted VO, a third elsewhere.
      const R10a = await vo('r10 deleted', 9136, '2024-03-01'); const R10b = await vo('r10 third', 9136, '2024-05-01');
      await ok(api.visit(R10a, '2024-03-02'), 'r10 a'); await ok(lbd(R10a, '2024-03-09'), 'r10 a L-BD'); await ok(api.visit(R10b, '2024-05-02'), 'r10 b');
      await api.send('PATCH', `/prescriptions/${R10a.id}/delete`, { reason: 'other', note: 'QA #4117 deleted case', parentChoice: 'unchanged' }, 'application/merge-patch+json'); api.created.splice(api.created.indexOf(R10a.id), 1);
      await check('row 10 units on a deleted VO', R10b, false);
      // Row 5 (9140, 2026): third under another Gesellschaft, ICD code and doctor.
      const R5a = await vo('r5 a', 9140, '2026-07-01'); const R5c = await vo('r5 c', 9140, '2026-10-01', { entity: 15, icd: 4, doctor: 1 });
      await ok(api.visit(R5a, '2026-07-02'), 'r5 a'); await ok(lbd(R5a, '2026-07-09'), 'r5 a L-BD'); await ok(api.visit(R5c, '2026-10-02'), 'r5 c');
      await check('row 5 third elsewhere', R5c, true);
      // Row 7 (9140, 2025): two on GKV, third on Privat Basis.
      const R7a = await vo('r7 a', 9140, '2025-03-01'); const R7c = await vo('r7 PB', 9140, '2025-05-01', { ins: 'privat_basis' });
      await ok(api.visit(R7a, '2025-03-02'), 'r7 a'); await ok(lbd(R7a, '2025-03-09'), 'r7 a L-BD'); await ok(api.visit(R7c, '2025-05-02'), 'r7 c');
      await check('row 7 third on Privat Basis', R7c, true);
      // Row 8 (9140, 2024): two on GKV, third on full PKV → PKV never shows it.
      const R8a = await vo('r8 a', 9140, '2024-03-01'); const R8c = await vo('r8 PKV', 9140, '2024-05-01', { ins: 'private' });
      await ok(api.visit(R8a, '2024-03-02'), 'r8 a'); await ok(lbd(R8a, '2024-03-09'), 'r8 a L-BD'); await ok(api.visit(R8c, '2024-05-02'), 'r8 c');
      await check('row 8 third on full PKV', R8c, false);
      // Rows 2 + 3 (8502): two units in 2025, one in 2026.
      const R2a = await vo('r2 a', 8502, '2025-03-01'); const R3 = await vo('r3 2026', 8502, '2026-03-01');
      await ok(api.visit(R2a, '2025-03-02'), 'r2 a'); await ok(lbd(R2a, '2025-09-20'), 'r2 L-BD'); await ok(api.visit(R3, '2026-03-02'), 'r3');
      await check('row 2 two units', R2a, false); await check('row 3 new calendar year', R3, false);
      // Row 9 (8507, 2026): two on full PKV, a third on GKV.
      const R9a = await vo('r9 PKV', 8507, '2026-03-01', { ins: 'private' }); const R9c = await vo('r9 GKV', 8507, '2026-05-01');
      await ok(api.visit(R9a, '2026-03-02'), 'r9 a'); await ok(lbd(R9a, '2026-03-09'), 'r9 a L-BD'); await ok(api.visit(R9c, '2026-05-02'), 'r9 c');
      await check('row 9 two on PKV + GKV', R9c, false);
    } finally {
      console.log(out.map((l) => `  ${l}`).join('\n'));
      await api.cleanup();
    }
    expect(bad, 'every row as the ticket says').toEqual([]);
  });

  // ─────────────────────────────── #4118 ───────────────────────────────
  test('#4118 AC1-4 — "L-ED dokumentiert": every row, every insurance type, and Re-check clears it', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(700_000);
    const api = new LedVisitApi(request);
    const out: string[] = []; const bad: string[] = [];
    const check = async (label: string, id: number, n: string, warns: boolean) => {
      const r = await api.verdict(id, CHECK.LED_DOCUMENTED);
      const w = r?.passed === false;
      out.push(`${label}: ${n} → ${w ? 'WARN' : 'no'} ${JSON.stringify(r)}`);
      if (w !== warns) bad.push(`${label}: expected ${warns ? 'warning' : 'none'}`);
      if (w && r?.note) bad.push(`${label}: AC4 says no note, got "${r.note}"`);
    };
    try {
      let d = 1;
      for (const ins of ['public', 'privat_basis', 'private', 'accident']) {
        const v = await api.vo(`none ${ins}`, { patient: P4118, issued: '2026-10-01', ins });
        expect((await api.treatment(v, `2026-10-0${++d}`)).status).toBe(200);
        await check(`AC2 row 1 / AC3 ${ins}: lists L-ED, none documented`, v.id, v.prescriptionId, true);
      }
      const planned = await api.vo('planned', { patient: P4118, issued: '2026-10-01' });
      expect((await api.visit(planned, '2026-10-12', { treatmentType: 'planned' })).status).toBe(200);
      await check('AC2 row 2: only a planned L-ED visit', planned.id, planned.prescriptionId, true);
      const refused = await api.vo('refused', { patient: P4118, issued: '2026-10-01' });
      expect((await api.visit(refused, '2026-10-13', { rejectedTreatment: true, rejectedTreatmentWithSignature: false })).status).toBe(200);
      await check('AC2 row 3: only an L-ED visit refused without signature', refused.id, refused.prescriptionId, true);
      const delivered = await api.vo('delivered', { patient: P4118, issued: '2026-10-01' });
      await check('AC4 before: lists L-ED, nothing yet', delivered.id, delivered.prescriptionId, true);
      expect((await api.visit(delivered, '2026-10-14')).status).toBe(200);
      await check('AC2 row 4 + AC4: delivered L-ED visit, after Re-check', delivered.id, delivered.prescriptionId, false);
      const notListed = await api.vo('not listed', { patient: P4118, issued: '2026-10-01', lines: [[TR.LE30H, '10'], [TR.HBL, '10']] });
      expect((await api.treatment(notListed, '2026-10-15')).status).toBe(200);
      await check('AC2 row 6: does not list L-ED', notListed.id, notListed.prescriptionId, false);
      // The ticket's own fixtures (re-running the check = what opening their validation page does).
      await check('AC2 row 5: 6430-5, L-ED auto-added on a session', 32473, '6430-5', false);
      await check('fixture 6430-9: Completed, lists L-ED, none', 36575, '6430-9', true);
      await check('fixture 6430-8: Active, lists L-ED, no session', 36574, '6430-8', true);
    } finally {
      console.log(out.map((l) => `  ${l}`).join('\n'));
      await api.cleanup();
    }
    expect(bad, 'every row as the ticket says').toEqual([]);
  });
});
