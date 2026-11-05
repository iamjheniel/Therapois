import { test, expect } from '../../fixtures/session';
import { VoOwnBsnrPage, Vo, DELETED_29_OCT, sameBsnr } from '../../../Pages/superadmin/sa.vo-own-bsnr.page';

/**
 * RC 3.17 #4381 — unbilled GKV and BG VOs keep their own practice's BSNR when their doctor moves.
 *
 * The command (`app:prescription:backfill-own-bsnr`) is console-only; staging ran it for real on
 * 30 Oct (5,034 written) and again on 1 Nov (0 written; listed: no practice 125, practice has no
 * BSNR 669; billed 19,055). Its outcome is checked here as a STATE over every unbilled GKV/BG VO.
 *
 * The census is read-only. The AC7/AC8 test writes, on the PM's FT records only (VO 96536600-1,
 * doctor "FT4381P6 Arzt", practices FT4381P6 A/B/C), and puts them back in a `finally`.
 */
const LAST_RUN = '2026-11-01T03:00:00Z';
const UNBILLED_GKV_BG = '/prescriptions?insuranceType[]=public&insuranceType[]=accident&exclude[treatmentStatus][]=Abgerechnet&exclude[treatmentStatus][]=Archiviert';
const FT = { vo: 39117, voNumber: '96536600-1', doctor: 2084, praxisA: 1737, praxisB: 1738, praxisC: 1739, bsnrA: '481516231', bsnrB: '481516232' };

