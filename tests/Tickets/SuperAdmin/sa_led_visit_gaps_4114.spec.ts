import { test, expect } from '../../fixtures/session';
import { LedVisitApi, TR, CHECK, T } from '../../../Pages/superadmin/sa.led-visit.page';

/**
 * RC 3.17 epic #4114 — second pass over the ACs the first two files left partial (see
 * `sa_led_visit_epic_4114.spec.ts` for the setup, payloads and traps). Same rules: throw-away speech VOs
 * on QA patients with no speech VO, soft-deleted in `finally`. Nothing is validated or invoiced (those
 * create billing runs and invoice numbers that cannot be undone), so #4097 AC11's billing path stays manual.
 */
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const row = (s: any, code: string) => (s.activityTreatments ?? []).find((r: any) => r.treatment.code === code);

test.describe('#4114 L-ED epic — remaining ACs', () => {
  test('#4097 AC1 (cancelled VO), AC3 (delete the first treatment), AC8 (minutes in the session report)', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const api = new LedVisitApi(request);
    try {
      // AC1 last row: on a cancelled VO the admin path works for a visit as for a treatment.
      const X = await api.vo('cancelled', { patient: 9144, issued: '2026-10-01', status: 'Abgebrochen' });
      const xi = await api.item(X.id);
      const xv = await api.visit(X, '2026-10-05'); const xt = await api.treatment(X, '2026-10-06');
      console.log(`  cancelled ${X.prescriptionId}: ledVisitAvailable ${xi.ledVisitAvailable}; visit → ${xv.status}, treatment → ${xt.status} ${xt.body?.violations?.[0]?.code ?? ''}`);
      expect(xv.status, 'AC1: an admin visit on a cancelled VO is handled as a treatment is').toBe(xt.status);

      // AC3: visit, first treatment (carries AB-L), second treatment; deleting the first moves AB-L to the second, never to the visit.
      const A = await api.vo('AC3', { patient: 9144, issued: '2026-10-01', lines: [[TR.LE30H, '10'], [TR.LED, '1'], [TR.HBL, '10'], [TR.ABL, '1']] });
      expect((await api.visit(A, '2026-10-07')).status).toBe(200);
      expect((await api.treatment(A, '2026-10-08')).status).toBe(200);
      expect((await api.treatment(A, '2026-10-09')).status).toBe(200);
      let s = await api.sessions(A.id);
      console.log(`  before: ${s.map((x) => `${x.date.slice(5, 10)} ${x.visitKind} ${LedVisitApi.rows(x).join('+')}`).join(' | ')}`);
      const first = s.find((x) => x.date.startsWith('2026-10-08'))!;
      expect(row(first, 'AB-L'), 'AB-L sits on the first treatment').toBeTruthy();
      expect((await api.send('DELETE', `/activities/${first.id}`)).status).toBe(204);
      s = await api.sessions(A.id);
      console.log(`  after deleting the 08.10 treatment: ${s.map((x) => `${x.date.slice(5, 10)} ${x.visitKind} ${LedVisitApi.rows(x).join('+')}`).join(' | ')}`);
      expect(LedVisitApi.rows(s.find((x) => x.visitKind === 'l_ed')!), 'AC3: never onto the visit').toEqual(['HB-L', 'L-ED']);
      expect(row(s.find((x) => x.date.startsWith('2026-10-09'))!, 'AB-L'), 'AC3: AB-L moved to the next treatment').toBeTruthy();

      // AC8: the Berichte / Patient Management session report reads 60 minutes for the visit, 30 for a treatment.
      const rep = await api.get(`/prescriptions/session-report?patient=9144`);
      const mine = rep.filter((r: any) => r.prescriptionId === A.prescriptionId);
      console.log(`  session report ${A.prescriptionId}: ${mine.map((r: any) => `${r.sessionDate} ${r.heilmittelCodes} ${r.durationMinutes} min`).join(' | ')}`);
      expect(mine.find((r: any) => r.sessionDate === '07.10.2026')?.durationMinutes, 'AC8: the visit counts the L-ED 60 minutes').toBe(60);
      expect(mine.find((r: any) => r.sessionDate === '09.10.2026')?.durationMinutes).toBe(30);
    } finally { await api.cleanup(); }
  });

  test('#4097 AC6 — a VO whose first entry is an L-ED visit leaves the Flow Boards "approaching start deadline" tile', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const api = new LedVisitApi(request);
    const onTile = async (n: string) => ((await api.get('/kpis/orga/risks'))[0]?.rows ?? (await api.get('/kpis/orga/risks')).rows ?? []).filter((r: any) => r.voNumber === n).map((r: any) => r.tile);
    try {
      const V = await api.vo('tile', { patient: 9144, issued: daysAgo(23) });
      let tiles: string[] = [];
      await expect.poll(async () => (tiles = await onTile(V.prescriptionId)).includes('laeuftAb'), { timeout: 240_000, intervals: [15_000] }).toBe(true);
      console.log(`  ${V.prescriptionId} (issued ${daysAgo(23)}, no entry): tiles ${tiles.join(', ')}`);
      expect((await api.visit(V, daysAgo(2))).status).toBe(200);
      await expect.poll(async () => (tiles = await onTile(V.prescriptionId)).includes('laeuftAb'), { timeout: 360_000, intervals: [20_000] }).toBe(false);
      console.log(`  after an L-ED visit: tiles ${tiles.join(', ') || 'none'}`);
    } finally { await api.cleanup(); }
  });

  test('#4097 AC12 — on a full PKV VO "Heilmittel hinzufügen" keeps offering L-ED and a second L-ED is not blocked', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const api = new LedVisitApi(request);
    try {
      const P = await api.vo('PKV', { patient: 9144, issued: '2026-10-01', ins: 'private' });
      expect((await api.treatment(P, '2026-10-12')).status).toBe(200);
      expect((await api.treatment(P, '2026-10-13')).status).toBe(200);
      const [s1, s2] = await api.sessions(P.id);
      const add = (s: any) => api.send('POST', '/activity_treatments', { activity: `/activities/${s.id}`, treatment: T(TR.LED), prescription: `/prescriptions/${P.id}`, durationOverride: 60 });
      const a1 = await add(s1); const a2 = await add(s2); const a3 = await add(s1);
      console.log(`  PKV ${P.prescriptionId}: L-ED on session 1 → ${a1.status}; a second L-ED on session 2 → ${a2.status}; L-ED twice on session 1 → ${a3.status}`);
      expect(a1.status, 'AC12: L-ED can be added').toBe(201);
      expect(a2.status, 'AC12: nothing blocks a second L-ED (on another session)').toBe(201);
      expect(a3.status, 'one code once per session (database rule, unchanged)').toBe(422);
    } finally { await api.cleanup(); }
  });

  test('#4115 AC2 (other therapy type, refused WITH signature) and AC5 (planned sessions, fee codes)', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const api = new LedVisitApi(request);
    try {
      // AC2: patient 9597's Ergotherapie VO 105100-1 has sessions on 07.10 and 10.10 → a speech visit there is fine.
      const E = await api.vo('ergo day', { patient: 9597, issued: '2026-10-01' });
      const ev = await api.visit(E, '2026-10-07');
      console.log(`  visit on the day of an Ergotherapie session (105100-1, 07.10): ${ev.status}`);
      expect(ev.status, 'AC2: a treatment on another therapy type does not count').toBe(200);

      const A = await api.vo('A', { patient: 9134, issued: '2026-10-01', lines: [[TR.LE30H, '20'], [TR.LED, '1'], [TR.LBD, '2']] });
      const B = await api.vo('B', { patient: 9134, issued: '2026-10-01', lines: [[TR.LE30H, '20'], [TR.LED, '1']] });
      // AC2: refused WITH the patient's signature is delivered → it clashes.
      expect((await api.treatment(A, '2026-10-06', { rejectedTreatment: true, rejectedTreatmentWithSignature: true })).status).toBe(200);
      const rs = await api.visit(B, '2026-10-06');
      console.log(`  visit on the day of a treatment refused WITH signature: ${rs.status} ${rs.body?.violations?.[0]?.code ?? ''}`);
      expect([rs.status, rs.body?.violations?.[0]?.code]).toEqual([422, 'ACTIVITY_LED_TREATMENT_SAME_DAY']);

      // AC5 rows 3/4: L-ED on a planned session → refused; another code on a planned session → added.
      expect((await api.treatment(A, '2026-10-07', { treatmentType: 'planned' })).status).toBe(200);
      const planned = (await api.sessions(A.id)).find((x) => x.treatmentType === 'planned')!;
      const add = (s: any, t: number, vo = A) => api.send('POST', '/activity_treatments', { activity: `/activities/${s.id}`, treatment: T(t), prescription: `/prescriptions/${vo.id}`, durationOverride: t === TR.LED ? 60 : 30 });
      const p1 = await add(planned, TR.LED); const p2 = await add(planned, TR.LBD);
      console.log(`  planned session: add L-ED → ${p1.status} ${p1.body?.violations?.[0]?.message ?? ''}; add L-BD → ${p2.status}`);
      expect([p1.status, p1.body?.violations?.[0]?.message]).toEqual([422, 'controls.activity.led_same_day_led_visit']);
      expect(p2.status, 'AC5: any other code on a planned session is added').toBe(201);
      // AC5 row 5: a fee code (HB-L) on an L-ED visit (B lists no HB-L, so the visit has none) → added.
      expect((await api.visit(B, '2026-10-09')).status).toBe(200);
      const visit = (await api.sessions(B.id)).find((x) => x.visitKind === 'l_ed')!;
      const f = await add(visit, TR.HBL, B);
      console.log(`  HB-L onto the L-ED visit: ${f.status}`);
      expect(f.status, 'AC5: a fee code is added as before').toBe(201);
    } finally { await api.cleanup(); }
  });

  test('#4116 AC1 (expired / archived other VO) + AC5 and #4117 AC4 — Re-check clears the warning once the L-ED / unit is gone', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const api = new LedVisitApi(request);
    const warns = async (id: number, c: number) => (await api.verdict(id, c))?.passed === false;
    try {
      for (const [status, icd] of [['Abgelaufen', 4], ['Archiviert', 6]] as const) {
        const other = await api.vo(`other ${status}`, { patient: 9597, issued: '2026-07-02', icd });
        const self = await api.vo(`this ${status}`, { patient: 9597, issued: '2026-10-13', icd });
        expect((await api.visit(other, '2026-07-03')).status).toBe(200);
        expect((await api.visit(self, '2026-10-14')).status).toBe(200);
        expect((await api.send('PATCH', `/prescriptions/${other.id}`, { treatmentStatus: status }, 'application/merge-patch+json')).status).toBe(200);
        const w = await warns(self.id, CHECK.REPEAT_LED);
        console.log(`  #4116 other VO ${status}: this ${self.prescriptionId} warns = ${w}`);
        expect(w, `AC1: a ${status} other VO counts`).toBe(true);
        if (status === 'Abgelaufen') {
          const ov = (await api.sessions(other.id))[0];
          expect((await api.send('DELETE', `/activities/${ov.id}`)).status).toBe(204);
          const after = await warns(self.id, CHECK.REPEAT_LED);
          console.log(`  #4116 after deleting the earlier L-ED + Re-check: warns = ${after}`);
          expect(after, 'AC5: Re-check clears it').toBe(false);
        }
      }
      // #4117 AC4: three units in 2023, the third disappears after its L-BD session is deleted.
      const lines: [number, string][] = [[TR.LE30H, '10'], [TR.LED, '1'], [TR.HBL, '10'], [TR.LBD, '2']];
      const U1 = await api.vo('u1', { patient: 9136, issued: '2023-03-01', lines }); const U2 = await api.vo('u2', { patient: 9136, issued: '2023-05-01', lines });
      expect((await api.visit(U1, '2023-03-02')).status).toBe(200);
      expect((await api.visit(U2, '2023-05-02')).status).toBe(200);
      expect((await api.treatment(U2, '2023-05-09', { treatments: [T(TR.LBD)], duration: 30 })).status).toBe(200);
      expect(await warns(U2.id, CHECK.UNITS_PER_YEAR), '#4117: the third unit warns').toBe(true);
      const lbd = (await api.sessions(U2.id)).find((x) => x.visitKind === 'treatment')!;
      expect((await api.send('DELETE', `/activities/${lbd.id}`)).status).toBe(204);
      const after = await warns(U2.id, CHECK.UNITS_PER_YEAR);
      console.log(`  #4117 after deleting the L-BD session + Re-check: warns = ${after}`);
      expect(after, '#4117 AC4: Re-check clears it').toBe(false);
    } finally { await api.cleanup(); }
  });
});
