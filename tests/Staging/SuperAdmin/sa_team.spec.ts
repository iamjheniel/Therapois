import { test, expect, Page } from '../../fixtures/session';
import { AppPage } from '../../../Pages/base/app.page';

/**
 * Opens the edit form for a specific user's row.
 *
 * The redesigned Team list (2026-10) is a `v2-row` table whose rows each end in an
 * "Aktionen für <Name>" button opening a menu with "Bearbeiten". The row is found by its e-mail,
 * so the right user is edited even when several share a name.
 */
async function openRowEditByEmail(page: Page, email: string) {
  const row = page.getByTestId('v2-row').filter({ hasText: email }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.getByRole('button', { name: /^Aktionen für / }).click({ timeout: 10_000 });
  await page.getByRole('menuitem', { name: 'Bearbeiten' }).filter({ visible: true }).first().click({ timeout: 10_000 });
  await expect(page.getByTestId('user-form')).toBeVisible({ timeout: 20_000 });
}

/** Reads one user's status out of the flattened table text (row-scoped locators are unreliable). */
async function statusOf(page: Page, email: string): Promise<string | null> {
  const flat = ((await page.locator('#root').innerText()) || '').replace(/\n/g, '');
  const esc = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = flat.match(new RegExp(esc + '[\\s\\S]*?(Aktiv \u2713|Inaktiv \u2717)'));
  return m ? m[1] : null;
}

test.describe('Super Admin Team', () => {
  test.beforeEach(async ({ page }) => {
    // Wait for the DOM only — Staging/Production keep the `load`/network busy via polling.
    await new AppPage(page).goto('https://staging.therapios.de/dashboard', { waitUntil: 'domcontentloaded' });
  });

  test('Super Admin Team Account Creation', { tag: ['@SuperAdmin', '@accountcreation'] }, async ({ page }) => {
    const app = new AppPage(page);
    // Generate unique values
    const timestamp = Date.now();
    const uniqueEmpId = `test${timestamp}`;
    const uniqueEmail = `automation_${timestamp}@gmail.com`;

    await app.navTo(/Team/);
    // The redesigned add form (2026-10): `role-select` opens a list of roles, the person fields are
    // labelled inputs, the passwords carry `user-password` / `user-password-confirm`, and the submit
    // is `user-form-submit`. The password must pass the strength rule (#3857), so no "12345678".
    await page.getByRole('button', { name: 'Nutzer hinzufügen', exact: true }).click();
    await expect(page.getByTestId('user-form')).toBeVisible({ timeout: 20_000 });

    await page.getByTestId('role-select').click();
    await page.getByText(/^(Therapeut|Therapist)$/).filter({ visible: true }).last().click({ timeout: 10_000 });
    // Mark the account as a test account so it stays off the boards and KPIs.
    const testAccount = page.getByRole('switch', { name: 'Testkonto' });
    if ((await testAccount.getAttribute('aria-checked')) !== 'true') await testAccount.click();

    const empId = page.getByRole('textbox', { name: /Mitarbeiter-?Nr/ });
    if (await empId.isVisible().catch(() => false)) await empId.fill(uniqueEmpId);
    await page.getByRole('textbox', { name: 'Vorname', exact: true }).fill('Automation');
    await page.getByRole('textbox', { name: 'Nachname', exact: true }).fill('Test');
    await page.getByRole('textbox', { name: 'E-Mail', exact: true }).fill(uniqueEmail);
    const password = `Qa-${timestamp}-Auto!`;
    await page.getByTestId('user-password').fill(password);
    await page.getByTestId('user-password-confirm').fill(password);

    const created = page.waitForResponse((r) => r.request().method() === 'POST' && /\/users$/.test(new URL(r.url()).pathname));
    await page.getByTestId('user-form-submit').click();
    expect((await created).status(), 'POST /users').toBe(201);

    // The real post-condition: the new user is findable in the Team list.
    const search = page.getByRole('textbox', { name: 'Benutzer suchen' });
    await search.waitFor({ timeout: 30_000 });
    await search.fill(uniqueEmail);
    await search.press('Enter');
    await expect(page.getByText(uniqueEmail, { exact: false }).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
  });

  test('Super Admin Edit User', { tag: ['@SuperAdmin', '@edituser'] }, async ({ page }) => {
    const app = new AppPage(page);
    await app.navTo(/Team/);
  await page.getByRole('textbox', { name: 'Benutzer suchen' }).click();
  await page.getByRole('textbox', { name: 'Benutzer suchen' }).fill('automation');
  await page.getByRole('textbox', { name: 'Benutzer suchen' }).press('Enter');
  // Open the first matching user's edit panel via its row action icon (the rightmost img
  // in the row). Mirrors the reliable approach used by the inactivate test instead of the
  // previous brittle bounding-box/svg heuristic.
  const emailCells = page.getByText(/^automation_\d+@gmail\.com$/).filter({ visible: true });
  await expect(emailCells.first()).toBeVisible({ timeout: 15000 });
  const editEmail = ((await emailCells.first().textContent()) || '').trim();
  await openRowEditByEmail(page, editEmail);
 // generate a unique last name so save button gets enabled
  const updatedLastName = `Updated_${Date.now()}`;
  const lastNameField = page.getByTestId('user-form').getByRole('textbox', { name: 'Nachname', exact: true });
  await expect(lastNameField).toBeVisible({ timeout: 15000 });
  await lastNameField.fill(updatedLastName);
  // Now the submit becomes enabled
  await page.getByTestId('user-form-submit').click();
  // No success snackbar in this build — the refreshed list row is the observable outcome.
  await expect(page.locator('#root')).toContainText(updatedLastName, { timeout: 20_000 });
});

  test('Super Admin Inactivate + Activate User', { tag: ['@SuperAdmin', '@inactivateuser'] }, async ({ page }) => {
    test.fixme(
      true,
      'Re-activation is broken in the app, so this round-trip cannot pass. The "Nutzer bearbeiten" ' +
        'panel does not reflect the stored active state: for an already-inactive user the Status ' +
        'checkbox still opens showing "Aktiv", so ticking it + Aktualisieren PATCHes ' +
        '"active": false AGAIN (verified: two consecutive toggles both sent active=false, HTTP 200). ' +
        'Deactivating works; there is no UI path back — the inline status cell in the row fires no ' +
        'request at all. Needs a frontend fix before this test can round-trip. NOTE: the QA user ' +
        'automation_1774946348520@gmail.com is currently left "Inaktiv" because of this defect.',
    );
    const app = new AppPage(page);
    await app.navTo(/Team/);
  await page.getByRole('textbox', { name: 'Benutzer suchen' }).click();
  await page.getByRole('textbox', { name: 'Benutzer suchen' }).fill('automation');
  await page.getByRole('textbox', { name: 'Benutzer suchen' }).press('Enter');

  // Pin the target user by e-mail before touching anything — row position is not stable (the
  // account-creation test above adds a user, and the list re-sorts after an update).
  const emailCells = page.getByText(/automation_\d+@gmail\.com/);
  await expect(emailCells.nth(2)).toBeVisible({ timeout: 10_000 });
  const targetEmail = ((await emailCells.nth(2).textContent()) || '').trim();

  // Flip the Status checkbox once and save. The panel has two checkboxes — "Status" (first) and
  // "Testkonto"; only Status is under test.
  const toggleStatus = async () => {
    await openRowEditByEmail(page, targetEmail);
    await page.getByRole('checkbox').first().click();
    await page.getByRole('button', { name: 'Aktualisieren' }).click();
    await page.waitForTimeout(3000);
  };

  // Normalise first: an interrupted earlier run can leave this user inactive, in which case the
  // first toggle would ACTIVATE them and the "Inaktiv" assertion would fail.
  if ((await statusOf(page, targetEmail)) === 'Inaktiv ✗') {
    await toggleStatus();
    await expect.poll(() => statusOf(page, targetEmail), { timeout: 20_000 }).toBe('Aktiv ✓');
  }

  await toggleStatus();
  await expect
    .poll(() => statusOf(page, targetEmail), {
      timeout: 20_000,
      message: `expected ${targetEmail} to become inactive`,
    })
    .toBe('Inaktiv ✗');

  // Re-activate so the test leaves the account as it found it.
  await toggleStatus();
  await expect.poll(() => statusOf(page, targetEmail), { timeout: 20_000 }).toBe('Aktiv ✓');
});
});
