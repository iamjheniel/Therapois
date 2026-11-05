import { test, expect } from '../../fixtures/session';
import { BlankoHeilmittelApi, expectedRows, expectedMinutes, ERGO_TIME, T } from '../../../Pages/superadmin/sa.blanko-heilmittel.page';

/**
 * RC 3.17 epic #4141 — the API half: #4144 (one documentation unit per Ergo Blanko appointment),
 * #4145 (Heilmittel 2 with its own minutes), #4146's supplementary row and #4147's save rule.
 * PRs #4210, #4213, #4172, #4176, all on `release/3.17.0`; staging reports 3.17.0.
 *
 * READ-ONLY CENSUS FIRST: every time-based row of every Ergo Blanko session on staging is priced by the
 * ported #4144 rule and every session's minutes by #4145's (`expectedRows` / `expectedMinutes`) —
 * 16,572 rows / 16,570 sessions, 0 mismatches on 2026-10-22. Only two sessions on staging have two time
 * rows (4052-2's legacy 0-minute one and the PM's 105100-1 session 284486), so the census proves the
 * single-row figures did not move; the two-row table needs data of its own.
 *
 * WRITES: a throw-away Ergo Blanko VO for the PM's patient 9597 (shaped from 105100-1) gets one session per
 * row of #4144 AC2 through `POST /activities/bulk`, and is SOFT-DELETED in a `finally` (restorable 30 days).
 * A second throw-away VO covers #4147's save rule. Nothing existing is written.
 *
 * Heilmittel 2 is saved by the API whatever `ERGO_SECOND_HEILMITTEL_ENABLED` says — the switch only
 * decides whether the form OFFERS it (`ergoSecondHeilmittel` on VO reads), so these tests run while the
 * switch is off. The first test records its state.
 */
