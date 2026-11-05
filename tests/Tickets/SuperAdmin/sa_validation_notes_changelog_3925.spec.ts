import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';

/**
 * RC 3.16 #3925 — the billing validation page gets the VO form's "Änderungsprotokoll" and "Notizen", and
 * the session breakdown shows each session's own therapist note instead of a fixed placeholder.
 *
 * Read-only except AC3, which adds ONE note on the PM's test VO 102916-2 from the validation page and
 * deletes it again from the VO form (the round trip the AC describes). Opening a validation page runs its
 * automatic checks, which only refreshes check results. Run as a regular Admin.
 */
const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;
const PLACEHOLDER = 'Notizen: Initialer Untersuchung, Mobilitätsübungen';

/** Texts of the open pop-up: the nearest ancestor of `title` that also holds `marker`. */
async function popupTexts(page: Page, title: string, marker: RegExp): Promise<string[]> {
  return page.evaluate(([t, m]) => {
    const re = new RegExp(m);
    const leaves = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0);
    // The LAST match: the pop-up's title is painted after (in a portal over) the page's own header button of the same name.
    const head = [...leaves].reverse().find((e) => (e.textContent || '').trim() === t);
    let box: Element | null = head ?? null;
    while (box && !re.test((box as HTMLElement).innerText || '')) box = box.parentElement;
    if (!box) return [];
    return [...box.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0)
      .map((e) => (e.textContent || '').trim()).filter(Boolean);
  }, [title, marker.source] as const);
}

/** Deletes a note from the open notes pop-up by its text: the card's bin ("Notiz löschen?"), then "Löschen". */
async function deleteNote(page: Page, text: string) {
  const card = page.locator('div').filter({ has: page.getByText(text, { exact: true }) }).filter({ has: page.getByLabel('Notiz löschen?') }).last();
  await card.getByLabel('Notiz löschen?').first().click({ timeout: 15_000 });
  await page.getByText('Löschen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
}

/** {@link popupTexts}, polled until two consecutive reads agree and the list has loaded past `min` leaves. */
async function stablePopup(page: Page, title: string, marker: RegExp, min: number): Promise<string[]> {
  let last = '';
  let got: string[] = [];
  await expect.poll(async () => {
    got = await popupTexts(page, title, marker);
    const key = JSON.stringify(got);
    const ok = got.length >= min && key === last;
    last = key;
    return ok;
  }, { timeout: 60_000, intervals: [2_000] }).toBe(true);
  return got;
}

/** Painted "Notiz: …" lines after expanding every session row of the visible treatment table. */
async function sessionNotes(page: Page, dates: string[], maxX = 600, scope?: ReturnType<Page['locator']>): Promise<string[]> {
  for (const d of dates) {
    const cells = (scope ?? page.locator('body')).getByText(d, { exact: true });
    const n = await cells.count();
    for (let i = 0; i < n; i++) {
      const b = await cells.nth(i).boundingBox();
      if (b && b.x < maxX) { await cells.nth(i).click({ timeout: 15_000 }); break; }
    }
    await page.waitForTimeout(2_000);
  }
  return page.evaluate(() => [...document.querySelectorAll('body *')]
    .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0)
    .map((e) => (e.textContent || '').trim()).filter((t) => /^Notiz(en)?: /.test(t)));
}

