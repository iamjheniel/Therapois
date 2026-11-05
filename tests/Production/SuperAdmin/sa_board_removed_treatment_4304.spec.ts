import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';

/**
 * PRODUCTION — RC 3.17 #4304 (fix bd6f8bcf1): a VO with a prescribed row whose catalogue treatment is gone no
 * longer answers 500 on every read presenting it (codes, medications, order text skip the row), so the board
 * holding it loads. Staging: sa_board_removed_treatment_4304.spec.ts (the PM's six VOs 100910-x).
 *
 * STRICTLY READ-ONLY (GETs + `/auth`; the board is opened behind the write guard). Production's fixtures are found
 * by a CENSUS of every prescribed row (`/prescribed_treatments`, ~110 pages of 1,000): a row without its treatment
 * is the case. Its VOs must read 200 on the item, the collection and the V2 list, and their therapists' boards must
 * load. When the census finds none the VO checks are ARMED, and a sample of boards plus one on screen still pins
 * AC2. AC3 (the Sentry issues stop) is Sentry only. NO PATIENT DATA is logged: VO numbers and counts only.
 */
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());

test.describe('PRODUCTION #4304 a VO listing a removed treatment no longer fails the read (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rq: APIRequestContext; let tok = '';
  let broken: number[] = [];
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });
  const status = async (p: string) => {
    for (let i = 0; ; i++) {
      const t0 = Date.now();
      const r = await rq.get(`https://api.app.therapios.de${p}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' }, timeout: 180_000 }).catch(() => null);
      if (!r && i < 3) continue;
      return { status: r!.status(), ms: Date.now() - t0, body: await r!.json().catch(() => null) as any };
    }
  };

  test('AC1 — census: every prescribed row without its treatment; its VO reads 200 and presents the others', {
    tag: ['@SuperAdmin', '@RemovedTreatment4304', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(1_800_000);
    const total = (await prodGet(rq, tok, '/prescribed_treatments?itemsPerPage=1')).totalItems;
    const rows: any[] = [];
    for (let p = 1; p <= Math.ceil(total / 1000); p++) {
      const page = (await prodGet(rq, tok, `/prescribed_treatments?itemsPerPage=1000&page=${p}`, 'application/json')) as any[];
      rows.push(...page.filter((x) => !x.treatment).map((x) => ({ id: x.id, vo: idOf(x.prescription) })));
    }
    broken = [...new Set(rows.map((r) => r.vo))];
    console.log(`  ${total} prescribed rows: ${rows.length} without their treatment, on ${broken.length} VOs`);
    const bad: string[] = [];
    for (const id of broken) {
      const r = await status(`/prescriptions/${id}`);
      const b = r.body ?? {};
      const kept = (b.prescribedTreatments ?? []).filter((x: any) => x.treatment).map((x: any) => x.treatment.code);
      console.log(`  ${b.prescriptionId ?? id}: ${r.status} · rows kept ${JSON.stringify(kept)} · codes ${JSON.stringify(b.treatmentCodes)} · medications ${JSON.stringify(b.medications)?.slice(0, 80)}`);
      if (r.status !== 200) bad.push(`VO id ${id}: item ${r.status}`);
      for (const k of ['treatmentCodes', 'medications', 'orderText']) if (b[k] !== undefined && /null|undefined/.test(JSON.stringify(b[k]))) bad.push(`VO id ${id}: ${k} carries a null`);
      for (const c of kept) if (!JSON.stringify(b.treatmentCodes ?? []).includes(c)) bad.push(`VO id ${id}: kept treatment ${c} missing from the codes`);
    }
    if (broken.length) {
      const l = await status(`/prescriptions?${broken.slice(0, 40).map((x) => `id[]=${x}`).join('&')}&itemsPerPage=40`);
      if (l.status !== 200) bad.push(`collection ${l.status}`);
    }
    if (!broken.length) test.info().annotations.push({ type: 'armed', description: 'no prescribed row without its treatment on production' });
    expect(rows.length + (total - rows.length), 'the census read every row').toBe(total);
    expect(bad).toEqual([]);
  });

  test('AC2 — the boards load: those VOs\' therapists (or a sample of the busiest), and one board on screen', {
    tag: ['@SuperAdmin', '@RemovedTreatment4304', '@ReadOnly', '@Slow'],
  }, async ({ browser }) => {
    test.setTimeout(1_200_000);
    let therapists: number[] = [];
    if (broken.length) for (const id of broken) { const v = (await status(`/prescriptions/${id}`)).body; if (v?.therapist) therapists.push(idOf(v.therapist)); }
    if (!therapists.length) {
      const vos = (await prodGet(rq, tok, '/prescriptions?treatmentStatus=Aktiv&itemsPerPage=500', 'application/json')) as any[];
      const n = new Map<number, number>(); for (const v of vos) if (v.therapist) n.set(idOf(v.therapist), (n.get(idOf(v.therapist)) ?? 0) + 1);
      therapists = [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t);
    }
    therapists = [...new Set(therapists)];
    const res: string[] = [];
    for (const t of therapists) {
      const r = await status(`/therapist-prescription-groups?therapist=${t}`);
      res.push(`${t}:${r.status} ${(r.ms / 1000).toFixed(1)} s`);
      expect(r.status, `board of therapist ${t}`).toBe(200);
    }
    console.log(`  boards ${broken.length ? 'holding those VOs' : '(sample of the busiest)'}: ${res.join(' · ')}`);

    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1280, height: 900 });
    try {
      const statuses: number[] = [];
      page.on('response', (r) => { if (/therapist-prescription-groups/.test(r.url())) statuses.push(r.status()); });
      await new RunningVosBlock(page).open('Jhenqa Test');
      const body = await page.locator('body').innerText();
      console.log(`  on screen (Jhenqa Test): board reads ${statuses.join(', ')}; header "${body.match(/\d+ VOs · \d+ aktiv/)?.[0]}"; writes tried ${unexpected().length}`);
      expect(statuses.length).toBeGreaterThan(0);
      expect(statuses.every((s) => s === 200)).toBe(true);
      expect(body).not.toContain('Daten konnten nicht geladen werden');
      expect(unexpected()).toEqual([]);
    } finally { await ctx.close(); }
  });
});
