import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4148 — the treatment history ("Dokumentation (Behandlungsverlauf)") shows the server's current list, or
 * the saved list under a last-updated line, or the "Behandlungen konnten nicht geladen werden" panel; never a
 * silent old list and never the empty text for a VO that has sessions.
 *
 * WEB T Board as the therapist (Jhenqa Test), the place every other one shares the dialog with; the tablet, the
 * Admin Board, CRM, the VO form and the billing page are the PM's runs. READ-ONLY: every failure is produced in
 * the browser (`page.route` 500 / held, `setOffline`), fresh data is proven by rewriting the history read's answer
 * in the browser, and AC2's 59 / 60+ minute lines by moving the browser's clock (`page.clock`).
 *
 * The history read is `GET /activities?pagination=false&order[date]=asc&prescription=<id>`; it opens from the row's
 * session counter ("6 / 10").
 */

const API = 'https://api.staging.therapios.de';
const HIST = /\/activities\?.*prescription=/;
const WITH = '905302-2'; // 6 sessions, Joy Himonglatest
const OTHER = '892205-2'; // 8 sessions, never opened in a fresh browser
const NONE = '965005-2'; // 0 sessions
const TITLE = 'Dokumentation (Behandlungsverlauf)';
const PANEL = 'Behandlungen konnten nicht geladen werden';
const EMPTY = 'Noch keine Dokumentation vorhanden.';

