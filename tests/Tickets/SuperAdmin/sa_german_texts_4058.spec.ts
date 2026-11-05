import { test, expect, type Page, type Route } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { BillingArchivedTabsPage } from '../../../Pages/superadmin/sa.billing-archived-tabs.page';
import { searchBilling, dialogTexts, dialogButton, leaves } from '../../../Pages/superadmin/sa.billing-texts.page';

/**
 * RC 3.17 #4058 (PR #4095) — five texts become German:
 *  row 1  the VO form's Therapiebericht link reads "Erstellt" / "Gesendet" (VO 4164-23, VO 4009-29) and opens the report;
 *  row 2  "Rechnung stornieren & neu erstellen" names the new invoice "Nicht gesendet" (PKV R126-134, Zuzahlung R526-62);
 *  row 3  "Neue Rechnung erstellen" does the same (PKV 116003-1 / R1026-4, Zuzahlung 9417-1 / R526-53);
 *  row 4  the ER save toast is German ("Einrichtung erstellt" / "Einrichtung aktualisiert" accepted, AC corrected 22 Oct);
 *  row 5  a refused ER save (403, a Receptionist since #3973) says "Sie haben keine Berechtigung, diese Einrichtung zu
 *         ändern." at once and leaves "Speichern" usable.
 *
 * Writes: rows 1–3 and 5 send NOTHING to the server — every write the page tries is answered 422 in the browser
 * (the leak guard counts them). Row 4's update is a real PATCH of the PM's throwaway ER 310 "ZZ FT4058 Heim B",
 * whose name is restored through the API; row 4's create is answered 201 in the browser, so no ER is made.
 * Row 5's 403 is produced in the browser (this suite holds no Receptionist login); the server's own refusal is
 * #3973's, and the PM saw it with a real Receptionist grant on 21 Oct.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const ER = 310;
const FORBIDDEN = 'Sie haben keine Berechtigung, diese Einrichtung zu ändern.';

let rq: APIRequestContext; let tok = '';
async function login() {
  for (let i = 0; i < 6; i++) {
    const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null);
    if (r?.ok()) { tok = (await r.json()).token; return; }
    await new Promise((z) => setTimeout(z, 12_000));
  }
  throw new Error('login failed');
}
const apiGet = async (p: string) => (await rq.get(`${API}${p}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' } })).json();

/** Answers every write the page tries with a 422 (never an abort — a retried abort can slip out) and counts them. */
async function blockWrites(page: Page, allow: RegExp = /^$/) {
  const blocked: string[] = [];
  await page.route(/api\.staging\.therapios\.de\//, async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (['GET', 'OPTIONS', 'HEAD'].includes(req.method()) || /\/auth$|\/token\/refresh/.test(path) || /\/search$/.test(path) || allow.test(`${req.method()} ${path}`)) return route.fallback();
    blocked.push(`${req.method()} ${path}`);
    await route.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ title: 'QA #4058 blocked', violations: [] }) });
  });
  return blocked;
}