test.describe('#4381 VO own BSNR', () => {
  test.describe.configure({ mode: 'serial' });
  let api: VoOwnBsnrPage;

  test.beforeAll(async ({ playwright }) => {
    api = new VoOwnBsnrPage(await playwright.request.newContext());
    await api.login();
  });

  test('AC1–AC4: after the run, no unbilled GKV/BG VO whose practice holds a main BSNR is left without one', { tag: ['@SuperAdmin', '@VoOwnBsnr4381', '@ReadOnly', '@Slow'] }, async () => {
    test.setTimeout(1_800_000);
    const numbers = await api.practiceNumbers();
    const subs = await api.submissionsByVo();
    const vos = await api.walk<Vo>(UNBILLED_GKV_BG, 100, 4);
    const total = (await api.json(`${UNBILLED_GKV_BG}&itemsPerPage=1`)).totalItems;
    expect(vos.length, 'walk is complete').toBe(total);
    expect(vos.filter((v) => !['public', 'accident'].includes(v.insuranceType!)).length, 'insuranceType filter narrows').toBe(0);
    expect(vos.filter((v) => ['Abgerechnet', 'Archiviert'].includes(v.treatmentStatus))).toEqual([]);

    const groups: Record<string, Vo[]> = {
      ownEqualsPractice: [], ownDiffers: [], billedSentSubmission: [],
      deleted29Oct: [], noPractice: [], practiceNoBsnr: [], wouldGet: [],
    };
    for (const v of vos) {
      const main = v.practice ? numbers.get(v.practice.id)?.main : undefined;
      if (v.bsnr?.trim()) { (sameBsnr(v.bsnr, main) ? groups.ownEqualsPractice : groups.ownDiffers).push(v); continue; }
      if ((subs.get(v.id) ?? []).includes('complete_and_sent')) { groups.billedSentSubmission.push(v); continue; }
      if (!v.practice) {
        const docNumbers = v.doctor?.practice ? numbers.get(v.doctor.practice.id)?.all ?? [] : [];
        (docNumbers.some((n) => DELETED_29_OCT.some((d) => sameBsnr(n, d))) ? groups.deleted29Oct : groups.noPractice).push(v);
        continue;
      }
      (main ? groups.wouldGet : groups.practiceNoBsnr).push(v);
    }
    // A VO that would get a BSNR today must have come in after the last real run (a rerun gives it one, AC4).
    const leftBehind: string[] = [];
    for (const v of groups.wouldGet) {
      const created = await api.createdAt(v.id);
      if (!created || created < LAST_RUN) leftBehind.push(`${v.prescriptionId} (created ${created ?? '?'}, practice ${v.practice!.name})`);
    }
    const n = Object.fromEntries(Object.entries(groups).map(([k, a]) => [k, a.length]));
    console.log(`unbilled GKV/BG VOs: ${vos.length}`, JSON.stringify(n));
    console.log(`would get a BSNR now: ${groups.wouldGet.map((v) => v.prescriptionId).join(', ') || 'none'}`);
    console.log(`own BSNR differs from the practice's main: ${groups.ownDiffers.length} (AC3: left as they were)`);
    expect(leftBehind, 'unbilled GKV/BG VOs the run should have given a BSNR').toEqual([]);
    expect(n.ownEqualsPractice, 'the run wrote ~5,000').toBeGreaterThan(4000);
  });

  test('AC7 read-only: no VO with its own BSNR shows "BSNR der Arztpraxis fehlt" in an unsent submission', { tag: ['@SuperAdmin', '@VoOwnBsnr4381', '@ReadOnly'] }, async () => {
    test.setTimeout(600_000);
    const problems = (await api.json('/billing_batches/export-problems')).member as any[];
    const flagged = problems.flatMap((b) => b.prescriptions.filter((p: any) => p.errors.some((e: any) => e.code === 'MISSING_BSNR')).map((p: any) => ({ ...p, batch: b.batchLabel })));
    const ids = flagged.map((p) => p.prescriptionId);
    const vos: Vo[] = [];
    for (let i = 0; i < ids.length; i += 50) vos.push(...(await api.json(`/prescriptions?${ids.slice(i, i + 50).map((x) => `id[]=${x}`).join('&')}&itemsPerPage=50`)).member);
    console.log(`MISSING_BSNR problems: ${flagged.length} — ${flagged.map((p) => `${p.vo} (${p.batch})`).join(', ') || 'none'}`);
    expect(vos.filter((v) => v.bsnr?.trim()).map((v) => `${v.prescriptionId} own ${v.bsnr}`), 'VOs with own BSNR still flagged').toEqual([]);
  });

  test('AC7 + AC8: a doctor move leaves the VO\'s BSNR; a practice change on the VO re-stamps it', { tag: ['@SuperAdmin', '@VoOwnBsnr4381', '@Mutating'] }, async () => {
    test.setTimeout(300_000);
    const read = async () => (await api.json(`/prescriptions?id[]=${FT.vo}`)).member[0] as Vo;
    const before = await read();
    const doctorBefore = (await api.json(`/doctors/${FT.doctor}`)).practice?.['@id'];
    expect(before.prescriptionId).toBe(FT.voNumber);
    console.log(`start: practice ${before.practice?.name}, own BSNR ${before.bsnr ?? '-'}, doctor's practice ${doctorBefore}`);
    try {
      // AC8: picking practice A on the VO stamps A's main BSNR.
      expect((await api.patch(`/prescriptions/${FT.vo}`, { practice: `/practices/${FT.praxisA}` })).status).toBe(200);
      let v = await read();
      expect(v.practice?.id).toBe(FT.praxisA);
      expect(v.bsnr).toBe(FT.bsnrA);

      // AC7: moving the doctor to B, then to C (no BSNR), leaves the VO's BSNR and practice alone.
      for (const p of [FT.praxisB, FT.praxisC]) {
        expect((await api.patch(`/doctors/${FT.doctor}`, { practice: `/practices/${p}` })).status, `doctor → ${p}`).toBe(200);
        v = await read();
        expect(v.doctor?.practice?.id, 'doctor moved').toBe(p);
        expect(v.bsnr, `VO BSNR after doctor → ${p}`).toBe(FT.bsnrA);
        expect(v.practice?.id).toBe(FT.praxisA);
      }

      // AC8 again: practice B on the VO → B's number.
      expect((await api.patch(`/prescriptions/${FT.vo}`, { practice: `/practices/${FT.praxisB}` })).status).toBe(200);
      v = await read();
      expect(v.bsnr).toBe(FT.bsnrB);
    } finally {
      await api.patch(`/doctors/${FT.doctor}`, { practice: doctorBefore ?? null });
      await api.patch(`/prescriptions/${FT.vo}`, { practice: before.practice ? `/practices/${before.practice.id}` : null, bsnr: before.bsnr ?? null });
      const after = await read();
      console.log(`restored: practice ${after.practice?.name}, own BSNR ${after.bsnr ?? '-'}, doctor's practice ${after.doctor?.practice?.id}`);
      expect(after.practice?.id).toBe(before.practice?.id);
      expect(after.bsnr ?? null).toBe(before.bsnr ?? null);
    }
  });
});
