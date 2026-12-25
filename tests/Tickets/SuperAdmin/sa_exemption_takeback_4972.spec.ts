import { test, expect, type Page } from '../../fixtures/session';
import { apiBearerToken, API_BASE } from '../../../Pages/util/api-token';

/**
 * Issue therapios/monorepo#4972 — taking back a confirmed copayment exemption document brings back the
 * exemption it archived. FIXTURES (created for this run): patient 1624 "QA4972 Fixture Befreiung"
 * (patientId 97340102). Document 30 (ADM-18) confirmed 01.12.–31.12.2026 → exemption 336; document 31
 * (ADM-19) confirmed 02.12.–31.12.2026 → archives 336, exemption 337 active.
 * Expected after "Bestätigung zurücknehmen" on 31: exemption 336 Active again, 337 gone.
 */
const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const PATIENT = 1624;
const DOC_B = 31;
const DOC_B_LABEL = 'ADM-19';

async function exemptions(page: Page) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.get(`${API_BASE}/patients/${PATIENT}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
  const d = (await res.json()) as any;
  return (d.coPaymentExemptions ?? []).map((e: any) => ({ id: e.id, from: e.validFrom.slice(0, 10), to: e.validTo.slice(0, 10), status: e.status }));
}
async function setDocStatus(page: Page, body: Record<string, unknown>) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  return (await page.request.patch(`${API_BASE}/documents/${DOC_B}`, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' }, data: body })).status();
}
async function openRoute(page: Page, path: string) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);
}

test.describe('#4972 take back a confirmed exemption document (patient 1624, document 31)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);

  test('AC1 path "Bestätigung zurücknehmen": exemption 336 comes back Active', { tag: ['@SuperAdmin', '@Takeback4972', '@Mutating'] }, async ({ page }) => {
    // Reset the starting state: document 31 confirmed again (archives 336, 337 Active).
    console.log('#4972 reconfirm doc 31 HTTP', await setDocStatus(page, { status: 'confirmed', copaymentValidFrom: '2026-12-02T00:00:00+00:00', copaymentValidTo: '2026-12-31T00:00:00+00:00' }));
    const before = await exemptions(page);
    console.log('#4972 before take-back', JSON.stringify(before));

    await openRoute(page, '/document');
    await page.getByText(/^Bestätigt/).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: `Weitere Aktionen für ${DOC_B_LABEL}` }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(1200);
    await page.getByText('Bestätigung zurücknehmen', { exact: false }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: 'test-results/4972-takeback-window.png', fullPage: true });
    await page.getByRole('button', { name: 'Zurücknehmen', exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(5000);

    const after = await exemptions(page);
    console.log('#4972 after take-back', JSON.stringify(after));
    const active336 = after.find((e: any) => e.id === 336);
    expect(active336?.status, 'exemption 336 is Active again after the take-back').toBe('active');
  });

  test('AC1 path "Dokument löschen…": deleting a confirmed document brings back exemption 336', { tag: ['@SuperAdmin', '@Takeback4972', '@Mutating'] }, async ({ page }) => {
    console.log('#4972 reconfirm doc 31 HTTP', await setDocStatus(page, { status: 'confirmed', copaymentValidFrom: '2026-12-02T00:00:00+00:00', copaymentValidTo: '2026-12-31T00:00:00+00:00' }));
    console.log('#4972 delete-path before', JSON.stringify(await exemptions(page)));
    await openRoute(page, '/document');
    await page.getByText(/^Bestätigt/).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: `Weitere Aktionen für ${DOC_B_LABEL}` }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(1200);
    await page.getByText('Dokument löschen', { exact: false }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: 'Löschen', exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(5000);
    const after = await exemptions(page);
    console.log('#4972 delete-path after', JSON.stringify(after));
    expect(after.find((e: any) => e.id === 336)?.status, 'exemption 336 is Active after the document is deleted').toBe('active');
  });
});
