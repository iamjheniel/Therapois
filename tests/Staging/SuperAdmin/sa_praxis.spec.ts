import { test, expect } from '../../fixtures/session';

test.describe('Super Admin Praxis', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('https://staging.therapios.de/practice', { waitUntil: 'domcontentloaded' });
  });

  test(
    'Praxis page loads with table',
    { tag: ['@SuperAdmin', '@Praxis'] },
    async ({ page }) => {
      const root = page.locator('#root');
      await expect(root).toContainText('Praxis Nachverfolgung CRM', { timeout: 15000 });
      await expect(root).toContainText('BSNR');
      await expect(root).toContainText('Praxis Name');
      await expect(root).toContainText('Telefon');
      await expect(root).toContainText('Adresse');
      await expect(root).toContainText('Ärzte mit VO im CRM');
    }
  );

  test(
    'Praxis add button visible',
    { tag: ['@SuperAdmin', '@Praxis'] },
    async ({ page }) => {
      // The redesigned list (2026-10) shows an icon button labelled "Praxis hinzufügen" (no "+ ").
      await expect(page.getByRole('button', { name: 'Praxis hinzufügen', exact: true })).toBeVisible({ timeout: 15000 });
    }
  );
});
