import { test, expect, type Page } from '../../fixtures/session';
import { mintUiSession, apiBearerToken, API_BASE } from '../../../Pages/util/api-token';
import { AppPage } from '../../../Pages/base/app.page';

/**
 * Issue therapios/monorepo#4945 — CRM: a VO deleted meanwhile is named in the bulk message.
 * WRITES to FT 4977 Praxis (practice 150) test VOs in the Bestellung tab:
 *   - the deletion "in another session" is done through the API (the same backend call as "VO löschen",
 *     PATCH /prescriptions/{id}/delete), and every deleted VO is restored in `finally`;
 *   - the message is read from the selection-bar action in session A.
 * Notes added by the test stay on the surviving VOs (test data; the ticket's own QA does the same).
 */

const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };

async function vosByNumber(page: Page, numbers: string[]) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const out: Record<string, { id: number }> = {};
  for (const n of numbers) {
    const res = await page.request.get(`${API_BASE}/prescriptions?exact%5BprescriptionId%5D=${encodeURIComponent(n)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
    const d = (await res.json()) as any;
    const items: any[] = Array.isArray(d) ? d : d.member ?? [];
    if (items[0]) out[n] = { id: items[0].id };
  }
  return out;
}
async function deleteVo(page: Page, id: number) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.patch(`${API_BASE}/prescriptions/${id}/delete`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' },
    data: { reason: 'duplicate', parentChoice: 'unchanged' },
  });
  return res.status();
}
/** Restores a VO. A VO that was a follow-up keeps its parent ('keep'); one with no parent is restored standalone. */
async function restoreVo(page: Page, id: number) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const pre = (await (await page.request.get(`${API_BASE}/prescriptions/${id}/restore-preflight`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } })).json()) as any;
  const choice = pre?.previousParent ? 'keep' : 'standalone';
  const res = await page.request.patch(`${API_BASE}/prescriptions/${id}/restore`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' },
    data: { parentChoice: choice },
  });
  return res.status();
}

async function openBestellung(page: Page) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await new AppPage(page).navTo(/CRM/);
  await page.waitForTimeout(3000);
  await page.getByTestId('board-tab-count-all').filter({ visible: true }).first().click({ force: true, timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(2500);
  await page.locator('input').filter({ visible: true }).first().fill('FT 4977', { timeout: 30_000 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(4000);
  await page.getByTestId('v2-rail-cell-name').filter({ hasText: 'FT 4977' }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(4000);
  await page.getByText('Bestellung', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
  await page.waitForTimeout(4000);
}

test.describe('CRM deleted VO message #4945 (writes to FT 4977 test VOs)', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 row "Notiz hinzufügen": two of three ticked VOs deleted meanwhile are named', { tag: ['@SuperAdmin', '@CrmDeleted4945', '@Mutating'] }, async ({ browser }) => {
    test.setTimeout(420_000);
    const ctxA = await browser.newContext();
    const a = await ctxA.newPage();
    await mintUiSession(a, CREDS);
    const numbers = ['246-1', '247-1', '248-1'];
    const deleted: number[] = [];
    try {
      const ids = await vosByNumber(a, numbers);
      await openBestellung(a);
      for (const n of numbers) await a.getByRole('checkbox', { name: `VO ${n} auswählen` }).check({ force: true, timeout: 30_000 }).catch(async () => {
        await a.getByLabel(`VO ${n} auswählen`).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      });
      // Session B deletes 246-1 and 247-1 meanwhile.
      for (const n of ['246-1', '247-1']) {
        const st = await deleteVo(a, ids[n].id);
        console.log('#4945 deleted', n, 'HTTP', st);
        if (st === 200 || st === 204) deleted.push(ids[n].id);
      }
      await a.waitForTimeout(2000);
      await a.getByText('Notiz hinzufügen', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(1500);
      const box = a.locator('textarea').filter({ visible: true }).first();
      await box.fill('QA4945 Notiz', { timeout: 30_000 });
      await a.getByText('Notiz speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(3000);
      const msg = await a.locator('body').innerText();
      const hit = msg.match(/[^\n]*übersprungen[^\n]*/);
      console.log('#4945 message:', JSON.stringify(hit?.[0] ?? 'NONE'));
      expect(hit?.[0] ?? '', 'the message names the skipped VO numbers').toMatch(/246-1/);
      expect(hit?.[0] ?? '', 'the message names the second skipped VO').toMatch(/247-1/);
    } finally {
      for (const id of deleted) console.log('#4945 restore', id, await restoreVo(a, id));
      await ctxA.close();
    }
  });

  test('AC2: a selection with no deleted VO shows today\'s message, with no VO numbers', { tag: ['@SuperAdmin', '@CrmDeleted4945', '@Mutating'] }, async ({ browser }) => {
    test.setTimeout(420_000);
    const ctxA = await browser.newContext();
    const a = await ctxA.newPage();
    await mintUiSession(a, CREDS);
    try {
      await openBestellung(a);
      for (const n of ['240-1', '241-1']) await a.getByLabel(`VO ${n} auswählen`).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.getByText('Notiz hinzufügen', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(1500);
      await a.locator('textarea').filter({ visible: true }).first().fill('QA4945 Notiz AC2', { timeout: 30_000 });
      await a.getByText('Notiz speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(3000);
      const body = await a.locator('body').innerText();
      const hit = body.match(/[^\n]*Notiz zu[^\n]*/);
      console.log('#4945 AC2 message:', JSON.stringify(hit?.[0] ?? 'NONE'));
      expect(hit?.[0] ?? '', 'success message is shown').toMatch(/Notiz zu 2 VOs? hinzugefügt/);
      expect(hit?.[0] ?? '', 'no VO numbers in the message').not.toMatch(/\d{3,}-\d/);
    } finally {
      await ctxA.close();
    }
  });

  test('AC3 row "Validiert" without a note: a VO deleted meanwhile gets the "deleted" message and leaves the list', { tag: ['@SuperAdmin', '@CrmDeleted4945', '@Mutating'] }, async ({ browser }) => {
    test.setTimeout(420_000);
    const ctxA = await browser.newContext();
    const a = await ctxA.newPage();
    await mintUiSession(a, CREDS);
    let deletedId: number | null = null;
    try {
      await a.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await new AppPage(a).navTo(/CRM/);
      await a.waitForTimeout(3000);
      await a.getByTestId('board-tab-count-all').filter({ visible: true }).first().click({ force: true, timeout: 30_000 }).catch(() => {});
      await a.waitForTimeout(2500);
      await a.locator('input').filter({ visible: true }).first().fill('FT 4977', { timeout: 30_000 });
      await a.keyboard.press('Enter');
      await a.waitForTimeout(4000);
      await a.getByTestId('v2-rail-cell-name').filter({ hasText: 'FT 4977' }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
      await a.waitForTimeout(4000);
      await a.getByText('Zur Korrektur', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(6000);
      const btnLabels = await a.locator('[aria-label^="Validiert · VO "]').evaluateAll((els) => els.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => e.getAttribute('aria-label')!));
      console.log('#4945 AC3 Validiert buttons:', JSON.stringify(btnLabels));
      const target = btnLabels[0];
      if (!target) throw new Error('no Validiert button on the Zur Korrektur tab');
      const vo = target.replace('Validiert · VO ', '').trim();
      const ids = await vosByNumber(a, [vo]);
      deletedId = ids[vo].id;
      await a.getByLabel(target).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(1500);
      // Session B deletes that VO before A confirms.
      const st = await deleteVo(a, deletedId);
      console.log('#4945 AC3 deleted', vo, 'HTTP', st);
      await a.getByText('Als validiert markieren', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      await a.waitForTimeout(3000);
      const body = await a.locator('body').innerText();
      const hit = body.match(/[^\n]*(inzwischen gelöscht|konnte nicht validiert)[^\n]*/);
      console.log('#4945 AC3 message:', JSON.stringify(hit?.[0] ?? 'NONE'));
      expect(hit?.[0] ?? '', 'the deleted-meanwhile message is shown').toMatch(/inzwischen gelöscht/);
      expect(hit?.[0] ?? '', 'the generic could-not-validate message is not shown').not.toMatch(/konnte nicht validiert/);
    } finally {
      if (deletedId) console.log('#4945 AC3 restore', deletedId, await restoreVo(a, deletedId));
      await ctxA.close();
    }
  });
});
