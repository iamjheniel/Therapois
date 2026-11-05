import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * RC 3.16 #3996 (PR #4008; the wiring shipped with #3959) — with something typed, closing "Doku erfassen"
 * asks "Eingabe verwerfen?" first; with nothing typed it closes at once.
 *
 * WHY THE WEB CAN TEST A TABLET-BACK-KEY TICKET: in the served bundle the dialog mounts
 * `ModalShell({onClose: j})`, where `j = () => hasDocumentationEntry(values, initialValues) && !busy ? ask() : close()`,
 * and ModalShell passes that SAME `onClose` to the RN `<Modal onRequestClose>` (Android's hardware Back) and to
 * its web `keydown` "Escape" listener. So Escape on the web runs exactly the guard the Back key runs; what a
 * browser cannot reach is Android delivering the key and the keyboard eating the first press. Those are the
 * PM's emulator run (12 Oct).
 *
 * READ-ONLY: nothing is saved — every write the page could send is aborted in the browser. Fixtures are the
 * PM's (therapist Karsten Jahns): practice VOs 109300-1 / 109303-1, care-home VO 100201-1.
 */
const TITLE = 'Eingabe verwerfen?';
const MESSAGE = 'Ihre Eingabe wird verworfen. Möchten Sie fortfahren?';

async function setup(browser: any, api: APIRequestContext) {
  const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 } });
  const page: Page = await ctx.newPage();
  await new SaveRefreshPage(api, page).seedSession();
  const writes: string[] = [];
  // Every write is answered with a fake 422 on the CONTEXT — never a network abort, which the app would
  // retry and which can slip out at teardown (see sa.vo-line-counts.page.ts).
  await ctx.route('https://api.staging.therapios.de/**', (r) => {
    const q = r.request();
    if (!['GET', 'OPTIONS'].includes(q.method()) && !/\/auth$|token\/refresh/.test(q.url())) {
      writes.push(`${q.method()} ${q.url()}`);
      return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ 'hydra:description': 'QA: intercepted', violations: [] }) });
    }
    return r.fallback();
  });
  const b = new RunningVosBlock(page);
  await b.open('Karsten Jahns', 1440, 1000);
  return { page, b, doku: new DokuModalPage(page), writes, close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

async function select(page: Page, b: RunningVosBlock, search: string, vos: string[]) {
  await b.search(search);
  for (const vo of vos) {
    const rows = await b.rows();
    const i = rows.findIndex((r) => r.vo === vo);
    expect(i, `${vo} is on the board`).toBeGreaterThanOrEqual(0);
    await page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  }
  await expect(page.getByText(new RegExp(`^${vos.length} ausgewählt$`))).toBeVisible({ timeout: 15_000 });
}

const question = (page: Page) => page.getByText(TITLE, { exact: true });
/** Opens the dialog and lets it settle: Formik re-initialises once its data lands, which wipes anything typed earlier. */
async function openSettled(page: Page, doku: DokuModalPage) { await doku.open(); await doku.noteField().waitFor({ timeout: 15_000 }); await page.waitForTimeout(2500); }
async function type(doku: DokuModalPage, text: string, index = 0) { await doku.fillNote(text, index); await expect(doku.noteField(index)).toHaveValue(text); }
async function escape(page: Page) { await page.keyboard.press('Escape'); await page.waitForTimeout(1200); }

test.describe('#3996 closing "Doku erfassen" with typed input asks first', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  test.beforeAll(async ({ playwright }) => { api = await playwright.request.newContext(); });
  test.afterAll(async () => { await api?.dispose(); });

  test('AC1/AC2 — practice VO: nothing typed closes at once; a typed note asks; "Weiter bearbeiten" keeps it; "Verwerfen" closes and clears; "Behandlungsart" alone does not count; a ticked refusal does', {
    tag: ['@SuperAdmin', '@DokuBackDiscard3996', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { page, b, doku, writes, close } = await setup(browser, api);
    try {
      await select(page, b, '109300-1', ['109300-1']);
      // Nothing typed → closes at once.
      await openSettled(page, doku);
      await escape(page);
      await expect(doku.modal(), 'nothing typed: closes at once').toBeHidden({ timeout: 10_000 });
      expect(await question(page).count(), 'no question').toBe(0);
      console.log('[#3996] 109300-1, nothing typed: closed at once, no question');

      // Typed note → the question, dialog still behind it.
      await openSettled(page, doku);
      await type(doku, 'ft3996 web');
      await escape(page);
      await expect(question(page)).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(MESSAGE, { exact: true })).toBeVisible();
      await expect(page.getByText('Weiter bearbeiten', { exact: true })).toBeVisible();
      await expect(page.getByText('Verwerfen', { exact: true })).toBeVisible();
      expect(await doku.modal().count(), 'the dialog stays open behind the question').toBeGreaterThan(0);
      console.log(`[#3996] typed note: question "${TITLE}" / "${MESSAGE}" / Weiter bearbeiten · Verwerfen; dialog behind it`);
      // "Weiter bearbeiten" → back with the note intact.
      await page.getByText('Weiter bearbeiten', { exact: true }).click({ timeout: 10_000 });
      await expect(question(page)).toBeHidden({ timeout: 10_000 });
      await expect(doku.noteField()).toHaveValue('ft3996 web');
      console.log('[#3996] "Weiter bearbeiten": question gone, note still "ft3996 web"');
      // Again, then "Verwerfen" → closed; reopened → empty.
      await escape(page);
      await page.getByText('Verwerfen', { exact: true }).click({ timeout: 10_000 });
      await expect(doku.modal()).toBeHidden({ timeout: 10_000 });
      await openSettled(page, doku);
      await expect(doku.noteField()).toHaveValue('');
      console.log('[#3996] "Verwerfen": dialog closed; reopened, the note is empty');

      // Only the Behandlungsart switch → closes with no question (AC1 as corrected on 13 Oct).
      await doku.chooseBehandlungsart('Geplant');
      await escape(page);
      await expect(doku.modal(), '"Geplant" alone: closes with no question').toBeHidden({ timeout: 10_000 });
      expect(await question(page).count()).toBe(0);
      console.log('[#3996] "Geplant" only: closed, no question');

      // A ticked refusal box is a value entered → asks.
      await openSettled(page, doku);
      await doku.markRefused();
      await escape(page);
      await expect(question(page), 'refusal ticked: asks').toBeVisible({ timeout: 10_000 });
      console.log('[#3996] refusal box ticked: asks');
      await page.getByText('Verwerfen', { exact: true }).click({ timeout: 10_000 });
      await expect(doku.modal()).toBeHidden({ timeout: 10_000 });
      expect(writes.filter((w) => /activities/.test(w)), 'nothing documented').toEqual([]);
    } finally { await close(); }
  });

  test('AC3 — the same question in the care-home dialog and in "Doku erfassen (n)" with two or more VOs', {
    tag: ['@SuperAdmin', '@DokuBackDiscard3996', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { page, b, doku, writes, close } = await setup(browser, api);
    try {
      await select(page, b, '100201-1', ['100201-1']);
      await openSettled(page, doku);
      await type(doku, 'ft3996 care');
      await escape(page);
      await expect(question(page)).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(MESSAGE, { exact: true })).toBeVisible();
      console.log('[#3996] care-home VO 100201-1 (Potsdamer Bürgerstift), typed: asks the same question');
      await page.getByText('Verwerfen', { exact: true }).click({ timeout: 10_000 });
      await expect(doku.modal()).toBeHidden({ timeout: 10_000 });
      await page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 10_000 }).catch(() => {});

      await select(page, b, 'FT3935P4', ['109300-1', '109303-1']);
      await openSettled(page, doku);
      await expect(doku.modal()).toContainText('Doku erfassen (2)');
      await doku.expandAllEntries();
      await type(doku, 'ft3996 bulk', 0);
      await escape(page);
      await expect(question(page)).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(MESSAGE, { exact: true })).toBeVisible();
      await page.getByText('Weiter bearbeiten', { exact: true }).click({ timeout: 10_000 });
      await expect(doku.noteField(0)).toHaveValue('ft3996 bulk');
      console.log('[#3996] "Doku erfassen (2)", typed: asks; "Weiter bearbeiten" keeps the note');
      await escape(page);
      await page.getByText('Verwerfen', { exact: true }).click({ timeout: 10_000 });
      await expect(doku.modal()).toBeHidden({ timeout: 10_000 });
      // Empty bulk dialog closes at once.
      await openSettled(page, doku);
      await escape(page);
      await expect(doku.modal(), 'empty bulk dialog closes at once').toBeHidden({ timeout: 10_000 });
      console.log('[#3996] "Doku erfassen (2)", nothing typed: closes at once');
      expect(writes.filter((w) => /activities/.test(w)), 'nothing documented').toEqual([]);
    } finally { await close(); }
  });
});
