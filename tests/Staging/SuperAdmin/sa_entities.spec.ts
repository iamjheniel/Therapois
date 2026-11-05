import { test, expect } from '../../fixtures/session';

/**
 * The entity list was redesigned and renamed (2026-10 staging build): "Entitätsverwaltung" is now
 * **"Gesellschaften"** (`17 Gesellschaften · Rechnungsdaten, IK-Nummern und DATEV-Anbindung …`),
 * the add button is "Neue Gesellschaft", each row ends in an "Aktionen für <name>" button, and the
 * pager reads "1–10 von 17".
 */
test.describe('Super Admin Entitäten', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('https://staging.therapios.de/entities', { waitUntil: 'domcontentloaded' });
  });

  test(
    'Entitäten page loads with table',
    { tag: ['@SuperAdmin', '@Entities'] },
    async ({ page }) => {
      const root = page.locator('#root');
      await expect(page.getByRole('heading', { name: 'Gesellschaften', exact: true })).toBeVisible({ timeout: 15000 });
      for (const header of ['Gesellschaft', 'IK-Nummern', 'Rechnungsdaten', 'DATEV', 'Mandant']) {
        await expect(root, `column "${header}"`).toContainText(header);
      }
      await expect(page.getByRole('button', { name: /^Aktionen für / }).first()).toBeVisible();

      // The list used to be asserted by naming one of its rows ("Therapios"). No such entity
      // exists any more — staging now holds seven Curano companies — so pinning a row name made
      // this a data fixture rather than a page-loads check. Gate on the pager reporting a
      // non-empty list instead, which is what "loads with table" actually means.
      await expect
        .poll(
          async () => {
            const m = (await root.innerText()).match(/1\s*[–-]\s*(\d+)\s+von\s+(\d+)/);
            return m ? parseInt(m[2], 10) : 0;
          },
          { timeout: 20_000, message: 'the entity table must list at least one entity' },
        )
        .toBeGreaterThan(0);
    }
  );

  test(
    'Entitäten add button visible',
    { tag: ['@SuperAdmin', '@Entities'] },
    async ({ page }) => {
      await expect(page.getByRole('button', { name: 'Neue Gesellschaft', exact: true })).toBeVisible({ timeout: 15000 });
    }
  );
});
