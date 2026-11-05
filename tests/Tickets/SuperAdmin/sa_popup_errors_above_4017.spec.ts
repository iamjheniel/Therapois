import { test, expect, type Page, type Browser } from '../../fixtures/session';
import { AdminDashboardPage } from '../../../Pages/admin/admin.dashboard.page';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4017 — an error message raised while a new-style pop-up is open shows ABOVE the pop-up and its dark
 * overlay: readable, not covered at 1600 / 1280 / 1180 px, and its "×" closes it while the pop-up stays open.
 *
 * READ-ONLY: every failure is forced in the browser (`page.route` answers the one write the row uses with 422),
 * so nothing reaches staging. "Above" is measured, not judged: at the message's centre and four inner corners
 * `document.elementFromPoint` must return an element INSIDE the message (`role="alert"`); a message under the
 * overlay or under the pop-up returns the overlay / pop-up there instead. The "×" is pressed with the real mouse.
 */

const API = 'https://api.staging.therapios.de';
const WIDTHS = [1600, 1280, 1180];
const fail422 = (page: Page, re: RegExp, methods: string[]) => page.route(re, (r) => (methods.includes(r.request().method())
  ? r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'Error', 'hydra:description': '', violations: [] }) })
  : r.fallback()));

/** The message: on top at five points, readable, closed by its "×", pop-up still open afterwards. */
async function checkMessage(page: Page, text: RegExp, popup: RegExp, label: string) {
  const msg = page.getByText(text).filter({ visible: true }).last();
  await msg.waitFor({ timeout: 90_000 });
  const alert = msg.locator('xpath=ancestor-or-self::*[@role="alert"][1]');
  await expect(alert, `${label}: the message is an alert`).toHaveCount(1);
  const r = (await alert.boundingBox())!;
  const vw = page.viewportSize()!;
  const pts: [number, number][] = [[r.x + r.width / 2, r.y + r.height / 2], [r.x + 6, r.y + 6], [r.x + r.width - 6, r.y + 6], [r.x + 6, r.y + r.height - 6], [r.x + r.width - 6, r.y + r.height - 6]];
  const top = await alert.evaluate((el, ps) => ps.map(([x, y]) => { const e = document.elementFromPoint(x, y); return !!e && (el === e || el.contains(e)); }), pts);
  const opacity = await alert.evaluate((el) => { let o = 1; let n: HTMLElement | null = el as HTMLElement; while (n) { o *= Number(getComputedStyle(n).opacity); n = n.parentElement; } return o; });
  const pop = page.getByText(popup).filter({ visible: true }).first();
  await expect(pop, `${label}: the pop-up is open behind the message`).toBeVisible();
  // The "×": the right-most small leaf inside the alert.
  const x = await alert.evaluate((el) => {
    const leaves = [...el.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length);
    const right = leaves.map((e) => e.getBoundingClientRect()).filter((b) => b.width < 30).sort((a, b) => b.right - a.right)[0];
    return right ? { x: right.x + right.width / 2, y: right.y + right.height / 2 } : null;
  });
  expect(x, `${label}: the message has a close control`).toBeTruthy();
  const closeOnTop = await page.evaluate(([cx, cy]) => { const e = document.elementFromPoint(cx, cy); return !!e?.closest('[role="alert"]'); }, [x!.x, x!.y]);
  await page.mouse.click(x!.x, x!.y);
  await expect(alert, `${label}: the "×" closes the message`).toHaveCount(0, { timeout: 5_000 });
  await expect(pop, `${label}: the pop-up stays open`).toBeVisible();
  const line = `${label} @${vw.width}px: "${(await page.evaluate(() => '')) || text.source}" at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)}; on top at 5 points ${top.filter(Boolean).length}/5; opacity ${opacity}; × on top ${closeOnTop}; closed, pop-up open`;
  console.log(`  ${line}`);
  expect(top, `${label}: nothing covers the message`).toEqual([true, true, true, true, true]);
  expect(opacity, `${label}: not greyed`).toBe(1);
  expect(r.x + r.width <= vw.width && r.y + r.height <= vw.height, `${label}: inside the window`).toBe(true);
}

