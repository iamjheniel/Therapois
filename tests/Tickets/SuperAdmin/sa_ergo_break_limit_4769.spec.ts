import { test, expect, type Page } from '../../fixtures/session';
import { mintUiSession, apiBearerToken, API_BASE } from '../../../Pages/util/api-token';
import { AppPage } from '../../../Pages/base/app.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * Issue therapios/monorepo#4769 — T Board: an Ergo VO in treatment shows the last day within its break
 * limit as "Gültig bis", and the hint "VOs laufen in 14 Tagen aus" counts it.
 *
 * WRITES to a staging test VO (SYN-PRE-171, id 171, therapist Sophie Zacharias): its one documented
 * session (activity 1415, 2026-12-15) is moved to 75 days before today (2026-10-10). Under criterion 1
 * the break limit is then 2026-10-10 + 84 = 2027-01-02, which is earlier than the start deadline
 * 2027-01-12, so the board must show 02.01.2027 as "Gültig bis" and count the VO in the 14-day hint.
 * The original date is restored in `finally`.
 */

const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const ACTIVITY_ID = 1415;
const VO = 'SYN-PRE-171';
const THERAPIST = 'Sophie Zacharias';
const ORIGINAL = '2026-12-15T15:30:00+00:00';
const MOVED = '2026-10-10T15:30:00+00:00';

async function patchActivity(page: Page, date: string) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.patch(`${API_BASE}/activities/${ACTIVITY_ID}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' },
    data: { date },
  });
  return res.status();
}

test.describe('T Board Ergo break limit #4769 (writes to SYN-PRE-171)', () => {
  test('AC1/AC3: Gültig bis and hint show the break limit date for a single session 75 days ago', { tag: ['@SuperAdmin', '@BreakLimit4769', '@Mutating'] }, async ({ page }) => {
    test.setTimeout(420_000);
    await mintUiSession(page, CREDS);
    try {
      expect(await patchActivity(page, MOVED), 'PATCH the session date').toBe(200);
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await new AppPage(page).navTo(/^T Board$/);
      await page.waitForTimeout(3000);
      await page.getByRole('button', { name: /Therapeut:in wählen/ }).first().click({ timeout: 120_000 });
      const dialog = page.locator('[role="dialog"]').first();
      await expect(dialog, 'the therapist picker must open').toBeVisible({ timeout: 30_000 });
      await dialog.locator('input').first().fill(THERAPIST.split(' ')[0]);
      await page.waitForTimeout(2500);
      await dialog.getByText(new RegExp(THERAPIST)).first().click({ timeout: 30_000 });
      await page.waitForTimeout(6000);
      await page.locator('input').filter({ visible: true }).first().fill(VO, { timeout: 30_000 });
      await page.keyboard.press('Enter');
      await page.waitForTimeout(6000);
      const rail = page.getByTestId('v2-rail-cell-prescriptionId').filter({ hasText: VO }).filter({ visible: true }).first();
      await expect(rail, 'VO row on the board').toBeVisible({ timeout: 60_000 });
      const y = (await rail.boundingBox())!.y;
      const cells = page.getByTestId('v2-cell-deadlines').filter({ visible: true });
      const texts: string[] = [];
      for (let i = 0; i < (await cells.count()); i++) {
        const b = await cells.nth(i).boundingBox();
        if (b && Math.abs(b.y - y) < 30) texts.push(await cells.nth(i).innerText());
      }
      const deadlineText = texts.join(' | ');
      console.log('#4769 deadlines cell:', JSON.stringify(deadlineText));
      expect(deadlineText, 'Gültig bis shows the break limit date').toMatch(/02\.01\.2027/);
      expect(deadlineText, 'the start deadline 12.01.2027 is not the shown validity').not.toMatch(/Gültig bis[^|]*12\.01\.2027/);
      // Hint: "VOs laufen in 14 Tagen aus" counts it, row shows "in 9 T".
      await page.getByText('Hinweise', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await page.waitForTimeout(2000);
      const hint = await page.locator('body').innerText();
      const k = hint.indexOf('14 Tagen'); console.log('#4769 around 14 Tagen:', JSON.stringify(hint.slice(Math.max(0,k-200), k+200)));
      const m = hint.match(/(\d+)\s*VOs? laufen in 14 Tagen aus/);
      console.log('#4769 hint line:', m?.[0] ?? 'NOT FOUND');
      expect.soft(m, 'the 14-day expiry hint names the VO count').not.toBeNull();
      await page.keyboard.press('Escape');

      // AC4: document a session for today through "Doku erfassen" and save.
      await page.waitForTimeout(1000);
      const rowY = y + (await rail.boundingBox())!.height / 2;
      await page.mouse.click(70, rowY);
      await page.waitForTimeout(1500);
      const doku = new DokuModalPage(page);
      await doku.open();
      const outcome = await doku.documentTreatment('QA4769 Sitzung heute');
      console.log('#4769 AC4 save outcome:', outcome);
      expect(outcome, 'the session for today saves').toBe('saved');
      await page.waitForTimeout(8000);
      const cells2 = page.getByTestId('v2-cell-deadlines').filter({ visible: true });
      const after: string[] = [];
      for (let i = 0; i < (await cells2.count()); i++) {
        const b = await cells2.nth(i).boundingBox();
        if (b && Math.abs(b.y - y) < 30) after.push(await cells2.nth(i).innerText());
      }
      console.log('#4769 AC4 deadlines cell after saving today:', JSON.stringify(after.join(' | ')));
      expect(after.join(' | '), 'Gültig bis moves to today + 23 days (16.01.2027)').toMatch(/16\.01\.2027/);
    } finally {
      // Remove the session this run documented, then restore the original session date.
      const token = await apiBearerToken(page, { credentials: CREDS });
      const acts = await page.request.get(`${API_BASE}/activities?prescription%5B%5D=171&itemsPerPage=50`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
      const list = (await acts.json()) as any;
      const items: any[] = Array.isArray(list) ? list : list.member ?? [];
      for (const a of items) {
        if (a.id !== ACTIVITY_ID && a.notes === 'QA4769 Sitzung heute') {
          const d = await page.request.delete(`${API_BASE}/activities/${a.id}`, { headers: { Authorization: `Bearer ${token}` } });
          console.log('#4769 restore: delete created session', a.id, d.status());
        }
      }
      const status = await patchActivity(page, ORIGINAL);
      console.log('#4769 restore session date HTTP', status);
    }
  });
});
