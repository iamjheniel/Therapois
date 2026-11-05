import { test, expect } from '../../fixtures/session';
import { AppPage } from '../../../Pages/base/app.page';

/**
 * Announcement creation, on the redesigned screen (2026-10 staging build).
 *
 * The sidebar entry is "Ankündigungen" (under "Admin"); the list is a `v2-row` table with an
 * "Ankündigung hinzufügen" button, and the add form at `/announcement/add` carries
 * `announcement-field-message`, an "Aktiv" switch, a "Läuft ab am" preset list and
 * `announcement-save`. Each row ends in an "Aktionen für <Typ>" menu with "Löschen".
 *
 * The announcement is created ACTIVE so its banner can be checked on the Admin Board, but with a
 * one-hour expiry, and it is deleted again at the end — every staging user sees it while it lives.
 */
test.describe('Super Admin Announcements', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('https://staging.therapios.de/dashboard', { waitUntil: 'domcontentloaded' });
  });

  test('Super Admin Announcement Creation', { tag: ['@SuperAdmin', '@announcement'] }, async ({ page }) => {
    test.setTimeout(180_000);
    const app = new AppPage(page);
    const message = `test automation ${Date.now()}`;

    await app.navTo(/^(Announcements|Ankündigungen)$/);
    await page.getByRole('button', { name: 'Ankündigung hinzufügen', exact: true }).click({ timeout: 60_000 });
    const field = page.getByTestId('announcement-field-message');
    await expect(field).toBeVisible({ timeout: 60_000 });
    await field.fill(message);
    const active = page.getByRole('switch', { name: 'Aktiv' });
    if ((await active.getAttribute('aria-checked')) !== 'true') await active.click();
    await expect(active).toHaveAttribute('aria-checked', 'true');
    await page.getByText('Läuft ab am', { exact: true }).first().click({ timeout: 10_000 });
    await page.getByText('In 1 Stunde', { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });

    const created = page.waitForResponse((r) => r.request().method() === 'POST' && /\/announcements$/.test(new URL(r.url()).pathname));
    await page.getByTestId('announcement-save').click();
    expect((await created).status(), 'POST /announcements').toBe(201);

    try {
      // It is listed … (the list left behind for the form stays mounted hidden, so take a visible row)
      const row = page.getByTestId('v2-row').filter({ hasText: message }).filter({ visible: true }).first();
      await expect(row).toBeVisible({ timeout: 30_000 });

      // … and its banner shows on the Admin Board.
      await app.navTo(/Admin Board/);
      await expect(page.locator('#root')).toContainText(message, { timeout: 30_000 });
    } finally {
      // Delete it again.
      await page.goto('https://staging.therapios.de/announcement', { waitUntil: 'domcontentloaded' });
      const row = page.getByTestId('v2-row').filter({ hasText: message }).filter({ visible: true }).first();
      if (await row.waitFor({ state: 'visible', timeout: 60_000 }).then(() => true, () => false)) {
        await row.getByRole('button', { name: /^Aktionen für / }).click({ timeout: 10_000 });
        await page.getByText('Löschen', { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
        await expect(page.getByText('Ankündigung löschen?').first()).toBeVisible({ timeout: 15_000 });
        await page.getByText('Löschen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
        await expect(page.getByTestId('v2-row').filter({ hasText: message }).filter({ visible: true })).toHaveCount(0, { timeout: 30_000 });
      }
    }
  });
});
