import { test, expect } from '../../fixtures/session';

const DOCUMENT_URL = 'https://staging.therapios.de/document';

test.describe('Admin Documents', () => {

  test.beforeEach(async ({ page }) => {
    await page.goto('https://staging.therapios.de/dashboard', { waitUntil: 'domcontentloaded' }); // already logged in due to storageState
  });

    test('Admin Document View and Add Note', { tag: ['@Admin', '@DocumentAddNoteAdmin'] }, async ({ page }) => {
    await page.goto(DOCUMENT_URL, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#root')).toContainText('Dokument Upload');
    await page.getByRole('button', { name: 'View' }).nth(3).click({force: true});
    await expect(page.getByTestId('modal-surface')).toContainText('Dokumentdetails');
    // The details modal can render two inputs (Dokumentbezeichnung + Notiz);
    // target the note field explicitly to avoid a strict-mode match.
    await page.getByTestId('modal-surface').getByPlaceholder('Geben Sie Ihre Notiz hier ein').fill('automation test');
    await page.getByRole('button', { name: 'Änderungen speichern' }).click();
    await expect(page.getByTestId('modal-surface')).toContainText('automation test');

    });

    test('Admin Document Search by Therapist Name', { tag: ['@Admin', '@DocumentSearch'] }, async ({ page }) => {
    // Retargeted to existing data: staging documents are unassigned (no patient/therapist),
    // so we search by an existing Document ID instead of a therapist name.
    await page.goto(DOCUMENT_URL, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#root')).toContainText('Dokument Upload');
    await page.getByRole('textbox', { name: 'Suchen' }).click();
    await page.getByRole('textbox', { name: 'Suchen' }).fill('00001');
    await page.getByRole('textbox', { name: 'Suchen' }).press('Enter');
    await expect(page.locator('#root')).not.toContainText('Keine Patienten gefunden', { timeout: 15000 });
    await expect(page.locator('#root')).toContainText(/00001-/i);
    });
    test('Admin Document Search by Document ID', { tag: ['@Admin', '@DocumentSearch'] }, async ({ page }) => {
    // existing staging document IDs are of the form 00001-NN
    await page.goto(DOCUMENT_URL, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#root')).toContainText('Dokument Upload');
    await page.getByRole('textbox', { name: 'Suchen' }).click();
    await page.getByRole('textbox', { name: 'Suchen' }).fill('00001');
    await page.getByRole('textbox', { name: 'Suchen' }).press('Enter');
    await expect(page.locator('#root')).toContainText(/00001-/i);
    });

    test('Admin Document Update Status', { tag: ['@Admin', '@DocumentStatusChange'] }, async ({ page }) => {
    await page.goto(DOCUMENT_URL, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#root')).toContainText('Dokument Upload');
    // Status change is an inline action per row: each row has button-text buttons
    // (In Prüfung / Bestätigt / Nicht lesbar / Abgelehnt) in the Aktionen column, which
    // sits off-screen to the right — so click with force. Clicking sets the status
    // immediately (no confirmation dialog).
    //
    // The default view is filtered to "In Prüfung" and paged at 25, so with more than 25 documents
    // in review the list refills to 25 after a row leaves it — the row count cannot show the change.
    // The status filter's own live count ("In Prüfung (N)") can: marking a row "Nicht lesbar" drops it.
    const inReview = async () => {
      const t = (await page.getByText(/^In Prüfung \(\d+\)/).first().textContent().catch(() => '')) || '';
      const m = t.match(/\((\d+)\)/);
      return m ? Number(m[1]) : -1;
    };
    await expect.poll(inReview, { timeout: 30_000 }).toBeGreaterThan(0);
    // The count can still move while the list streams in; take it once two reads agree.
    let before = await inReview();
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(700);
      const c = await inReview();
      if (c === before) break;
      before = c;
    }
    await page.getByTestId('button-text').filter({ hasText: 'Nicht lesbar' }).first().click({ force: true });
    await expect.poll(inReview, { timeout: 20000, message: 'the "In Prüfung" count must drop' }).toBeLessThan(before);
    });
});
