import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { mintUiSession, apiBearerToken, API_BASE } from '../../../Pages/util/api-token';
import { AppPage } from '../../../Pages/base/app.page';

/**
 * Issue therapios/monorepo#4943 — admin edit forms save only the changed fields.
 * WRITES to a QA test entry: Einrichtung "FT4943 Einrichtung Vier von B" (ER-1001, id 289).
 * The original name and status are restored in `finally`.
 *
 * Race: session A opens the edit form and leaves it open; session B changes the NAME and saves;
 * A then changes the STATUS and saves. Per the ticket, the entry must keep B's name AND A's status.
 */

const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const ER_ID = 289;
const ER_PATH = `/ech/${ER_ID}/edit`;

async function openEdit(page: Page) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await new AppPage(page).navTo(/^ER$/);
  await page.waitForTimeout(3000);
  await page.goto(ER_PATH, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('ech-field-name')).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => page.getByTestId('ech-field-name').inputValue(), { timeout: 60_000 }).not.toBe('');
}

async function readApi(page: Page) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.get(`${API_BASE}/elderly_care_homes/${ER_ID}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' },
  });
  const d = await res.json();
  return { name: d.name as string, status: d.status as boolean };
}

async function patchApi(page: Page, body: Record<string, unknown>) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.patch(`${API_BASE}/elderly_care_homes/${ER_ID}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' },
    data: body,
  });
  return res.status();
}

test.describe('Admin edit forms partial save #4943 — Einrichtung (writes to QA entry)', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 row 1: a stale Einrichtung form keeps the other session\'s name and writes only its own status',
    { tag: ['@SuperAdmin', '@PartialSave4943', '@Mutating'] },
    async ({ browser }) => {
      test.setTimeout(420_000);
      const ctxA: BrowserContext = await browser.newContext();
      const ctxB: BrowserContext = await browser.newContext();
      const a = await ctxA.newPage();
      const b = await ctxB.newPage();
      await mintUiSession(a, CREDS);
      await mintUiSession(b, CREDS);

      const before = await readApi(a);
      console.log('#4943 before:', JSON.stringify(before));
      const nameB = `FT4943 Name von B ${Date.now().toString().slice(-6)}`;
      const otherStatus = !before.status; // boolean on the API
      const otherLabel = otherStatus ? 'Aktiv' : 'Inaktiv';

      // A opens the form and leaves it open.
      await openEdit(a);
      // Capture A's save request body.
      const sent: Array<Record<string, unknown>> = [];
      a.on('request', (r) => {
        if (r.method() === 'PATCH' && r.url().includes(`/elderly_care_homes/${ER_ID}`)) {
          try { sent.push(JSON.parse(r.postData() ?? '{}')); } catch { sent.push({ raw: true }); }
        }
      });

      try {
        // B changes the name and saves.
        await openEdit(b);
        await b.getByTestId('ech-field-name').fill(nameB);
        const bSave = b.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/elderly_care_homes/${ER_ID}`), { timeout: 60_000 });
        await b.getByTestId('ech-save').click({ force: true, timeout: 30_000 });
        console.log('#4943 B save HTTP', (await bSave).status());
        await expect.poll(async () => (await readApi(b)).name, { timeout: 60_000 }).toBe(nameB);

        // A changes the status (A still holds the old name in its open form) and saves.
        await a.getByTestId('ech-field-status').getByRole('radio', { name: otherLabel, exact: true }).click({ force: true, timeout: 30_000 });
        const aSave = a.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/elderly_care_homes/${ER_ID}`), { timeout: 60_000 });
        await a.getByTestId('ech-save').click({ force: true, timeout: 30_000 });
        console.log('#4943 A save HTTP', (await aSave).status());
        await a.waitForTimeout(2000);

        const sentKeys = sent.map((b) => Object.keys(b).sort());
        const after = await readApi(b);
        console.log('#4943 A sent keys:', JSON.stringify(sentKeys));
        console.log('#4943 after:', JSON.stringify(after), 'expected name', nameB, 'status', otherStatus);

        // Criterion 1: B's name survives A's save, and A's status is saved.
        expect(after.name, "B's name was overwritten by A's stale form").toBe(nameB);
        expect(after.status, "A's status change was not saved").toBe(otherStatus);
        // The request itself carries only the changed field (the ticket's stated fix).
        const lastKeys = sentKeys[sentKeys.length - 1] ?? [];
        expect(lastKeys, 'A\'s save sent fields it did not change').not.toContain('name');
      } finally {
        // Restore the QA entry.
        const status = await patchApi(b, { name: before.name, status: before.status });
        console.log('#4943 restore HTTP', status, 'name:', before.name, 'status:', before.status);
        await ctxA.close();
        await ctxB.close();
      }
    });
});