async function boardAs(browser: Browser, clock = false) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  if (clock) await page.clock.install();
  const auth = await page.request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.therapist.email, password: STAGING_CREDENTIALS.therapist.password }, timeout: 60_000 });
  expect(auth.status()).toBe(200);
  await seedRefreshToken(page, (await auth.json()).refresh_token, { once: true });
  const reads: string[] = [];
  page.on('request', (r) => { if (HIST.test(r.url())) reads.push(r.url()); });
  await page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
  await page.getByText(/Stand von vor \d+ Min/).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  return { ctx, page, reads };
}
/** The open dialog's text, joined by " | " (it is a portal outside the board). */
const dialog = (page: Page) => page.evaluate((title) => {
  const t = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === title);
  if (!t) return '';
  let n = t as HTMLElement;
  while (n.parentElement && (n.innerText || '').length < 200 && n.parentElement !== document.body) n = n.parentElement;
  for (let i = 0; i < 3 && n.parentElement && n.parentElement !== document.body; i++) n = n.parentElement;
  return (n.innerText || '').replace(/\n+/g, ' | ');
}, TITLE);
async function openHistory(page: Page, vo: string) {
  const box = page.getByPlaceholder(/Patient, VO Nr/).first();
  await box.fill('');
  await box.fill(vo);
  await box.press('Enter');
  await expect(page.getByText(vo, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_500);
  await page.getByText(/^\d+ \/ \d+$/).filter({ visible: true }).first().click({ timeout: 15_000 });
  await page.getByText(TITLE).first().waitFor({ timeout: 30_000 });
}
const closeHistory = async (page: Page) => { await page.keyboard.press('Escape'); await expect(page.getByText(TITLE)).toHaveCount(0, { timeout: 10_000 }); };
const sessionDates = (text: string) => (text.match(/\b\d{2}\.\d{2}\.2026\b/g) ?? []).length;

test.describe('#4148 the treatment history shows the current list, or the saved list with its last-updated time (web T Board)', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 rows 1–3 + AC3 — every open asks the server; an answer shows the list (or the empty text) with no line; a failed read shows the saved list under "Stand von vor 0 Min"; nothing saved → the panel, and retry brings the list', {
    tag: ['@SuperAdmin', '@HistoryFreshOrDated4148', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { ctx, page, reads } = await boardAs(browser);

    await openHistory(page, WITH);
    await expect.poll(async () => sessionDates(await dialog(page)), { timeout: 30_000 }).toBeGreaterThanOrEqual(6);
    let text = await dialog(page);
    console.log(`  ${WITH} online: ${sessionDates(text)} dates, line ${/Stand /.test(text)}`);
    expect(text).not.toMatch(/Stand (von vor|:)/);
    await closeHistory(page);
    const n1 = reads.length;
    await openHistory(page, WITH);
    await expect.poll(() => reads.length, { timeout: 15_000 }).toBeGreaterThan(n1);
    console.log(`  re-open within seconds sent another read (${n1} → ${reads.length})`);
    await closeHistory(page);

    await openHistory(page, NONE);
    await expect.poll(() => dialog(page), { timeout: 30_000 }).toContain(EMPTY);
    expect(await dialog(page)).not.toMatch(/Stand (von vor|:)/);
    await closeHistory(page);

    // Saved list + a read that fails.
    await page.route(HIST, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
    await openHistory(page, WITH);
    await expect.poll(() => dialog(page), { timeout: 30_000 }).toMatch(/Stand von vor 0 Min/);
    text = await dialog(page);
    console.log(`  ${WITH} saved + 500: line ${text.match(/Stand von vor \d+ Min/)?.[0]}, ${sessionDates(text)} dates, panel ${text.includes(PANEL)}`);
    expect(sessionDates(text), 'the saved sessions show').toBeGreaterThanOrEqual(6);
    expect(text).not.toContain(PANEL);
    expect(text).not.toContain(EMPTY);
    await closeHistory(page);

    // Nothing saved + a read that fails → the panel; retry with the cause gone → the list (AC3).
    await openHistory(page, OTHER);
    await expect.poll(() => dialog(page), { timeout: 60_000 }).toContain(PANEL);
    text = await dialog(page);
    expect(text).toContain('Bitte versuche es erneut.');
    expect(text).not.toContain(EMPTY);
    await page.screenshot({ path: test.info().outputPath('panel.png') });
    await page.unroute(HIST);
    await page.getByText('Erneut versuchen', { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
    await expect.poll(async () => sessionDates(await dialog(page)), { timeout: 30_000 }).toBeGreaterThanOrEqual(8);
    expect(await dialog(page)).not.toContain(PANEL);
    console.log(`  ${OTHER}: panel, then retry → the list, without closing the history`);
    await closeHistory(page);
    await ctx.close();
  });

  test('AC1 loading row — while the read is held, the saved list shows under the line; when the answer lands it replaces the list and the line goes', {
    tag: ['@SuperAdmin', '@HistoryFreshOrDated4148', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page } = await boardAs(browser);
    await openHistory(page, WITH);
    await expect.poll(async () => sessionDates(await dialog(page)), { timeout: 30_000 }).toBeGreaterThanOrEqual(6);
    await closeHistory(page);
    // Hold the next read 4 s and rewrite its answer (one session note gets a marker). Not longer: the app
    // gives a history read up after ~9 s (net::ERR_ABORTED) and retries, so an answer held past that never lands.
    await page.route(HIST, async (r) => {
      await new Promise((z) => setTimeout(z, 4_000));
      const res = await r.fetch();
      const body = (await res.text()).replace(/"notes":"[^"]*"/, '"notes":"QA4148 frisch"');
      await r.fulfill({ response: res, body });
    });
    const t0 = Date.now();
    const fate: string[] = [];
    page.on('requestfinished', (r) => { if (HIST.test(r.url())) fate.push(`finished ${Date.now() - t0} ms`); });
    page.on('requestfailed', (r) => { if (HIST.test(r.url())) fate.push(`failed ${Date.now() - t0} ms: ${r.failure()?.errorText}`); });
    await openHistory(page, WITH);
    await expect.poll(() => dialog(page), { timeout: 5_000 }).toMatch(/Stand von vor 0 Min/);
    console.log(`  held read: saved list under "${(await dialog(page)).match(/Stand von vor \d+ Min/)?.[0]}"`);
    const landed = await expect.poll(() => dialog(page), { timeout: 30_000 }).toContain('QA4148 frisch').then(() => true, () => false);
    console.log(`  the held read: ${fate.join('; ') || 'no finish/fail event'}; marker painted ${landed}; dialog now: ${(await dialog(page)).slice(0, 260)}`);
    expect(landed, 'the late answer replaces the saved list').toBe(true);
    expect(await dialog(page), 'the line goes with the answer').not.toMatch(/Stand (von vor|:)/);
    await ctx.close();
  });

  test('AC1 offline rows + AC4 — offline, a history opened before shows its saved list under the line; one never opened shows the panel at once', {
    tag: ['@SuperAdmin', '@HistoryFreshOrDated4148', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page } = await boardAs(browser);
    await openHistory(page, WITH);
    await expect.poll(async () => sessionDates(await dialog(page)), { timeout: 30_000 }).toBeGreaterThanOrEqual(6);
    await closeHistory(page);
    await ctx.setOffline(true);
    await expect(page.getByText('Keine Verbindung').first()).toBeVisible({ timeout: 30_000 });
    await openHistory(page, WITH);
    await expect.poll(() => dialog(page), { timeout: 10_000 }).toMatch(/Stand von vor \d+ Min/);
    expect(sessionDates(await dialog(page))).toBeGreaterThanOrEqual(6);
    await closeHistory(page);
    const t0 = Date.now();
    await openHistory(page, OTHER);
    await expect.poll(() => dialog(page), { timeout: 10_000 }).toContain(PANEL);
    console.log(`  offline, never opened: panel after ${Date.now() - t0} ms (incl. opening); empty text ${(await dialog(page)).includes(EMPTY)}`);
    expect(await dialog(page)).not.toContain(EMPTY);
    await ctx.close();
  });

  test('AC2 — the line reads "Stand von vor 59 Min" at 59 minutes and "Stand: <date>, <time>" from 60 minutes (browser clock moved)', {
    tag: ['@SuperAdmin', '@HistoryFreshOrDated4148', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page } = await boardAs(browser, true);
    await openHistory(page, WITH);
    await expect.poll(async () => sessionDates(await dialog(page)), { timeout: 30_000 }).toBeGreaterThanOrEqual(6);
    const answeredAt = Date.now();
    await closeHistory(page);
    await page.route(HIST, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
    for (const [mins, re] of [[59.0, /Stand von vor 5[89] Min/], [61, /Stand: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}/]] as const) {
      await page.clock.setSystemTime(answeredAt + mins * 60_000);
      await openHistory(page, WITH);
      await expect.poll(() => dialog(page), { timeout: 15_000 }).toMatch(re);
      const line = (await dialog(page)).match(/Stand[^|]*/)?.[0];
      console.log(`  ${mins} min after the answer: "${line?.trim()}"`);
      if (mins > 60) {
        const expected = new Date(answeredAt).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        expect(line, 'the date and time of that answer, German local time').toContain(expected);
      }
      await closeHistory(page);
    }
    await ctx.close();
  });
});
