import { test, expect, type Page } from '../../fixtures/session';
import { apiBearerToken, API_BASE } from '../../../Pages/util/api-token';

/**
 * #5199 — rebuild of the PM's steps (PM run 26 Dec 2026, release 3.21.0).
 * PKV patient 1757 "QA5199 Rebuild PKV" (patientId 97340202). Two fee agreements uploaded in the patient
 * page's upload window as "Unterschrieben", then a PKV VO, then the newer file set to "Archiviert" via "Bearbeiten".
 * WRITES: uploads two files and edits one. Fixture-only.
 */
const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const PATIENT = 1757;
const PNG = '/Users/jhenielguardiana/.claude/jobs/fd0de92a/tmp/hv-test.png';

async function api(page: Page, path: string) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const r = await page.request.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
  return (await r.json()) as any;
}
async function openRoute(page: Page, path: string) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);
}
async function uploadSigned(page: Page) {
  await page.getByText('+ Neues Dokument hochladen', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(2000);
  await page.getByText('Datenschutzerklärung', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(1000);
  await page.getByText('Honorarvereinbarung', { exact: true }).filter({ visible: true }).last().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(1000);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 30_000 }),
    page.getByText('Datei hochladen', { exact: true }).filter({ visible: true }).last().click({ force: true, timeout: 30_000 }),
  ]);
  await chooser.setFiles(PNG);
  await page.waitForTimeout(2000);
  await page.getByText('Unterschrieben', { exact: true }).filter({ visible: true }).last().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(800);
  await page.getByText('Änderungen speichern', { exact: true }).filter({ visible: true }).last().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(4000);
}

test.describe('#5199 rebuild of the PM steps', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(900_000);
  test.skip(false);

  test('steps 1-2: two signed files, then archive the newer one', { tag: ['@SuperAdmin', '@FeeRebuild5199', '@Mutating'] }, async ({ page }) => {
    await openRoute(page, `/patient-management/${PATIENT}/edit`);
    await page.getByText('Patientendokumente', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
    await page.waitForTimeout(2000);
    await uploadSigned(page);
    await uploadSigned(page);
    const docs = await api(page, `/patient_documents?patient=/patients/${PATIENT}`).catch(() => ({}));
    const hono = await api(page, `/honos?patient=/patients/${PATIENT}`);
    const hl = Array.isArray(hono) ? hono : hono.member ?? [];
    console.log('#5199b honos after upload', JSON.stringify(hl.map((h: any) => ({ id: h.id, status: h.status }))));
    await page.screenshot({ path: 'test-results/5199b-after-upload.png', fullPage: true });
  });
});
