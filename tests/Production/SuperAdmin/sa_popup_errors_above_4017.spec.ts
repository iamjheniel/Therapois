import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_THERAPIST, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { AdminDashboardPage } from '../../../Pages/admin/admin.dashboard.page';

/**
 * PRODUCTION — RC 3.17 #4017: an error message raised while a new-style pop-up is open shows ABOVE the pop-up and
 * its overlay (readable, not covered at 1600 / 1280 / 1180 px) and its "×" closes it while the pop-up stays open.
 * Staging: tests/Staging/SuperAdmin/sa_popup_errors_above_4017.spec.ts (same rows and measurement).
 *
 * READ-ONLY: each failure is forced in the browser (`page.route` answers the pop-up's one write with 422) on top
 * of the context's 418 guard, and a leak guard re-reads the fixtures afterwards. "Above" is measured: at the
 * message's centre and four inner corners `elementFromPoint` must land inside the `role="alert"`. Fixtures are
 * the suite's production therapist's VOs (Jhenqa Test, 905302-1/-2) and a VO with a back image found live.
 */
const WIDTHS = [1600, 1280, 1180];
const VO = '905302-1';
const fail422 = (page: Page, re: RegExp, methods: string[]) => page.route(re, (r) => (methods.includes(r.request().method())
  ? r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'Error', 'hydra:description': '', violations: [] }) })
  : r.fallback()));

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
  const x = await alert.evaluate((el) => {
    const leaves = [...el.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length);
    const right = leaves.map((e) => e.getBoundingClientRect()).filter((b) => b.width < 30).sort((a, b) => b.right - a.right)[0];
    return right ? { x: right.x + right.width / 2, y: right.y + right.height / 2 } : null;
  });
  expect(x, `${label}: the message has a close control`).toBeTruthy();
  await page.mouse.click(x!.x, x!.y);
  await expect(alert, `${label}: the "×" closes the message`).toHaveCount(0, { timeout: 5_000 });
  await expect(pop, `${label}: the pop-up stays open`).toBeVisible();
  console.log(`  ${label} @${vw.width}px: at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)}; on top at 5 points ${top.filter(Boolean).length}/5; opacity ${opacity}; closed, pop-up open`);
  expect(top, `${label}: nothing covers the message`).toEqual([true, true, true, true, true]);
  expect(opacity, `${label}: not greyed`).toBe(1);
  expect(r.x + r.width <= vw.width && r.y + r.height <= vw.height, `${label}: inside the window`).toBe(true);
}

