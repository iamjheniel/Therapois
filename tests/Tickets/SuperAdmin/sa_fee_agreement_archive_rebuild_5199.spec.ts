import { test, type Page } from '../../fixtures/session';
import { apiBearerToken, API_BASE } from '../../../Pages/util/api-token';

/**
 * #5199 — PM steps 2-3 rebuilt. PKV patient 1757 (patientId 97340202), two signed files on screen,
 * VO 97340202-2 (db id 4154, Aktiv). Archives the newer (top) file via its row menu "Bearbeiten" → "Archiviert".
 * Expected (PM): only that file moves to the archive; the VO stays Aktiv.
 */
const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const PATIENT = 1757;
const VO = 4154;

async function api(page: Page, path: string) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  return (await (await page.request.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } })).json()) as any;
}
async function openRoute(page: Page, path: string) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);
}

test.describe('#5199 PM steps 2-3 rebuilt', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(900_000);

  test('archive the newer signed file; VO stays Aktiv', { tag: ['@SuperAdmin', '@FeeRebuild5199', '@Mutating'] }, async ({ page }) => {
    const vo0 = await api(page, `/prescriptions/${VO}`);
    console.log('#5199 VO before', vo0.treatmentStatus);
    await openRoute(page, `/patient-management/${PATIENT}/edit`);
    await page.getByText('Patientendokumente', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(2000);
    await page.screenshot({ path: 'test-results/5199c-before.png', fullPage: true });
    // Row menu of the first (newest) row: the ⋮ button at the right edge.
    await page.getByRole('button', { name: /Weitere Aktionen|Aktionen/ }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 }).catch(async () => {
      await page.mouse.click(1200, 343);
    });
    await page.waitForTimeout(1200);
    await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.getByText('Archiviert', { exact: true }).filter({ visible: true }).last().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(800);
    await page.getByText('Änderungen speichern', { exact: true }).filter({ visible: true }).last().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(5000);
    await page.screenshot({ path: 'test-results/5199c-after.png', fullPage: true });
    const vo1 = await api(page, `/prescriptions/${VO}`);
    console.log('#5199 VO after', vo1.treatmentStatus);
    const honos = await api(page, `/honos?patient=/patients/${PATIENT}`);
    const hl = Array.isArray(honos) ? honos : honos.member ?? [];
    console.log('#5199 honos after', JSON.stringify(hl.map((h: any) => ({ id: h.id, status: h.status }))));
  });
});
