import { test, expect } from '../../fixtures/session';
import { AppPage } from '../../../Pages/base/app.page';

test.describe('Admin Reports', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('https://staging.therapios.de/dashboard', { waitUntil: 'domcontentloaded' });
    // Use the robust sidebar nav helper (waits for + opens the menu, glyph-agnostic) instead of
    // a raw nerd-font glyph click, which flakes when the sidebar hasn't painted yet.
    const app = new AppPage(page);
    await app.navTo(/Berichte/);
    await expect(page.locator('#root')).toContainText('Reports', { timeout: 15000 });
  });

  test(
    'Reports page loads with expected content',
    { tag: ['@Admin', '@Reports'] },
    async ({ page }) => {
      await expect(page.locator('#root')).toContainText('Reports');
      await expect(page.locator('#root')).toContainText('Behandelte Patienten');
      await expect(page.locator('#root')).toContainText('Behandlungen durchgeführt');
      await expect(page.locator('#root')).toContainText('Zeitraum');
      await expect(page.locator('#root')).toContainText('PDF exportieren');
    }
  );

  test(
    'Reports filter by date range',
    { tag: ['@Admin', '@Reports', '@ReportsDateFilter'] },
    async ({ page }) => {
      await page.getByRole('button', { name: /Zeitraum/i }).click();
      await expect(page.locator('#root')).toContainText('Zeitraum', { timeout: 10000 });
    }
  );

  test(
    'Reports filter by Therapieform',
    { tag: ['@Admin', '@Reports', '@ReportsTherapieformFilter'] },
    async ({ page }) => {
      await page.getByText('Therapieform').click();
      await page.getByText('Physiotherapie').click();
      await expect(page.locator('#root')).toContainText('Physiotherapie');
    }
  );

  test(
    'Reports PDF export',
    { tag: ['@Admin', '@Reports', '@ReportsExport'] },
    async ({ page }) => {
      // The report (and so its export) now needs an ECH as well as a Therapieform: without both the
      // page reads "Bitte wählen Sie ein ECH und Fachbereich aus …" and "PDF exportieren" does nothing.
      await page.getByText('ECH', { exact: true }).first().click();
      const echSearch = page.getByRole('dialog').getByTestId('text-input-outlined');
      // A care home the QA fixtures use (a report is read-only).
      await echSearch.fill('Haus am Zernsee');
      await page.getByRole('dialog').getByText('Haus am Zernsee Werder', { exact: true }).first().click({ timeout: 20_000 });
      // "PDF exportieren" does nothing until the report data has arrived — the table frame paints
      // before it — so wait for the report's own request.
      const reportData = page.waitForResponse((r) => /\/prescriptions\/reports-data\b/.test(r.url()), { timeout: 60_000 });
      await page.getByText('Therapieform').click();
      await page.getByText('Physiotherapie').click();
      expect((await reportData).status(), 'GET /prescriptions/reports-data').toBe(200);
      await expect(page.getByText(/Bitte wählen Sie ein ECH/)).toBeHidden({ timeout: 30_000 });

      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByText('PDF exportieren').click(),
      ]);
      expect(download.suggestedFilename()).toBeTruthy();
    }
  );
});
