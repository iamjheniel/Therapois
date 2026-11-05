import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4057: the VO form's header ("N von M Behandlungen") shows as M the sum of the VO's
 * TREATMENT lines (fee, one-time fee and passive lines left out), "BV" on a Blanko VO; N (units documented) as
 * before.
 *
 * READ-ONLY: the forms are opened and read behind the 418 guard, never saved — so AC2 (the header after a save)
 * is not driven here. Fixtures picked live on 3 Nov 2026: two VOs with several treatment lines plus fee lines, a
 * one-line VO and a Blanko VO.
 */
const CASES = ['1324-12', '9387-1', '4916-10', '6007-3', '7729-4'];

test.describe('PRODUCTION #4057 the VO form header shows the VO\'s total units (read-only)', () => {
  let rq: APIRequestContext; let tok = '';
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC3 — M = Σ treatment lines (BV on Blanko), N = the documented units', {
    tag: ['@SuperAdmin', '@VoHeaderUnits4057', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 900 });
    const bad: string[] = [];
    try {
      for (const n of CASES) {
        const v = (await prodGet(rq, tok, `/prescriptions?prescriptionId[]=${n}`, 'application/json'))[0];
        const lines = (v.prescribedTreatments ?? []).map((l: any) => ({ code: l.treatment?.code, kind: l.treatment?.kind, n: Number(l.numberOfTreatments) }));
        const sumTreat = lines.filter((l: any) => l.kind === 'treatment').reduce((s: number, l: any) => s + l.n, 0);
        const sumAll = lines.reduce((s: number, l: any) => s + l.n, 0);
        const want = v.blankoVO ? 'BV' : String(sumTreat);
        await page.goto(`/vo-management/${v.id}/edit`, { waitUntil: 'domcontentloaded' });
        await page.getByText(`VO bearbeiten [${n}]`, { exact: true }).waitFor({ timeout: 180_000 });
        let head = '';
        await expect.poll(async () => (head = (await page.getByText(/^\d+ von (\d+|BV) Behandlungen$/).first().textContent({ timeout: 2_000 }).catch(() => '')) ?? ''), { timeout: 60_000, message: `${n}: the header count` }).toMatch(/von/);
        const [, got1, got2] = head.match(/^(\d+) von (\d+|BV)/) ?? [];
        console.log(`  ${n}: lines ${lines.map((l: any) => `${l.code} ${l.n} (${l.kind})`).join(', ')} → header "${head}"; expected M ${want} (all lines would be ${sumAll}), N ${v.activityCount}`);
        if (got2 !== want) bad.push(`${n}: M ${got2}, expected ${want}`);
        if (Number(got1) !== Number(v.activityCount)) bad.push(`${n}: N ${got1}, documented ${v.activityCount}`);
      }
      expect(unexpected(), 'nothing was saved').toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    expect(bad).toEqual([]);
  });
});
