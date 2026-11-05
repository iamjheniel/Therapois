import { test, expect } from '../../fixtures/session';

test.describe('Super Admin TO Management', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('https://staging.therapios.de/to-management', { waitUntil: 'domcontentloaded' });
  });

  test(
    'TO Management page loads with tabs',
    { tag: ['@SuperAdmin', '@TOManagement'] },
    async ({ page }) => {
      const root = page.locator('#root');
      await expect(root).toContainText('TO Verwaltung', { timeout: 15000 });
      await expect(root).toContainText('Auslastung');
      await expect(root).toContainText('Abrechnung');
      await expect(root).toContainText('KPIs');
    }
  );

  test(
    'TO Management therapist health counters visible',
    { tag: ['@SuperAdmin', '@TOManagement'] },
    async ({ page }) => {
      const root = page.locator('#root');
      // Translated in the 2026-10 staging build ("Red Therapists" → "Rote Therapeut:innen").
      await expect(root).toContainText(/Red Therapists|Rote Therapeut:innen/, { timeout: 15000 });
      await expect(root).toContainText(/Yellow Therapists|Gelbe Therapeut:innen/);
      await expect(root).toContainText(/Green Therapists|Grüne Therapeut:innen/);
      await expect(root).toContainText(/Gray Therapists|Graue Therapeut:innen/);
    }
  );

  test(
    'TO Management filter dropdowns visible',
    { tag: ['@SuperAdmin', '@TOManagement'] },
    async ({ page }) => {
      const root = page.locator('#root');
      await expect(root).toContainText('Problemtyp:', { timeout: 15000 });
      await expect(root).toContainText('Problemstatus:');
      await expect(root).toContainText('TO-Mitarbeiter:');
      await expect(root).toContainText('Therapeuten-Gesundheit:');
    }
  );
});
