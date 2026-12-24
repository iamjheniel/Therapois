import { test, expect, type Page } from '../../fixtures/session';

/**
 * Issue therapios/monorepo#4974 — VO erstellen: the form shows the PKV patient's real fee-agreement
 * status and the VO-status the save will give. READ-ONLY: the create form is filled to step 2 and
 * read, never saved. Every write request is answered 418 in the browser; only GETs, search and the
 * form's own compute POSTs pass.
 */

const READ_ONLY_OK = /\/auth$|\/token\/refresh$|search|duplicate-check|insurance-number-check|preview|detect-lhb-bvb|check-creation-validation/;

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

/** The rule from the ticket, criterion 1. */
function expectedFor(hono: string) {
  if (hono === 'Unterzeichnet' || hono === 'Unterzeichnet (Migriert)') return { status: 'Aktiv', warning: false };
  return { status: 'Zur Prüfung', warning: true };
}

async function openCreateForPatient(page: Page, patientNumber: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.getByText('VO erstellen', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.getByText('Patient suchen...', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  const box = page.locator('input').filter({ visible: true }).first();
  await box.fill(patientNumber);
  // The dropdown lists the match with its ID; click the row that carries this number.
  const option = page.getByText(new RegExp(`(^|\\D)${patientNumber}(\\D|$)`)).filter({ visible: true }).last();
  await option.waitFor({ timeout: 30_000 });
  await option.click({ force: true });
  await page.getByText('Weiter', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
  await page.waitForTimeout(3000);
}

async function readStep2(page: Page): Promise<{ hono: string | null; voStatus: string | null; warning: boolean }> {
  const hono = await page.locator('[aria-label^="Hono Status"], [data-testid*="hono"]').first().innerText({ timeout: 15_000 }).catch(() => null);
  const body = await page.locator('body').innerText();
  const honoText = body.match(/Hono Status\s*\n?\s*([^\n]+)/)?.[1]?.trim() ?? hono;
  const voStatus = body.match(/VO-Status\s*\n?\s*([^\n]+)/)?.[1]?.trim() ?? null;
  const warning = /Hono nicht unterschrieben/.test(body);
  return { hono: honoText ?? null, voStatus, warning };
}

const FIXTURES: Array<{ patient: string; label: string }> = [
  { patient: '101857', label: 'signed (ticket: Unterzeichnet)' },
  { patient: '101859', label: 'signed in ER Flow' },
  { patient: '101858', label: 'created, not sent (ticket: Nicht gesendet)' },
];

test.describe('VO erstellen Hono status #4974 (read-only)', () => {
  test.describe.configure({ mode: 'serial' });

  for (const f of FIXTURES) {
    test(`AC1 criterion row for patient ${f.patient} — ${f.label}`, { tag: ['@SuperAdmin', '@CreateVoHono4974', '@ReadOnly'] }, async ({ page }) => {
      test.setTimeout(240_000);
      const blocked = await blockWrites(page);
      await openCreateForPatient(page, f.patient);
      const read = await readStep2(page);
      console.log(`#4974 patient ${f.patient}: Hono="${read.hono}" VO-Status="${read.voStatus}" warning=${read.warning} blocked=${blocked.length}`);
      expect(blocked, 'a write was attempted').toEqual([]);
      expect(read.hono, 'Hono Status was not read').toBeTruthy();
      const want = expectedFor(read.hono as string);
      expect(read.voStatus, 'VO-Status preset').toBe(want.status);
      expect(read.warning, 'Hono not signed warning').toBe(want.warning);
    });
  }
});
