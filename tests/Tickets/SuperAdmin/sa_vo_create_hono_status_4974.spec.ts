import { test, expect, type Page } from '../../fixtures/session';
import { apiBearerToken, API_BASE, mintUiSession } from '../../../Pages/util/api-token';
import { AppPage } from '../../../Pages/base/app.page';

/**
 * Issue therapios/monorepo#4974 — VO erstellen: the form shows the PKV patient's real fee-agreement
 * status and the VO-status the save will give. READ-ONLY: the create form is filled to step 2 and
 * read, never saved. Every write request is answered 418 in the browser; only GETs, search and the
 * form's own compute POSTs pass.
 *
 * Fixtures are PKV patients found on staging per status (see the fee-agreement list). The ticket's own
 * IDs (101857 / 101858 / 101859) no longer exist.
 */

const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const READ_ONLY_OK = /\/auth$|\/token\/refresh$|search|duplicate-check|insurance-number-check|preview|detect-lhb-bvb|check-creation-validation/;

type Fixture = { label: string; patientDbId: number; hono: string; status: 'Aktiv' | 'Zur Prüfung'; warning: boolean };

const FIXTURES: Fixture[] = [
  { label: 'signed (db 42)', patientDbId: 42, hono: 'Unterzeichnet', status: 'Aktiv', warning: false },
  { label: 'signed, migrated (db 1383)', patientDbId: 1383, hono: 'Unterzeichnet (Migriert)', status: 'Aktiv', warning: false },
  { label: 'sent, not signed (db 1288)', patientDbId: 1288, hono: 'Gesendet', status: 'Zur Prüfung', warning: true },
  { label: 'created, not sent (db 173)', patientDbId: 173, hono: 'Nicht gesendet', status: 'Zur Prüfung', warning: true },
  { label: 'deleted only (db 26)', patientDbId: 26, hono: 'Keine Honorarvereinbarung vorhanden', status: 'Zur Prüfung', warning: true },
];

async function blockWrites(page: Page) {
  const blocked: string[] = [];
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (!url.includes('api.staging.therapios.de')) return route.continue();
    if (req.method() === 'GET' || req.method() === 'HEAD' || READ_ONLY_OK.test(url)) return route.continue();
    blocked.push(`${req.method()} ${url}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"blocked":"read-only check"}' });
  });
  return blocked;
}

async function patientName(page: Page, id: number): Promise<{ name: string; number: unknown }> {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.get(`${API_BASE}/patients/${id}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
  const d = await res.json();
  return { name: `${d.firstName ?? ''} ${d.lastName ?? ''}`.trim(), number: d.patientId };
}

async function pickPatient(page: Page, name: string) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.getByText('VO erstellen', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.getByText('Patient suchen...', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  const box = page.locator('input').filter({ visible: true }).first();
  await box.fill(name, { timeout: 30_000 });
  const option = page.getByText(name, { exact: false }).filter({ visible: true }).last();
  await option.waitFor({ timeout: 30_000 });
  await option.click({ force: true, timeout: 30_000 });
  await page.getByText('Weiter', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
  await page.waitForTimeout(3000);
}

async function readStep2(page: Page) {
  await page.getByText('Hono Status', { exact: true }).or(page.getByText('VO-Status', { exact: false })).first().waitFor({ timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(6000);
  const body = await page.locator('body').innerText({ timeout: 30_000 });
  const hono = body.match(/Hono Status\s*\n\s*([^\n]+)/)?.[1]?.trim() ?? null;
  const voStatus = body.match(/VO-Status \*?\s*\n\s*([^\n]+)/)?.[1]?.trim() ?? null;
  const warning = /Hono nicht unterschrieben/.test(body);
      return { hono, voStatus, warning };
}

test.describe('VO erstellen Hono status #4974 (read-only, PKV fixtures)', () => {
  for (const f of FIXTURES) {
    test(`AC1 row: ${f.label}`, { tag: ['@SuperAdmin', '@CreateVoHono4974', '@ReadOnly'] }, async ({ page }) => {
      test.setTimeout(240_000);
      await mintUiSession(page, CREDS);
      const blocked = await blockWrites(page);
      const p = await patientName(page, f.patientDbId);
      console.log(`#4974 ${f.label}: patient "${p.name}" number ${p.number}`);
      await pickPatient(page, p.name);
      const read = await readStep2(page);
      console.log(`#4974 ${f.label}: Hono="${read.hono}" VO-Status="${read.voStatus}" warning=${read.warning}`);
      expect(blocked, 'a write was attempted').toEqual([]);
      expect(read.hono, 'Hono Status').toBe(f.hono);
      expect(read.voStatus, 'VO-Status preset').toBe(f.status);
      expect(read.warning, 'Hono not signed warning').toBe(f.warning);
    });
  }
});