test.describe('#3925 change log and notes on the validation page; session notes in the breakdown', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  let H: Record<string, string>;
  const get = async (p: string) => (await api.get(`${API}${p}`, { headers: H, timeout: 120_000 })).json();
  const voId = async (n: string) => (await get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0].id;
  const sessions = async (id: number) => ((await get(`/activities?prescription[]=${id}&itemsPerPage=100`)).member ?? [])
    .map((a: any) => ({ date: `${String(a.date).slice(8, 10)}.${String(a.date).slice(5, 7)}.${String(a.date).slice(0, 4)}`, notes: (a.notes ?? '').trim() }));

  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    const r = await api.post(`${API}/auth`, { headers: { 'Content-Type': 'application/json' }, data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } });
    H = { Authorization: `Bearer ${(await r.json()).token}`, Accept: 'application/ld+json' };
  });
  test.afterAll(async () => { await api?.dispose(); });

  /**
   * A fresh signed-in page. Each one gets its own session: on a long run several navigations in one tab
   * eventually land on the login form (the refresh token is single-use, #3460), so every screen this file
   * visits after the first is opened in a new context.
   */
  async function freshPage(browser: any, height = 900): Promise<Page> {
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height } });
    const p = await ctx.newPage();
    await new SaveRefreshPage(api, p).seedSession(ADMIN);
    return p;
  }
  async function openValidation(page: Page, id: number) {
    await page.goto(`/billing/validate/${id}`, { waitUntil: 'domcontentloaded' });
    await page.getByText('VO Slip').first().waitFor({ timeout: 180_000 });
    await page.waitForTimeout(2_000);
  }
  async function openForm(page: Page, id: number) {
    await page.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 180_000 });
    await page.waitForTimeout(2_000);
  }
  async function formMenu(page: Page, entry: 'Notizen' | 'Behandlungsverlauf') {
    await page.getByRole('button', { name: 'Weitere Aktionen' }).first().click({ timeout: 30_000 });
    await page.getByText(entry, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    await page.waitForTimeout(3_000);
  }
  async function close(page: Page) {
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 5_000 }).catch(() => page.keyboard.press('Escape'));
    await page.waitForTimeout(1_000);
  }

  test('AC1/AC2 — the header offers "Änderungsprotokoll" and "Notizen", and both pop-ups show what the VO form shows', {
    tag: ['@SuperAdmin', '@ValidationNotes3925', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(500_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await new SaveRefreshPage(api, page).seedSession(ADMIN);
    const id = await voId('9560-1');
    await openValidation(page, id);
    const header = await page.evaluate(() => [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && e.getBoundingClientRect().top < 220 && e.getBoundingClientRect().height > 0).map((e) => (e.textContent || '').trim()).filter(Boolean));
    console.log(`[#3925] validation page header: ${JSON.stringify(header.slice(-6))}`);
    expect(header).toContain('Änderungsprotokoll');
    expect(header).toContain('Notizen');

    await page.getByText('Notizen', { exact: true }).first().click({ timeout: 20_000 });
    const vNotes = await stablePopup(page, 'Notiz hinzufügen', /Notizverlauf/, 20);
    await close(page);
    await page.getByText('Änderungsprotokoll', { exact: true }).first().click({ timeout: 20_000 });
    const vLog = await stablePopup(page, 'Änderungsprotokoll', /Diese VO/, 50);
    await page.keyboard.press('Escape');

    await openForm(page, id);
    await formMenu(page, 'Notizen');
    const fNotes = await stablePopup(page, 'Notiz hinzufügen', /Notizverlauf/, 20);
    await close(page);
    await page.getByRole('button', { name: 'Änderungsprotokoll' }).first().click({ timeout: 20_000 });
    const fLog = await stablePopup(page, 'Änderungsprotokoll', /Diese VO/, 50);
    console.log(`[#3925] Notizen: validation ${vNotes.length} leaves, form ${fNotes.length}; identical ${JSON.stringify(vNotes) === JSON.stringify(fNotes)}; first ${JSON.stringify(vNotes.slice(0, 6))}`);
    console.log(`[#3925] Änderungsprotokoll: validation ${vLog.length} leaves, form ${fLog.length}; identical ${JSON.stringify(vLog) === JSON.stringify(fLog)}; tabs ${JSON.stringify(vLog.filter((t) => /^(Diese VO|Patient|Alles)/.test(t)).slice(0, 6))}`);
    expect(vNotes.length).toBeGreaterThan(5);
    expect(vNotes).toContain('Notizverlauf');
    expect(vNotes).toEqual(fNotes);
    expect(vLog.length).toBeGreaterThan(5);
    if (JSON.stringify(vLog) !== JSON.stringify(fLog)) {
      console.log(`[#3925]   only on validation: ${JSON.stringify(vLog.filter((x) => !fLog.includes(x)).slice(0, 12))}`);
      console.log(`[#3925]   only on VO form: ${JSON.stringify(fLog.filter((x) => !vLog.includes(x)).slice(0, 12))}`);
    }
    expect(vLog).toEqual(fLog);
  });

  test('AC3 — a note added on the validation page shows on the VO form; deleted on the VO form, it is gone from the validation page', {
    tag: ['@SuperAdmin', '@ValidationNotes3925', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const id = await voId('102916-2');
    const text = `QA #3925 ${new Date().toISOString().slice(0, 19)}`;

    const p1 = await freshPage(browser);
    await openValidation(p1, id);
    await p1.getByText('Notizen', { exact: true }).first().click({ timeout: 20_000 });
    await p1.getByPlaceholder(/^Notiz hier eingeben/).first().fill(text, { timeout: 30_000 });
    const saved = p1.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('api.staging') && !/token|auth|check-/.test(r.url()), { timeout: 60_000 });
    await p1.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    const res = await saved;
    console.log(`[#3925] save: POST ${res.url().replace(/^https:\/\/[^/]+/, '')} -> ${res.status()}`);
    expect(res.ok()).toBe(true);
    // Listed in "Notizverlauf" — a painted leaf, not the text still sitting in the input box.
    await expect.poll(() => p1.evaluate((t) => [...document.querySelectorAll('body *')].some((e) => e.childElementCount === 0 && e.tagName !== 'TEXTAREA' && (e.textContent || '').trim() === t), text), { timeout: 30_000, message: 'listed at once on the validation page' }).toBe(true);
    await p1.context().close();

    const p2 = await freshPage(browser);
    await openForm(p2, id);
    await formMenu(p2, 'Notizen');
    await expect(p2.getByText(text, { exact: true }).first(), 'the VO form sees the note').toBeVisible({ timeout: 30_000 });
    await deleteNote(p2, text);
    await expect(p2.getByText(text, { exact: true })).toHaveCount(0, { timeout: 30_000 });
    await p2.context().close();

    const p3 = await freshPage(browser);
    await openValidation(p3, id);
    await p3.getByText('Notizen', { exact: true }).first().click({ timeout: 20_000 });
    const after = await stablePopup(p3, 'Notiz hinzufügen', /Notizverlauf/, 8);
    console.log(`[#3925] "${text}": added on the validation page, seen on the VO form, deleted there; the validation page now lists it: ${after.includes(text)} (${after.length} items)`);
    expect(after).not.toContain(text);
    await p3.context().close();
  });

  test('AC4/AC5 — the breakdown shows each session\'s own note (none when it has none) and never the fixed placeholder, on both views', {
    tag: ['@SuperAdmin', '@ValidationNotes3925', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    for (const vo of ['102916-2', '9966097-1']) {
      let page = await freshPage(browser, 2400);
      const id = await voId(vo);
      const s = await sessions(id);
      const want = s.filter((x) => x.notes).map((x) => `Notiz: ${x.notes}`).sort();
      await openValidation(page, id);
      const onPage = (await sessionNotes(page, s.map((x) => x.date))).sort();
      const placeholder = await page.getByText(PLACEHOLDER).count();
      console.log(`[#3925] ${vo} validation page: sessions ${s.map((x) => `${x.date}:${x.notes ? 'note' : 'none'}`).join(', ')} | painted ${onPage.length} note lines, placeholder ${placeholder}`);
      expect(onPage).toEqual(want);
      expect(placeholder).toBe(0);

      await page.context().close();
      page = await freshPage(browser, 2400);
      await openForm(page, id);
      await formMenu(page, 'Behandlungsverlauf');
      // Scope to the pop-up: the form behind it paints the same dates ("Erste Aktivität 06.10.2026"), and a
      // click there lands on a covered element and waits forever (actionTimeout is 0).
      const popup = page.locator('div').filter({ has: page.getByText(/^Behandlungsverlauf — /) }).filter({ has: page.getByText('Gesamt VO Wert:') }).last();
      await expect(popup).toBeVisible({ timeout: 30_000 });
      const inPopup = (await sessionNotes(page, s.map((x) => x.date), 10_000, popup)).sort();
      const placeholder2 = await page.getByText(PLACEHOLDER).count();
      console.log(`[#3925] ${vo} VO form "Behandlungsverlauf": painted ${inPopup.length} note lines, placeholder ${placeholder2}`);
      expect(inPopup).toEqual(want);
      expect(placeholder2).toBe(0);
      await page.context().close();
    }
  });
});