/** Collects every leaf text matching `re` that appears from now on (toasts vanish within seconds). */
async function watch(page: Page, re: RegExp): Promise<() => Promise<string[]>> {
  await page.evaluate((src) => {
    const w = window as any; const r = new RegExp(src); w.__seen = [];
    const scan = () => {
      for (const e of document.querySelectorAll('body *')) {
        if (e.childElementCount) continue;
        const t = (e.textContent || '').trim();
        if (r.test(t) && !w.__seen.includes(t)) w.__seen.push(t);
      }
    };
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, re.source);
  return () => page.evaluate(() => (window as any).__seen as string[]);
}

test.describe('#4058 German texts and messages', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(400_000);
  test.beforeAll(async () => { rq = await pwRequest.newContext(); await login(); });
  test.afterAll(async () => { await rq.dispose(); });

  test('row 1 — the Therapiebericht link reads "Erstellt" / "Gesendet" on both VO forms and opens the report', {
    tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
  }, async ({ page }) => {
    const blocked = await blockWrites(page, /^POST \/prescriptions\/(detect-lhb-bvb|preview-creation-validation)|^POST \/prescriptions\/\d+\/check-creation-validation/);
    await page.setViewportSize({ width: 1600, height: 1300 });
    const cases = [
      { vo: '4164-23', id: 34032, word: 'Erstellt', english: 'Created' },
      { vo: '4009-29', id: 31, word: 'Gesendet', english: 'Sent' },
    ];
    for (const c of cases) {
      const served = (await apiGet(`/prescriptions/${c.id}`)).action;
      for (const path of [`/vo-management/${c.id}/edit`, `/v1/vo-management/${c.id}/edit`]) {
        await page.goto(path, { waitUntil: 'domcontentloaded' });
        await expect(page.getByText('Therapiebericht', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
        // The word also occurs elsewhere on the form (e.g. "Vorabinfo Status: Gesendet"), so take the one on the
        // switch line right under the "Therapiebericht" label.
        const label = (await page.getByText('Therapiebericht', { exact: true }).filter({ visible: true }).first().boundingBox())!;
        const words = page.getByText(c.word, { exact: true }).filter({ visible: true });
        await expect(words.first(), `${c.vo} ${path}: "${c.word}"`).toBeVisible({ timeout: 30_000 });
        let pick = -1;
        for (let k = 0; k < (await words.count()); k++) {
          const b = await words.nth(k).boundingBox();
          if (b && b.y > label.y && b.y - label.y < 70 && Math.abs(b.x - label.x) < 300) { pick = k; break; }
        }
        expect(pick, `${c.vo} ${path}: "${c.word}" on the Therapiebericht line`).toBeGreaterThanOrEqual(0);
        const link = words.nth(pick);
        const l = await leaves(page);
        const i = l.indexOf('Therapiebericht');
        console.log(`  ${c.vo} ${path} (served action "${served}"): ${l.slice(i, i + 4).join(' | ')}`);
        expect(l.includes(c.english), `${c.vo} ${path}: no English "${c.english}"`).toBe(false);
        const file = page.waitForRequest((r) => /\/download\/therapy_reports\//.test(r.url()), { timeout: 60_000 }).catch(() => null);
        await link.click({ timeout: 15_000 });
        await expect(page.getByText(/^PDF Vorschau [–-] Therapiebericht/).first(), `${c.vo} ${path}: the report opens`).toBeVisible({ timeout: 60_000 });
        console.log(`    report file requested: ${(await file)?.url().replace(/\?.*/, '') ?? 'none'}`);
        await page.keyboard.press('Escape');
      }
    }
    expect(blocked, 'nothing was written').toEqual([]);
  });

  /** Opens one billing window by its button on the row of `vo`, returns its texts, closes it with "Abbrechen". */
  async function billingWindow(page: Page, tab: 'PKV-Abrechnung' | 'Zuzahlungsverwaltung', vo: string, button: string, anchor: RegExp) {
    const blocked = await blockWrites(page);
    await BillingArchivedTabsPage.openBillingTab(page, tab);
    await BillingArchivedTabsPage.openStatusTab(page, tab === 'PKV-Abrechnung' && button !== 'Neue Rechnung' ? 'Alle mit Rechnung' : 'Alle');
    await searchBilling(page, vo);
    await page.getByText(button, { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await expect(page.getByText(anchor).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const texts = await dialogTexts(page, anchor);
    await dialogButton(page, anchor, 'Abbrechen').click({ timeout: 15_000 });
    return { texts, blocked };
  }

  const REGEN = 'Diese Rechnung wurde ausgestellt. Sie wird mit einer Stornorechnung storniert und eine neue Rechnung mit neuer Nummer wird als Nicht gesendet erstellt. Wählen Sie einen Grund für die Stornierung.';
  const NEWINV = 'Diese VO hat eine stornierte Rechnung und keine aktive Rechnung. Eine neue Rechnung mit neuer Nummer wird als Nicht gesendet erstellt.';

  for (const c of [
    { row: 2, tab: 'PKV-Abrechnung' as const, vo: '99917-1', inv: 'R126-134 (Gesendet)', button: 'Rechnung neu erstellen', title: /^Rechnung stornieren & neu erstellen$/, text: REGEN },
    { row: 2, tab: 'Zuzahlungsverwaltung' as const, vo: '6891-1', inv: 'R526-62 (Gesendet)', button: 'Rechnung neu erstellen', title: /^Rechnung stornieren & neu erstellen$/, text: REGEN },
    { row: 3, tab: 'PKV-Abrechnung' as const, vo: '116003-1', inv: 'R1026-4 (storniert)', button: 'Neue Rechnung', title: /^Neue Rechnung erstellen$/, text: NEWINV },
    { row: 3, tab: 'Zuzahlungsverwaltung' as const, vo: '9417-1', inv: 'R526-53 (storniert)', button: 'Neue Rechnung', title: /^Neue Rechnung erstellen$/, text: NEWINV },
  ]) {
    test(`row ${c.row} — ${c.tab}, ${c.vo} ${c.inv}: the window names the new invoice "Nicht gesendet"`, {
      tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
    }, async ({ page }) => {
      const { texts, blocked } = await billingWindow(page, c.tab, c.vo, c.button, c.title);
      console.log(`  ${c.tab} ${c.vo}: ${texts.join(' | ')}`);
      expect(texts).toContain(c.text);
      expect(texts.join(' ').includes('Not Sent'), 'no English status').toBe(false);
      expect(blocked, 'nothing was written').toEqual([]);
    });
  }

  test('row 4 — the ER save toasts are German: update (real save on ER 310, name restored) and create (answered in the browser)', {
    tag: ['@SuperAdmin', '@GermanTexts4058', '@Mutating'],
  }, async ({ page }) => {
    const before = await apiGet(`/elderly_care_homes/${ER}`);
    const original = before.name as string;
    await page.setViewportSize({ width: 1600, height: 1300 });
    try {
      for (const path of [`/ech/${ER}/edit`, `/v1/ech/${ER}/edit`]) {
        await page.goto(path, { waitUntil: 'domcontentloaded' });
        const name = path.startsWith('/v1') ? page.getByPlaceholder('e.g. Korian') : page.getByTestId('ech-field-name');
        await expect(name.first()).toBeVisible({ timeout: 120_000 });
        await expect.poll(() => name.first().inputValue(), { timeout: 60_000 }).not.toBe('');
        await name.first().fill(`${original} Q`);
        const seen = await watch(page, /^(Einrichtung|Facility|Etwas)/);
        const patch = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/elderly_care_homes/${ER}`, { timeout: 60_000 });
        await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
        const res = await patch;
        await expect.poll(seen, { timeout: 30_000 }).not.toEqual([]);
        console.log(`  ${path}: PATCH ${res.status()}; toast ${JSON.stringify(await seen())}`);
        expect(res.status()).toBe(200);
        expect((await seen()).some((t) => /^Einrichtung (erfolgreich )?aktualisiert$/.test(t)), 'German update toast').toBe(true);
        expect((await seen()).some((t) => /^Facility/.test(t)), 'no English toast').toBe(false);
        const r = await rq.patch(`${API}/elderly_care_homes/${ER}`, { headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/merge-patch+json' }, data: JSON.stringify({ name: original }) });
        expect(r.status()).toBe(200);
      }

      // Create: the POST is answered 201 in the browser with ER 310's own body, so no ER is made.
      let posted = 0;
      await page.route(/api\.staging\.therapios\.de\/elderly_care_homes$/, async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        posted++;
        await route.fulfill({ status: 201, contentType: 'application/ld+json', body: JSON.stringify(before) });
      });
      for (const path of ['/ech/add']) { // the current add form (#4025); the old /v1 add form is not the AC's screen
        await page.goto(path, { waitUntil: 'domcontentloaded' });
        const v1 = path.startsWith('/v1');
        const id = v1 ? page.getByPlaceholder('e.g. E1').or(page.getByLabel(/ECH ID|Einrichtungs-ID/)).first() : page.getByTestId('ech-field-echId');
        const name = v1 ? page.getByPlaceholder('e.g. Korian') : page.getByTestId('ech-field-name');
        await expect(name.first()).toBeVisible({ timeout: 120_000 });
        await id.first().fill('ZZQA4058');
        await name.first().fill('ZZ QA4058 nicht gespeichert');
        const seen = await watch(page, /^(Einrichtung|Facility|Etwas|Sie haben)/);
        const n0 = posted;
        await page.getByText(/^(Hinzufügen|Speichern|ER hinzufügen)$/).filter({ visible: true }).last().click({ timeout: 15_000 });
        await expect.poll(() => posted, { timeout: 30_000, message: `${path}: the form sent its create` }).toBe(n0 + 1);
        await expect.poll(seen, { timeout: 30_000 }).not.toEqual([]);
        console.log(`  ${path}: create answered 201 in the browser; toast ${JSON.stringify(await seen())}`);
        expect((await seen()).some((t) => /^Einrichtung (erfolgreich )?erstellt$/.test(t)), 'German create toast').toBe(true);
      }
    } finally {
      const now = await apiGet(`/elderly_care_homes/${ER}`);
      if (now.name !== original) await rq.patch(`${API}/elderly_care_homes/${ER}`, { headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/merge-patch+json' }, data: JSON.stringify({ name: original }) });
      console.log(`  ER ${ER} name now "${(await apiGet(`/elderly_care_homes/${ER}`)).name}" (was "${original}")`);
    }
  });

  test('row 5 — a refused ER save (403) shows the German refusal at once, is not retried, and "Speichern" is usable again', {
    tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
  }, async ({ page }) => {
    const before = await apiGet(`/elderly_care_homes/${ER}`);
    await page.setViewportSize({ width: 1600, height: 1300 });
    const attempts: number[] = [];
    await page.route(new RegExp(`api\\.staging\\.therapios\\.de/elderly_care_homes/${ER}$`), async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      attempts.push(Date.now());
      await route.fulfill({ status: 403, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'Error', title: 'An error occurred', detail: 'Access Denied.', status: 403 }) });
    });
    for (const path of [`/ech/${ER}/edit`, `/v1/ech/${ER}/edit`]) {
      attempts.length = 0;
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      const name = path.startsWith('/v1') ? page.getByPlaceholder('e.g. Korian') : page.getByTestId('ech-field-name');
      await expect(name.first()).toBeVisible({ timeout: 120_000 });
      await expect.poll(() => name.first().inputValue(), { timeout: 60_000 }).not.toBe('');
      await name.first().fill(`${before.name} R`);
      const seen = await watch(page, /^(Sie haben|Etwas|Access|Einrichtung)/);
      const t0 = Date.now();
      const save = page.getByText('Speichern', { exact: true }).filter({ visible: true }).last();
      await save.click({ timeout: 15_000 });
      await expect.poll(seen, { timeout: 30_000 }).toContain(FORBIDDEN);
      const shownAt = Date.now() - t0;
      await page.waitForTimeout(12_000); // the old build retried 5 times over ~31 s
      const usable = await save.evaluate((e: Element) => {
        let el: Element | null = e;
        while (el) { if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) return false; el = el.parentElement; }
        return true;
      });
      const busy = await page.getByText(/Wird gespeichert/).filter({ visible: true }).count();
      console.log(`  ${path}: message after ${(shownAt / 1000).toFixed(1)} s; save requests ${attempts.length}; toasts ${JSON.stringify(await seen())}; Speichern usable ${usable}; spinner text ${busy}`);
      expect(attempts.length, 'one request, not retried').toBe(1);
      expect(shownAt, 'shown at once').toBeLessThan(5_000);
      expect(usable, '"Speichern" is usable again').toBe(true);
      expect((await seen()).some((t) => /Access Denied/.test(t)), 'no English server detail').toBe(false);
    }
    expect((await apiGet(`/elderly_care_homes/${ER}`)).name, 'the ER is unchanged').toBe(before.name);
  });
});