async function board(page: Page, vo: string, cols: string[]) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  const box = page.getByPlaceholder(/Patient, VO-Nr\. suchen/).first();
  await box.waitFor({ timeout: 180_000 });
  await page.waitForTimeout(2_000);
  await box.fill(vo); await box.press('Enter');
  await page.waitForTimeout(4_000);
  for (const c of cols) { await new AdminDashboardPage(page).setColumn(c, true); await page.keyboard.press('Escape'); await page.waitForTimeout(1_000); }
  await expect(page.getByText(vo, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
}

test.describe('PRODUCTION #4017 error messages show above the open pop-up (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);
  let rq: APIRequestContext; let tok = '';
  let backVo = '';
  const watched: Record<string, any> = {};
  const footprint = async (n: string) => { const v = (await prodGet(rq, tok, `/prescriptions?prescriptionId[]=${n}`, 'application/json'))[0]; const logs = (await prodGet(rq, tok, `/prescription_logs?prescription=${v.id}&itemsPerPage=1`)).totalItems; return { updatedAt: v.updatedAt, orderingStatus: v.orderingStatus, followup: v.followupPrescription?.id ?? null, logs }; };
  const pace = () => new Promise((z) => setTimeout(z, 13_000));

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    // A VO with a back image that the Admin Board lists (not archived).
    const t = (await prodGet(rq, tok, '/prescription_back_images?itemsPerPage=1')).totalItems;
    for (let p = Math.ceil(t / 100); p > Math.ceil(t / 100) - 8 && !backVo; p--) {
      const imgs = (await prodGet(rq, tok, `/prescription_back_images?itemsPerPage=100&page=${p}`, 'application/json')) as any[];
      const ids = [...new Set(imgs.map((b) => Number(b.prescription?.id ?? String(b.prescription?.['@id'] ?? '').split('/').pop())).filter(Boolean))];
      const vos = (await prodGet(rq, tok, `/prescriptions?${ids.map((x) => `id[]=${x}`).join('&')}&itemsPerPage=100`, 'application/json')) as any[];
      backVo = vos.find((v) => v.treatmentStatus && v.treatmentStatus !== 'Archiviert')?.prescriptionId ?? '';
    }
    for (const n of [VO, '905302-2', backVo]) watched[n] = await footprint(n);
    console.log(`  back-image fixture ${backVo}`);
  });
  test.afterAll(async () => {
    for (const n of Object.keys(watched)) { const now = await footprint(n); console.log(`  leak guard ${n}: ${JSON.stringify(watched[n]) === JSON.stringify(now) ? 'unchanged' : 'CHANGED'}`); expect(now, `nothing written to ${n}`).toEqual(watched[n]); }
    await rq?.dispose();
  });

  test('AC1/AC2 row 1/AC3 — Add Note: the failed add shows above the pop-up at 1600 / 1280 / 1180 px; "×" closes it, the note stays', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq);
    try {
      await board(page, VO, ['Bemerkungen']);
      // "Notizverlauf" on a VO with notes, "Notiz hinzufügen" on one without — both open the same pop-up.
      await page.getByLabel(/^(Notizverlauf|Notiz hinzufügen)$/).first().click({ timeout: 30_000 });
      await expect(page.getByText('Notiz hinzufügen', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
      await fail422(page, /prescription_logs/, ['POST', 'PATCH', 'DELETE']);
      const note = page.locator('textarea:visible').last();
      await note.fill('QA4017 forced add fail');
      for (const w of WIDTHS) {
        await page.setViewportSize({ width: w, height: 1000 }); await page.waitForTimeout(800);
        await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
        await checkMessage(page, /Fehler beim Hinzufügen der Notiz\. Bitte erneut versuchen\./, /^Notiz hinzufügen$/, 'Add Note');
        await expect(note).toHaveValue('QA4017 forced add fail');
      }
      expect(unexpected()).toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 row 3 — VO back image: the failed status update shows above the pop-up at all three widths', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    test.skip(!backVo, 'no listed VO with a back image');
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq);
    try {
      await board(page, backVo, ['VO Bild']);
      await page.getByLabel('VO-Bild anzeigen').first().click({ timeout: 30_000 });
      const title = new RegExp(`^VO Rückseite - ${backVo}$`);
      await expect(page.getByText(title).first()).toBeVisible({ timeout: 30_000 });
      await fail422(page, /prescription_back_images/, ['PATCH', 'POST', 'PUT']);
      const status = page.getByRole('button', { name: /^(Zur Prüfung|Akzeptiert|Abgelehnt|Geprüft)$/ }).filter({ visible: true });
      const labels = await status.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
      console.log(`  status buttons: ${JSON.stringify(labels)}`);
      for (const w of WIDTHS) {
        await page.setViewportSize({ width: w, height: 1000 }); await page.waitForTimeout(800);
        await status.last().click({ timeout: 15_000 });
        await checkMessage(page, /Fehler beim Aktualisieren des Bildstatus/, title, 'VO back image');
      }
      expect(unexpected()).toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 row 4 — "VO# eingeben": the failed follow-up link shows above the open question', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1600, height: 1000 });
    try {
      await board(page, VO, ['Folge-VO']);
      await fail422(page, /\/prescriptions\/\d+$/, ['PATCH', 'PUT']);
      await page.getByLabel('VO# eingeben').first().click({ timeout: 30_000 });
      await page.waitForTimeout(3_000);
      // 905302-1 already links 905302-2, so the pop-up offers "Entfernen" (unlink); otherwise a candidate is picked.
      // Either is the pop-up's one write, answered 422 above.
      const remove = page.getByText('Entfernen', { exact: true }).filter({ visible: true });
      if (await remove.count()) { console.log('  VO# eingeben: linked follow-up shown, pressing "Entfernen"'); await remove.first().click({ timeout: 15_000 }); }
      else {
        const opts = page.getByText(/^905302-\d+$/).filter({ visible: true }).filter({ hasNotText: new RegExp(`^${VO}$`) });
        console.log(`  VO# eingeben offers ${JSON.stringify(await opts.allTextContents())}`);
        await opts.last().click({ timeout: 15_000 });
      }
      await page.waitForTimeout(1_500);
      const confirm = page.getByText(/^(Ja|Bestätigen|Speichern|Entfernen)$/).filter({ visible: true });
      if (await confirm.count() && !(await page.getByText(/Etwas ist schief gelaufen/).filter({ visible: true }).count())) await confirm.last().click({ timeout: 15_000 }).catch(() => {});
      await checkMessage(page, /Etwas ist schief gelaufen, bitte versuchen Sie es erneut\./, /^VO# eingeben$/, 'VO# eingeben');
      expect(unexpected()).toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 row 10 — T Board "Aktivität erfassen" (therapist): the failed save shows above the window at all three widths', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { creds: PROD_THERAPIST, home: '/therapist/', ready: /Stand von vor \d+ Min/ });
    try {
      await page.waitForTimeout(4_000);
      await fail422(page, /activities\/bulk/, ['POST']);
      await page.getByLabel('Aktivität erfassen').first().click({ timeout: 30_000 });
      await page.waitForTimeout(3_000);
      await page.getByRole('button', { name: 'Aktivitätstyp' }).first().click({ timeout: 15_000 });
      await page.waitForTimeout(1_000);
      await page.getByText(/^Pause$/).filter({ visible: true }).last().click({ timeout: 15_000 });
      await page.waitForTimeout(800);
      await page.getByPlaceholder('In Minuten').filter({ visible: true }).first().fill('7');
      for (const w of WIDTHS) {
        await page.setViewportSize({ width: w, height: 1000 }); await page.waitForTimeout(800);
        await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
        await checkMessage(page, /Aktivität konnte nicht gespeichert werden/, /^Aktivität erfassen$/, 'Log Activity');
      }
      expect(unexpected().filter((b) => !/check-overlap/.test(b))).toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 row 9 — T Board "Bestellt von" (therapist): the failed ordering-status update shows above the window', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1600, height: 1000, creds: PROD_THERAPIST, home: '/therapist/', ready: /Stand von vor \d+ Min/ });
    try {
      await page.waitForTimeout(4_000);
      await fail422(page, /ordering-status\/bulk/, ['POST']);
      await page.getByRole('checkbox', { name: /auswählen$/ }).filter({ visible: true }).nth(1).click({ timeout: 30_000 });
      await page.getByText('Bestellt von', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await page.waitForTimeout(1_500);
      const opt = page.getByText(/^(Therapeut|Admin|Durch Therapeut|Durch Verwaltung|Von Therapeut|Vom Admin)$/).filter({ visible: true });
      console.log(`  Bestellt von offers ${JSON.stringify(await opt.allTextContents())}`);
      await opt.first().click({ timeout: 15_000 });
      await page.waitForTimeout(2_000);
      await page.getByText('Bestätigen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
      await checkMessage(page, /Fehler beim Aktualisieren des Bestellstatus/, /^(Therapeut|Admin) Bestellt$/, 'Change Ordering Status');
      expect(unexpected()).toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC4 — with no pop-up open the message shows as before (bottom right, on top)', {
    tag: ['@SuperAdmin', '@PopupErrors4017', '@ReadOnly'],
  }, async ({ browser }) => {
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
      await board(page, VO, []);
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
      console.log(`  no pop-up (${dialogs} dialogs): message at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)}, on top ${top}`);
      expect(dialogs).toBe(0);
      expect(top).toBe(true);
      expect(r.x + r.width / 2).toBeGreaterThan(720);
      expect(unexpected()).toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });
});