async function board(page: Page, vo: string, cols: string[]) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  const box = page.getByPlaceholder(/Patient, VO-Nr\. suchen/).first();
  await box.waitFor({ timeout: 180_000 });
  await box.fill(vo); await box.press('Enter');
  await page.waitForTimeout(4_000);
  for (const c of cols) { await new AdminDashboardPage(page).setColumn(c, true); await page.keyboard.press('Escape'); await page.waitForTimeout(1_000); }
  await expect(page.getByText(vo, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
}

async function therapistBoard(browser: Browser) {
  const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] }, viewport: { width: 1600, height: 1000 } });
  const page = await ctx.newPage();
  const a = await page.request.post(`${API}/auth`, { data: { username: 'jhenqa@therapios.de', password: '12345678' } });
  expect(a.status()).toBe(200);
  await seedRefreshToken(page, (await a.json()).refresh_token, { once: true });
  await page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
  await page.getByText(/Stand von vor \d+ Min/).first().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(4_000);
  return { ctx, page };
}

test.describe('#4017 error messages show above the open pop-up', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);

  test('AC1 + AC2 row 1 + AC3 — Add Note ("Notiz hinzufügen"): the failed add shows above the pop-up at 1600 / 1280 / 1180 px; "×" closes it, the typed note stays', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await board(page, '96530900-1', ['Bemerkungen']);
    await page.getByLabel('Notizverlauf').first().click({ timeout: 30_000 });
    await expect(page.getByText('Notiz hinzufügen', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await fail422(page, /prescription_logs/, ['POST', 'PATCH', 'DELETE']);
    const note = page.locator('textarea:visible').last();
    await note.fill('QA4017 forced add fail');
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w, height: 1000 });
      await page.waitForTimeout(800);
      await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
      await checkMessage(page, /Fehler beim Hinzufügen der Notiz\. Bitte erneut versuchen\./, /^Notiz hinzufügen$/, 'Add Note');
      await expect(note, 'the typed note stays in the pop-up').toHaveValue('QA4017 forced add fail');
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('AC2 row 3 — VO back image ("VO Rückseite"): the failed status update shows above the pop-up at all three widths; the status stays', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await board(page, '102808-1', ['VO Bild']);
    await page.getByLabel('VO-Bild anzeigen').first().click({ timeout: 30_000 });
    await expect(page.getByText(/^VO Rückseite - 102808-1$/).first()).toBeVisible({ timeout: 30_000 });
    await fail422(page, /prescription_back_images/, ['PATCH', 'POST', 'PUT']);
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w, height: 1000 });
      await page.waitForTimeout(800);
      await page.getByLabel('Zur Prüfung', { exact: true }).last().click({ timeout: 15_000 });
      await checkMessage(page, /Fehler beim Aktualisieren des Bildstatus/, /^VO Rückseite - 102808-1$/, 'VO back image');
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('AC2 row 4 — "VO# eingeben": the failed follow-up link shows above the open question', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await board(page, '96530903-3', ['Folge-VO']);
    await fail422(page, /\/prescriptions\/\d+$/, ['PATCH', 'PUT']);
    await page.getByLabel('VO# eingeben').first().click({ timeout: 30_000 });
    await page.waitForTimeout(3_000);
    const opts = page.getByText(/^96530903-\d+$/).filter({ visible: true });
    const n = await opts.count();
    const texts = await opts.allTextContents();
    console.log(`  VO# eingeben offers ${JSON.stringify(texts)}`);
    const pick = opts.filter({ hasNotText: /^96530903-3$/ }).last();
    await pick.click({ timeout: 15_000 });
    await page.waitForTimeout(1_500);
    const yes = page.getByText(/^(Ja|Bestätigen|Speichern)$/).filter({ visible: true }).last();
    await yes.click({ timeout: 15_000 });
    await checkMessage(page, /Etwas ist schief gelaufen, bitte versuchen Sie es erneut\./, /Folge-VO|VO# eingeben|Dadurch wird/, 'VO# eingeben');
    expect(n).toBeGreaterThan(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('AC2 row 10 — T Board "Aktivität erfassen" (therapist): the failed save shows above the window at all three widths', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page } = await therapistBoard(browser);
    try {
      await fail422(page, /activities\/bulk/, ['POST']);
      await page.getByLabel('Aktivität erfassen').first().click({ timeout: 30_000 });
      await page.waitForTimeout(3_000);
      console.log(`  window: ${(await page.evaluate(() => [...document.querySelectorAll('[role=dialog]')].map((d) => (d as HTMLElement).innerText).join(' || '))).replace(/\s+/g, ' ').slice(0, 600)}`);
      console.log(`  labels: ${JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('[role=dialog] [aria-label], [role=dialog] input, [role=dialog] textarea')].map((e) => `${e.tagName}:${e.getAttribute('aria-label') ?? ''}:${(e as HTMLInputElement).placeholder ?? ''}`)))}`);
      await page.getByRole('button', { name: 'Aktivitätstyp' }).first().click({ timeout: 15_000 });
      await page.waitForTimeout(1_000);
      await page.getByText(/^Pause$/).filter({ visible: true }).last().click({ timeout: 15_000 });
      await page.waitForTimeout(800);
      await page.getByPlaceholder('In Minuten').filter({ visible: true }).first().fill('7');
      for (const w of WIDTHS) {
        await page.setViewportSize({ width: w, height: 1000 });
        await page.waitForTimeout(800);
        await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
        await checkMessage(page, /Aktivität konnte nicht gespeichert werden/, /^Aktivität erfassen$/, 'Log Activity');
      }
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 row 9 — T Board "Bestellt von" (therapist): the failed ordering-status update shows above the window', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page } = await therapistBoard(browser);
    try {
      await fail422(page, /ordering-status\/bulk/, ['POST']);
      await page.getByRole('checkbox', { name: /auswählen$/ }).filter({ visible: true }).nth(1).click({ timeout: 30_000 });
      await page.getByText('Bestellt von', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await page.waitForTimeout(1_500);
      const opt = page.getByText(/^(Therapeut|Admin|Durch Therapeut|Durch Verwaltung|Von Therapeut|Vom Admin)$/).filter({ visible: true });
      console.log(`  Bestellt von offers ${JSON.stringify(await opt.allTextContents())}`);
      await opt.first().click({ timeout: 15_000 });
      await page.waitForTimeout(2_000);
      const title = (await page.getByText(/^(Therapeut|Admin) Bestellt$/).filter({ visible: true }).allTextContents())[0];
      console.log(`  window: ${title}`);
      await page.getByText('Bestätigen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
      await checkMessage(page, /Fehler beim Aktualisieren des Bestellstatus/, /^(Therapeut|Admin) Bestellt$/, 'Change Ordering Status');
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC4 — with no pop-up open the same kind of message shows as before (bottom right, readable, closable)', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await board(page, '96530900-1', []);
    await fail422(page, /\/prescriptions\/\d+$/, ['PATCH']);
    await page.getByLabel('Status: Aktiv').first().click({ timeout: 30_000 });
    await page.waitForTimeout(1_500);
    await page.getByText(/^Bereit$/).filter({ visible: true }).last().click({ timeout: 15_000 });
    const msg = page.getByText(/Fehler beim Aktualisieren des Status/).filter({ visible: true }).last();
    await msg.waitFor({ timeout: 90_000 });
    const dialogs = await page.locator('[role="dialog"]:visible').count();
    const alert = msg.locator('xpath=ancestor-or-self::*[@role="alert"][1]');
    const r = (await alert.boundingBox())!;
    const top = await alert.evaluate((el, [x, y]) => { const e = document.elementFromPoint(x, y); return !!e && el.contains(e); }, [r.x + r.width / 2, r.y + r.height / 2]);
    console.log(`  no pop-up (${dialogs} dialogs open): "${await msg.textContent()}" at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)}, on top ${top}`);
    expect(dialogs).toBe(0);
    expect(top).toBe(true);
    expect(r.x + r.width / 2, 'bottom right').toBeGreaterThan(720);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
});
