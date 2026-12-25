import { test, expect } from '../../fixtures/session';
import { apiBearerToken, API_BASE } from '../../../Pages/util/api-token';

/**
 * Issue therapios/monorepo#4973 — an exemption change on an unvalidated VO with an unsent copayment
 * invoice: validating the VO updates the invoice, with no hand override.
 * FIXTURES (created for this run, not the ticket's gone ones): patient 1622 "QA4973 Fixture Gkv"
 * (patientId 97340101), VO 97340101-1 (db id 4018, Curano Hamburg, 6 KG sessions), invoice R426-54
 * (db id 316, not_sent). DATEV is off on staging. Runs as Super Admin (Admin would be the ticket's role).
 */
const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const PATIENT = 1622;
const VO = 4018;
const INVOICE = 316;

/** The first load of a fresh session lands on the Admin Board; open /dashboard first, then the route. */
async function openRoute(page: import('@playwright/test').Page, path: string) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);
}

async function invoiceAmount(page: import('@playwright/test').Page) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.get(`${API_BASE}/invoices/${INVOICE}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
  const d = (await res.json()) as any;
  return { amount: d.invoiceAmount, status: d.status, number: d.invoiceNumber };
}

test.describe('#4973 exemption change on an unvalidated VO (fixtures 4018 / 316)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);

  test('baseline: invoice 316 is not_sent at its current amount', { tag: ['@SuperAdmin', '@Exemption4973', '@Mutating'] }, async ({ page }) => {
    const before = await invoiceAmount(page);
    console.log('#4973 baseline invoice', JSON.stringify(before));
    expect(before.status).toBe('not_sent');
  });

  test('AC1 single path: reset validation, add exemption, Validierung bestanden', { tag: ['@SuperAdmin', '@Exemption4973', '@Mutating'] }, async ({ page }) => {
    const startAmount = (await invoiceAmount(page)).amount;
    console.log('#4973 start amount', startAmount);

    // Step 2: reset billing validation on the VO's validation page.
    await openRoute(page, `/billing/validate/${VO}`);
    const resetBtn = page.getByText('Abrechnungsvalidierung zurücksetzen', { exact: false }).filter({ visible: true }).first();
    if (await resetBtn.count()) {
      await resetBtn.click({ timeout: 60_000 });
      await page.waitForTimeout(1500);
      await page.getByRole('button', { name: 'Zurücksetzen', exact: true }).filter({ visible: true }).first().click({ timeout: 60_000 });
      await page.waitForTimeout(4000);
    } else {
      console.log('#4973 reset button absent: VO already reset by an earlier run');
    }
    console.log('#4973 after reset, page says Kein Status:', await page.getByText('Kein Status').filter({ visible: true }).count());

    // Step 3: add an exemption 20.09.2026 to 31.12.2026 on the patient page.
    await openRoute(page, `/patient-management/${PATIENT}/edit`);
    // Anrede and insurer are set on the fixture (API), so the form can save.
    await page.getByText('Zuzahlungsbefreiung', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(2000);
    await page.getByText('Neue Befreiung hinzufügen', { exact: false }).filter({ visible: true }).first().click({ timeout: 60_000 });
    await page.waitForTimeout(1000);
    const inputs = page.locator('input').filter({ visible: true });
    console.log('#4973 visible inputs after add', await inputs.count());
    await page.screenshot({ path: 'test-results/4973-exemption-form.png', fullPage: true });
    // The dates are calendar buttons: Von opens on December 2026, so go back to September and pick 20.
    await page.getByRole('button', { name: 'Von: TT.MM.JJJJ' }).filter({ visible: true }).first().click({ timeout: 60_000 });
    await page.waitForTimeout(800);
    for (let i = 0; i < 3; i++) { await page.mouse.click(402, 327); await page.waitForTimeout(300); }
    await page.locator('div').filter({ visible: true }).getByText('20', { exact: true }).last().click({ timeout: 60_000 });
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: 'Bis: TT.MM.JJJJ' }).filter({ visible: true }).first().click({ timeout: 60_000 });
    await page.waitForTimeout(800);
    await page.locator('div').filter({ visible: true }).getByText('31', { exact: true }).last().click({ timeout: 60_000 });
    await page.waitForTimeout(800);
    // The dialog's own save button sits at the bottom right of the dialog (about 804,524).
    await page.mouse.click(804, 524);
    await page.waitForTimeout(2500);
    // The page-level save is only enabled when the form is dirty; press it if it is.
    const pageSave = page.getByText('Änderungen speichern', { exact: true }).filter({ visible: true }).last();
    if (await pageSave.isEnabled().catch(() => false)) { await pageSave.click({ timeout: 60_000 }); await page.waitForTimeout(2000); }
    await page.getByRole('button', { name: 'Ja', exact: true }).filter({ visible: true }).first().click({ timeout: 8_000 }).catch(() => console.log('#4973 no confirm window'));
    await page.waitForTimeout(3000);
    const afterExemption = await invoiceAmount(page);
    console.log('#4973 invoice after exemption, before validation', JSON.stringify(afterExemption));
    expect(afterExemption.amount, 'the unsent invoice keeps its amount until the VO is validated').toBe(startAmount);

    // Step 4-5: open the validation page; the check fails; validate with no hand override.
    await openRoute(page, `/billing/validate/${VO}`);
    await page.waitForTimeout(2000);
    await page.screenshot({ path: 'test-results/4973-validation-before.png', fullPage: true });
    // Step 5 of the ticket: "Erneut prüfen" (revalidate). The invoice must not change by itself here.
    await page.getByRole('button', { name: 'Erneut prüfen', exact: true }).filter({ visible: true }).first().click({ timeout: 60_000 }).catch(() => console.log('#4973 no Erneut prüfen button'));
    await page.waitForTimeout(5000);
    const validate = page.getByRole('button', { name: 'Validierung bestanden', exact: true }).filter({ visible: true }).first();
    const enabled = await validate.isEnabled().catch(() => false);
    const lockText = await page.getByText(/Gesperrt, solange/).filter({ visible: true }).first().innerText().catch(() => 'none');
    console.log('#4973 Validierung bestanden enabled:', enabled, '| lock text:', JSON.stringify(lockText));
    await page.screenshot({ path: 'test-results/4973-validation-before.png', fullPage: true });
    // Step 4 of the ticket: validation must pass with no hand override.
    expect(enabled, 'Validierung bestanden is enabled after the exemption change (no manual Bestanden)').toBe(true);
    await validate.click({ timeout: 60_000 });
    await page.waitForTimeout(6000);
    const final = await invoiceAmount(page);
    console.log('#4973 invoice after validation', JSON.stringify(final));
    await page.screenshot({ path: 'test-results/4973-validation-after.png', fullPage: true });
    expect(final.status, 'invoice is still not sent').toBe('not_sent');
    expect(final.amount, 'invoice amount follows the exemption').not.toBe(startAmount);
  });
});