test.describe('#4144 / #4145 / #4147 — Ergo Blanko billing, Heilmittel 2 and the save rule (API)', () => {
  test('Deployment — VO reads carry ergoSecondHeilmittel and the doc row codes carry bv/archived (the #4142 list source)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const api = new BlankoHeilmittelApi(request);
    const v = await api.vo('105100-1');
    expect(Object.keys(v), 'the #4145 read flag is served').toContain('ergoSecondHeilmittel');
    console.log(`  ERGO_SECOND_HEILMITTEL_ENABLED on staging: ergoSecondHeilmittel = ${v.ergoSecondHeilmittel} on Ergo Blanko 105100-1`
      + (v.ergoSecondHeilmittel ? '' : ' → the form offers NO Heilmittel 2 yet (release step 2 of #4145 not done on staging)'));
    for (const c of v.treatmentCodes) {
      expect(c, `${c.code} carries bv`).toHaveProperty('bv');
      expect(c, `${c.code} carries archived`).toHaveProperty('archived');
    }
    // A Physiotherapie Blanko VO never advertises Heilmittel 2.
    expect((await api.vo('99827-1')).ergoSecondHeilmittel).toBe(false);
  });

  test('#4144 AC1/AC5 + #4145 AC6 — every Ergo Blanko session on staging is priced and timed by the ported rule', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(1_200_000);
    const api = new BlankoHeilmittelApi(request);
    const { vos, sessions, unread } = await api.ergoBlankoCensus();
    if (unread.length) console.log(`  codes whose row list did not answer (5xx): ${unread.join(', ')} — their sessions are still read when the VO carries another code`);
    let rows = 0; let timed = 0; let multi = 0; const priceBad: string[] = []; const minBad: string[] = [];
    for (const s of sessions) {
      if (!s.vo?.blankoVO || s.vo.therapyType !== 'ergotherapy') continue;
      const exp = expectedRows(s);
      if (!exp.rows.length) continue;
      if (exp.rows.length > 1) multi++;
      for (const e of exp.rows) {
        rows++;
        const got = s.rows.find((r) => r.id === e.id)!.calc;
        if (Math.abs(got - e.amount) > 0.011) priceBad.push(`${s.vo.prescriptionId} #${s.id} ${e.code}: ${got} ≠ ${e.amount} (${e.units} u)`);
      }
      timed++;
      const m = expectedMinutes(s, !!s.vo.doubleTreatmentV2);
      if (s.calcMinutes !== m) minBad.push(`${s.vo.prescriptionId} #${s.id}: ${s.calcMinutes} ≠ ${m}`);
    }
    console.log(`  ${vos.size} VOs, ${timed} Ergo Blanko sessions (${multi} with two time rows), ${rows} time rows`);
    expect(rows, 'anti-vacuity: the census found Ergo Blanko rows').toBeGreaterThan(1000);
    expect(priceBad, 'every time row priced by #4144 (minutes/15, +1 once on the first row when the appointment reaches 30)').toEqual([]);
    expect(minBad, 'every session timed by #4145 AC6').toEqual([]);
  });

  test('#4144 AC2/AC3 + #4145 AC1/3/4/5/6/7 — one session per table row on a throw-away Ergo Blanko VO (writes, soft-deleted)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const api = new BlankoHeilmittelApi(request);
    // MFB-BV, NOB-BV, PFB-BV, the two-person MFB-2-H-BV, plus the fee/flat lines AB-E-BV + HBH-E-BV.
    const vo = await api.createVo('#4144 table', [99, 100, 101, 51, 67, 66]);
    try {
      console.log(`  throw-away VO ${vo.prescriptionId} (${vo.id})`);
      // [label, fields, expected units per time row (H1 first), expected minutes]
      const table: [string, Record<string, unknown>, number[], number][] = [
        ['row 1 MFB-BV 30', { treatment: T(99), duration: 30 }, [3], 30],
        ['row 2 MFB-BV 15', { treatment: T(99), duration: 15 }, [1], 15],
        ['row 3 MFB-BV 15 + NOB-BV 15', { treatment: T(99), duration: 15, secondHeilmittel: T(100), secondHeilmittelDuration: 15 }, [2, 1], 30],
        ['row 4 NOB-BV 30 + PFB-BV 30', { treatment: T(100), duration: 30, secondHeilmittel: T(101), secondHeilmittelDuration: 30 }, [3, 2], 60],
        ['row 5 MFB-BV 30 + MFB-BV 15 (merged)', { treatment: T(99), duration: 30, secondHeilmittel: T(99), secondHeilmittelDuration: 15 }, [4], 45],
        ['row 6 NOB-BV 90 + PFB-BV 90 (the 180 limit, allowed)', { treatment: T(100), duration: 90, secondHeilmittel: T(101), secondHeilmittelDuration: 90 }, [7, 6], 180],
        ['group code as H2: MFB-BV 45 + MFB-2-H-BV 30', { treatment: T(99), duration: 45, secondHeilmittel: T(51), secondHeilmittelDuration: 30 }, [4, 2], 75],
      ];
      let day = 15;
      for (const [label, fields] of table) {
        const r = await api.document(vo, day--, fields, label);
        expect(r.status, `${label}: saved — ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
      }
      // Refusals: nothing is saved.
      const refused: [string, Record<string, unknown>, string][] = [
        ['90 + 105 (over 180)', { treatment: T(100), duration: 90, secondHeilmittel: T(101), secondHeilmittelDuration: 105 }, 'ACTIVITY_HEILMITTEL_TOTAL_OVER_180'],
        ['merged 120 + 75 (over 180)', { treatment: T(99), duration: 120, secondHeilmittel: T(99), secondHeilmittelDuration: 75 }, 'ACTIVITY_HEILMITTEL_TOTAL_OVER_180'],
        ['H2 not on the VO (NOB-2-H-BV)', { treatment: T(99), duration: 30, secondHeilmittel: T(56), secondHeilmittelDuration: 15 }, 'ACTIVITY_SECOND_HEILMITTEL_UNAVAILABLE'],
        ['H2 retired (PFB-H-BV)', { treatment: T(99), duration: 30, secondHeilmittel: T(61), secondHeilmittelDuration: 15 }, 'ACTIVITY_SECOND_HEILMITTEL_UNAVAILABLE'],
        ['H2 with no minutes', { treatment: T(99), duration: 30, secondHeilmittel: T(100) }, 'ACTIVITY_SECOND_HEILMITTEL_UNAVAILABLE'],
      ];
      for (const [label, fields, code] of refused) {
        const r = await api.document(vo, day--, fields, label);
        expect(r.status, `${label}: refused`).toBe(422);
        expect(r.body?.violations?.[0]?.code, label).toBe(code);
      }

      const sessions = await api.sessions([vo.id]);
      expect(sessions.length, 'only the accepted sessions exist').toBe(table.length);
      for (const [label, , units, minutes] of table) {
        const s = sessions.find((x) => x.notes.endsWith(label))!;
        const time = s.rows.filter((r) => [99, 100, 101, 51].includes(r.tid));
        const got = time.map((r) => +(r.calc / r.tariff / r.quantity).toFixed(2));
        console.log(`  ${label}: ${time.map((r, i) => `${r.code}${r.override != null ? '/' + r.override : ''} ${got[i]} u = ${r.calc.toFixed(2)}`).join(' + ')} | ${s.calcMinutes} min`);
        expect(got, `${label}: units per row (H1 first; the documentation unit once, on H1)`).toEqual(units);
        expect(s.calcMinutes, `${label}: the appointment's minutes (H1 + H2)`).toBe(minutes);
        // H1 keeps the Dauer, H2 its own minutes.
        expect(time[0].override, `${label}: Heilmittel 1 has no minutes of its own`).toBeNull();
        if (time[1]) expect(time[1].override).toBe(Number((table.find((t) => t[0] === label)![1] as any).secondHeilmittelDuration));
      }
      // AC3: the merge saved ONE MFB-BV row of 45 minutes.
      const merged = sessions.find((x) => x.notes.endsWith('(merged)'))!;
      expect(merged.rows.filter((r) => r.tid === 99).length, 'merged: one MFB-BV row').toBe(1);
      expect(merged.duration).toBe(45);
      // A group code as Heilmittel 2 is priced at ITS OWN price.
      const g = sessions.find((x) => x.notes.includes('MFB-2-H-BV'))!.rows.find((r) => r.tid === 51)!;
      expect(g.tariff, 'MFB-2-H-BV has its own price').not.toBe(sessions[0].rows[0].tariff);

      // AC5: one session each, so the VO counts them once; revenue = the sum of the rows.
      const read = await api.voById(vo.id);
      expect(read.activityCount, '#4145 AC5: a second Heilmittel adds no session').toBe(table.length);
      const sum = sessions.flatMap((s) => s.rows).reduce((n, r) => n + r.calc, 0);
      expect(Math.abs(read.totalRevenue - sum), `#4144 AC4: totalRevenue ${read.totalRevenue} = Σ rows ${sum.toFixed(2)}`).toBeLessThan(0.02);

      // #4145 AC7 — editing a two-row session changes Heilmittel 1 IN PLACE and leaves Heilmittel 2.
      const s4 = sessions.find((x) => x.notes.endsWith('NOB-BV 30 + PFB-BV 30'))!;
      const [h1, h2] = s4.rows.filter((r) => [100, 101].includes(r.tid));
      let e = await api.send('patch', `/activities/${s4.id}`, { notes: 'QA #4141 AC7 edit', duration: 45, treatments: [T(99)] }, 'application/merge-patch+json');
      expect(e.status, 'edit Heilmittel 1 NOB-BV → MFB-BV, 45 min').toBe(200);
      let after = (await api.sessions([vo.id])).find((x) => x.id === s4.id)!;
      expect(after.rows.filter((r) => ERGO_TIME.has(r.tid)).map((r) => [r.id, r.code, r.override]), 'same row ids; H1 now MFB-BV, H2 PFB-BV/30 untouched')
        .toEqual([[h1.id, 'MFB-BV', null], [h2.id, 'PFB-BV', 30]]);
      expect(after.calcMinutes).toBe(75);
      expect(+(after.rows[0].calc / after.rows[0].tariff).toFixed(2), 'H1 45 min + the unit = 4').toBe(4);
      e = await api.send('patch', `/activities/${s4.id}`, { treatments: [T(101)] }, 'application/merge-patch+json');
      expect(e.status, 'Heilmittel 1 → Heilmittel 2\'s code is refused').toBe(422);
      expect(JSON.stringify(e.body)).toContain('heilmittel_is_second_heilmittel');
      e = await api.send('patch', `/activity_treatments/${h2.id}`, { durationOverride: 15 }, 'application/merge-patch+json');
      expect(e.status, 'edit Heilmittel 2\'s minutes').toBe(200);
      after = (await api.sessions([vo.id])).find((x) => x.id === s4.id)!;
      expect(after.calcMinutes, 'AC6 after an edit: 45 + 15').toBe(60);
      expect(after.rows.filter((r) => ERGO_TIME.has(r.tid)).map((r) => +(r.calc / r.tariff).toFixed(2)), 'the unit stays on H1').toEqual([4, 1]);
    } finally {
      await api.softDelete(vo.id, 'QA #4141 throw-away fixture (#4144/#4145)');
    }
  });

  test('#4146 AC3/AC5 — the supplementary Heilmittel on a PT Blanko session: same session, priced, Zählt nicht on a 2nd fee of the day, kept by an edit', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const api = new BlankoHeilmittelApi(request);
    // KG-BV + the fee lines a PT Blanko VO carries.
    const vo = await api.createVo('#4146 supplementary', [95, 94, 73, 69], { therapyType: 'physiotherapy' });
    try {
      const cases: [string, Record<string, unknown>, number, string][] = [
        ['KG-BV + WPN-BV', { treatment: T(95), duration: 20, supplementaryTreatment: T(89) }, 15, 'WPN-BV'],
        ['KG-BV + HR-BV', { treatment: T(95), duration: 20, supplementaryTreatment: T(93) }, 14, 'HR-BV'],
        ['KG-BV + KÄL-BV', { treatment: T(95), duration: 20, supplementaryTreatment: T(97) }, 13, 'KÄL-BV'],
        ['KG-BV + HL-BV', { treatment: T(95), duration: 20, supplementaryTreatment: T(88) }, 12, 'HL-BV'],
      ];
      for (const [label, f, d] of cases) {
        const r = await api.document(vo, d, f, label);
        expect(r.status, `${label}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
      }
      // Not one of the four (KG-BV itself as supplementary) is refused.
      const bad = await api.document(vo, 11, { treatment: T(95), duration: 20, supplementaryTreatment: T(94) }, 'MT-BV as supplementary');
      console.log(`  MT-BV as supplementary → ${bad.status} ${JSON.stringify(bad.body).slice(0, 160)}`);
      expect(bad.status, 'a code outside the four is not saved as supplementary').toBe(422);

      const sessions = await api.sessions([vo.id]);
      expect(sessions.length, 'one session per entry').toBe(cases.length);
      for (const [label, , , code] of cases) {
        const s = sessions.find((x) => x.notes.endsWith(label))!;
        const sup = s.rows.find((r) => r.code === code);
        console.log(`  ${label}: ${s.rows.map((r) => `${r.code}=${r.calc.toFixed(2)}`).join(' + ')}`);
        expect(sup, `${label}: the supplementary row is on the same session`).toBeTruthy();
        expect(sup!.calc, `${label}: priced (${sup!.tariff} × ${sup!.quantity})`).toBeCloseTo(sup!.tariff * sup!.quantity, 2);
        expect(sup!.calc).toBeGreaterThan(0);
      }
      const read = await api.voById(vo.id);
      expect(read.activityCount, '#4146 AC3: adds no session').toBe(cases.length);

      // AC3 table, second line: a per-visit supplementary (WPN-BV) twice on one day — the second "Zählt nicht";
      // HR-BV (kind treatment) twice on one day — both priced. Second entry of the day uses MT-BV as H1.
      const same = [
        ['2nd of day: MT-BV + WPN-BV', { treatment: T(94), duration: 20, supplementaryTreatment: T(89) }, 15, 'WPN-BV'],
        ['2nd of day: MT-BV + HR-BV', { treatment: T(94), duration: 20, supplementaryTreatment: T(93) }, 14, 'HR-BV'],
      ] as const;
      for (const [label, f, d] of same) {
        const r = await api.document(vo, d, f as any, label);
        expect(r.status, `${label}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
      }
      const all = await api.sessions([vo.id]);
      const uncounted = new Set<number>(((await api.voById(vo.id)).uncountedActivityTreatmentIds ?? []).map(Number));
      const rowOf = (label: string, code: string) => all.find((x) => x.notes.endsWith(label))!.rows.find((r) => r.code === code)!;
      const wpn1 = rowOf('KG-BV + WPN-BV', 'WPN-BV'); const wpn2 = rowOf('2nd of day: MT-BV + WPN-BV', 'WPN-BV');
      const hr1 = rowOf('KG-BV + HR-BV', 'HR-BV'); const hr2 = rowOf('2nd of day: MT-BV + HR-BV', 'HR-BV');
      console.log(`  same day: WPN-BV #${wpn1.id} counted=${!uncounted.has(wpn1.id)}, 2nd #${wpn2.id} counted=${!uncounted.has(wpn2.id)}; HR-BV #${hr1.id} counted=${!uncounted.has(hr1.id)}, 2nd #${hr2.id} counted=${!uncounted.has(hr2.id)}; uncounted ids ${[...uncounted].join(',')}`);
      expect(uncounted.has(wpn1.id), 'AC3: the first WPN-BV of the day counts').toBe(false);
      expect(uncounted.has(wpn2.id), 'AC3: a second WPN-BV on the same day is "Zählt nicht"').toBe(true);
      expect(uncounted.has(hr1.id) || uncounted.has(hr2.id), 'AC3: HR-BV is price × quantity — both count').toBe(false);

      // AC5: editing a session (the edit form sends one Heilmittel) keeps its supplementary row — HR-BV is
      // kind `treatment`, the one the old edit path would delete.
      const hrSession = all.find((x) => x.notes.endsWith('KG-BV + HR-BV'))!;
      const e = await api.send('patch', `/activities/${hrSession.id}`, { notes: 'QA #4146 AC5 edit', treatments: [T(95)] }, 'application/merge-patch+json');
      expect(e.status, 'edit').toBe(200);
      const edited = (await api.sessions([vo.id])).find((x) => x.id === hrSession.id)!;
      console.log(`  AC5 after edit: ${edited.rows.map((r) => `#${r.id} ${r.code}`).join(' + ')}`);
      expect(edited.rows.some((r) => r.id === hr1.id && r.code === 'HR-BV'), 'AC5: the HR-BV supplementary row survives the edit').toBe(true);
    } finally {
      await api.softDelete(vo.id, 'QA #4141 throw-away fixture (#4146)');
    }
  });

  test('#4147 AC4 — no route saves a Blanko VO with Doppelbehandlung on; a non-Blanko VO keeps it (writes, soft-deleted)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const api = new BlankoHeilmittelApi(request);
    const created: number[] = [];
    try {
      const blanko = await api.createVo('#4147 create', [99], { doubleTreatment: true }); created.push(blanko.id);
      expect(blanko.doubleTreatment, 'create a Blanko VO with the switch on → saved off').toBe(false);
      let r = await api.send('patch', `/prescriptions/${blanko.id}`, { doubleTreatment: true }, 'application/merge-patch+json');
      expect(r.status).toBe(200);
      expect((await api.voById(blanko.id)).doubleTreatment, 'edit: switch on → saved off').toBe(false);
      // A non-Blanko Ergo VO (MFB-E) keeps the switch; then made Blanko by a Blanko Heilmittel → off.
      const regular = await api.createVo('#4147 regular', [], { blankoVO: false, doubleTreatment: true, prescribedTreatments: [{ treatment: T(81), numberOfTreatments: '6', frequencyPerWeek: '1-2' }] });
      created.push(regular.id);
      const reg = await api.voById(regular.id);
      console.log(`  non-Blanko control ${reg.prescriptionId}: ${reg.prescribedTreatments.map((p: any) => p.treatment.code).join(',')} doubleTreatment=${reg.doubleTreatment}`);
      expect(reg.doubleTreatment, 'the switch stays for VOs that are not Blanko').toBe(true);
      r = await api.send('patch', `/prescriptions/${regular.id}`, { prescribedTreatments: [{ treatment: T(99), numberOfTreatments: '0', frequencyPerWeek: '1-2' }], blankoVO: true }, 'application/merge-patch+json');
      expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
      const made = await api.voById(regular.id);
      expect(made.blankoVO).toBe(true);
      expect(made.doubleTreatment, 'made Blanko by an edit → switch saved off').toBe(false);
    } finally {
      for (const id of created) await api.softDelete(id, 'QA #4141 throw-away fixture (#4147)');
    }
  });

  test('#4147 AC5/AC6 — Praxis reads Blanko as off; the fixtures the one-off step will switch off', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const api = new BlankoHeilmittelApi(request);
    const blanko = ['99991-1', '99834-1', '99833-1', '99837-1'];
    const fixtures = await api.get(`/prescriptions?${[...blanko, '99646-1'].map((v) => `prescriptionId[]=${v}`).join('&')}`);
    for (const v of fixtures) console.log(`  ${v.prescriptionId} blanko=${v.blankoVO} ${v.therapyType} stored doubleTreatment=${v.doubleTreatment}`);
    const stillOn = fixtures.filter((v: any) => v.blankoVO && v.doubleTreatment === true).map((v: any) => v.prescriptionId);
    console.log(`  open Blanko VOs of the ticket's list still ON: ${stillOn.join(', ') || 'none'}`
      + (stillOn.length ? ' → the one-off `app:prescription:switch-off-blanko-double-treatment --apply` has not run on staging' : ' → the one-off has run'));
    // AC5: the Praxis roster reads Doppelbehandlung as off for every Blanko VO, whatever is stored.
    const ech = new Set<number>(fixtures.map((v: any) => v.elderlyCareHome?.id).filter(Boolean));
    const roster: any[] = [];
    for (const e of ech) roster.push(...await api.get(`/praxis_prescriptions?patient.elderlyCareHome=${e}&itemsPerPage=2000`));
    const seen = roster.filter((x) => [...blanko, '99646-1'].includes(x.prescriptionId));
    for (const x of seen) console.log(`  Praxis ${x.prescriptionId}: doubleTreatment=${x.doubleTreatment ?? '(omitted)'} V2=${x.doubleTreatmentV2}`);
    const blankoSeen = seen.filter((x) => blanko.includes(x.prescriptionId));
    expect(blankoSeen.length, 'anti-vacuity: Praxis lists Blanko fixtures').toBeGreaterThan(0);
    for (const x of blankoSeen) expect(x.doubleTreatment === true || x.doubleTreatmentV2 === true, `${x.prescriptionId}: Praxis reads off`).toBe(false);
    const control = seen.find((x) => x.prescriptionId === '99646-1');
    expect(control?.doubleTreatment, 'control: non-Blanko 99646-1 keeps its switch in Praxis').toBe(true);
  });
});
