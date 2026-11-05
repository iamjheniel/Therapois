import { test, expect, type APIRequestContext, type Browser, type Page } from '../../fixtures/session';
import { request as pwRequest } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4131 (PR #4162) — three practice-screen gaps:
 *  row 1  the opening-hours helper gives a 24-hour example on every form that shows it;
 *  row 2  `/practice/<unknown>/edit` reads the practice ONCE (no retry of a 404) and shows
 *         "Praxis nicht gefunden" / "Diese Praxis gibt es nicht (mehr)." / "Zurück zur Praxisliste";
 *  row 3  the list column, tab and header say "… mit VO im CRM", and the count follows the unchanged rule:
 *         a doctor counts when ≥1 of their VOs is not deleted, not at a facility with an ordering mode
 *         ("Praxis VO" / "ER bestellt selbst") and not "Praxis koordiniert". The edit page counts all doctors.
 *
 * READ-ONLY. Row 3's rule is re-derived from the doctors' own VOs (`/v2/prescriptions?doctor[]=`, deleted
 * VOs already excluded by the collection) and the facilities' `orderingMode`, against `doctorsCount` of the
 * list and `/practices/stats` of the header. Fixtures: the PM's throwaway practices 1722 (doctor, no VO),
 * 1723 (doctor whose only VO is at a Praxis-VO facility) and 1724 (only VO "Praxis koordiniert").
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const NEW_HELPER = 'Format: "8:00 - 12:00 ; 14:00 - 18:00" (Semikolon für Pausen), "Geschlossen", oder "Offen 24h"';
const OLD_EXAMPLE = '8:00 - 1:00 ; 3:00 - 6:00';
const FIXTURES = { 1722: 'doctor with no VO', 1723: 'only VO at a Praxis-VO facility', 1724: 'only VO "Praxis koordiniert"' } as const;

let rq: APIRequestContext;
let tok = ''; let refresh = '';

async function login(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const r = await rq.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) { const b = await r.json(); tok = b.token; refresh = b.refresh_token; return; }
    await new Promise((z) => setTimeout(z, 12_000));
  }
  throw new Error('login failed');
}

async function get(p: string): Promise<any> {
  for (let i = 0; i < 4; i++) {
    const r = await rq.get(`${API}${p}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 180_000 }).catch(() => null);
    if (r && r.status() < 500) { expect(r.status(), `GET ${p}`).toBe(200); return r.json(); }
    await new Promise((z) => setTimeout(z, 5_000));
  }
  throw new Error(`GET ${p} kept failing`);
}
const rows = (b: any) => (Array.isArray(b) ? b : b.member);

/** A fresh, signed-in browser. A fresh context first lands on the board, so the target is opened twice. */
async function open(browser: Browser, path: string, ready: (p: Page) => Promise<boolean>): Promise<{ page: Page; close: () => Promise<void> }> {
  await login();
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: { width: 1600, height: 1300 } });
  await seedRefreshToken(ctx, refresh, { once: true });
  const page = await ctx.newPage();
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Flow', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  if (!(await ready(page))) await page.goto(path, { waitUntil: 'domcontentloaded' });
  return { page, close: () => ctx.close() };
}

const visibleText = (page: Page) => page.evaluate(() => document.body.innerText);

test.describe('#4131 practice screens: 24-hour example, not-found page, doctor counts named for what they count', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => { rq = await pwRequest.newContext(); await login(); });
  test.afterAll(async () => { await rq.dispose(); });

  test('row 1 — the opening-hours helper shows the 24-hour example on the add, edit and old v1 forms; the old example is gone from the app', {
    tag: ['@SuperAdmin', '@PracticeScreens4131', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(420_000);
    for (const path of ['/practice/add', '/practice/1722/edit', '/v1/practice/add']) {
      const helper = (p: Page) => p.getByText(NEW_HELPER, { exact: true }).first();
      const { page, close } = await open(browser, path, (p) => helper(p).isVisible().catch(() => false));
      try {
        // The helper sits under "Öffnungszeiten", lower on the form.
        await page.getByText('Öffnungszeiten', { exact: true }).last().scrollIntoViewIfNeeded().catch(() => {});
        await expect(helper(page), `${path}: the 24-hour example`).toBeVisible({ timeout: 90_000 });
        const t = await visibleText(page);
        console.log(`  ${path}: helper shown ×${t.split(NEW_HELPER).length - 1}; old example ×${t.split(OLD_EXAMPLE).length - 1}`);
        expect(t.includes(OLD_EXAMPLE), `${path}: no 12-hour example`).toBe(false);
      } catch (e) {
        await page.screenshot({ path: test.info().outputPath(`row1-${path.replace(/\W+/g, '_')}.png`), fullPage: true }).catch(() => {});
        throw e;
      } finally { await close(); }
    }
    // The VO form's new-practice window and every other form render the same translation key, so the served
    // dictionary carrying only the new text covers them all.
    const html = await (await rq.get('https://staging.therapios.de/')).text();
    const entry = html.match(/\/_expo\/static\/js\/web\/entry-[^"]+\.js/)?.[0];
    expect(entry, 'the served entry bundle').toBeTruthy();
    const js = await (await rq.get(`https://staging.therapios.de${entry}`, { timeout: 180_000 })).text();
    const count = (s: string) => js.split(s).length - 1;
    console.log(`  bundle ${entry}: new example ×${count('8:00 - 12:00 ; 14:00 - 18:00')}, old example ×${count(OLD_EXAMPLE)}`);
    expect(count('8:00 - 12:00 ; 14:00 - 18:00')).toBeGreaterThan(0);
    expect(count(OLD_EXAMPLE), 'the 12-hour example is gone from both languages').toBe(0);
  });

  test('row 2 — an unknown practice reads ONCE and shows "Praxis nicht gefunden" with a way back to the list', {
    tag: ['@SuperAdmin', '@PracticeScreens4131', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(420_000);
    for (const id of ['999999', 'abc', '0']) {
      // Sign in on the list first, so the timed navigation below is a plain in-app load.
      const { page, close } = await open(browser, '/practice', (p) => p.getByText('Praxis Nachverfolgung CRM').first().isVisible().catch(() => false));
      try {
        await expect(page.getByText('Praxis Nachverfolgung CRM').first()).toBeVisible({ timeout: 120_000 });
        const reads: { status: number; at: number }[] = [];
        const t0 = Date.now();
        page.on('response', (r) => { if (new URL(r.url()).pathname === `/practices/${id}` && r.request().method() === 'GET') reads.push({ status: r.status(), at: Date.now() - t0 }); });
        await page.goto(`/practice/${id}/edit`, { waitUntil: 'domcontentloaded' });
        await expect(page.getByText('Praxis nicht gefunden', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
        const shownAt = Date.now() - t0;
        await expect(page.getByText('Diese Praxis gibt es nicht (mehr).', { exact: true }).first()).toBeVisible();
        await page.waitForTimeout(10_000); // watch for a repeat of the read — the old build re-read it 3 more times within ~9 s
        console.log(`  /practice/${id}/edit: message at ${(shownAt / 1000).toFixed(1)} s; reads ${JSON.stringify(reads)}`);
        expect(reads.length, 'the 404 is read once, not retried').toBe(1);
        expect(reads[0].status).toBe(404);
        expect(await page.getByText('Etwas ist schiefgelaufen').count(), 'no generic error').toBe(0);
        await page.getByText('Zurück zur Praxisliste', { exact: true }).first().click({ timeout: 15_000 });
        await expect(page).toHaveURL(/\/practice\/?(\?.*)?$/, { timeout: 30_000 });
        await expect(page.getByText('Praxis Nachverfolgung CRM').first()).toBeVisible({ timeout: 60_000 });
      } catch (e) {
        await page.screenshot({ path: test.info().outputPath(`row2-${id}.png`), fullPage: true }).catch(() => {});
        throw e;
      } finally { await close(); }
    }
  });

  test('row 3 (API) — the list count follows the rule on the fixtures and on a sample; the header equals the list', {
    tag: ['@SuperAdmin', '@PracticeScreens4131', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    const modes = new Map<number, string | null>();
    for (const e of (await get('/elderly_care_homes?itemsPerPage=1000')).member) modes.set(e.id, e.orderingMode ?? null);
    console.log(`  facilities: ${modes.size}, with an ordering mode: ${[...modes.values()].filter(Boolean).length}`);

    /** The rule, re-derived from a practice's doctors and their VOs. */
    async function derive(practiceId: number): Promise<{ all: number; counted: number; detail: string }> {
      const p = await get(`/practices/${practiceId}?groups[]=practice:detail`);
      const docs: number[] = (p.doctors ?? []).map((d: any) => d.id);
      if (!docs.length) return { all: 0, counted: 0, detail: '' };
      const vos: any[] = [];
      for (let page = 1; page < 50; page++) {
        const b = rows(await get(`/v2/prescriptions?itemsPerPage=200&page=${page}&${docs.map((d) => `doctor[]=${d}`).join('&')}`));
        vos.push(...b);
        if (b.length < 200) break;
      }
      const counts = (v: any) => !(v.elderlyCareHome?.id && modes.get(v.elderlyCareHome.id)) && v.orderingStatus !== 'Praxis koordiniert';
      const counted = new Set(vos.filter(counts).map((v) => v.doctor?.id)).size;
      const why = docs.map((d) => {
        const mine = vos.filter((v) => v.doctor?.id === d);
        return `${d}:${mine.length}VO/${mine.filter(counts).length}ok`;
      });
      return { all: docs.length, counted, detail: why.join(' ') };
    }

    const list: any[] = [];
    for (let page = 1; page < 10; page++) {
      const b = rows(await get(`/v2/practices?itemsPerPage=1000&page=${page}`));
      list.push(...b);
      if (b.length < 1000) break;
    }
    const stats = await get('/practices/stats');
    const sum = list.reduce((s, p) => s + (p.doctorsCount ?? 0), 0);
    const zero = list.filter((p) => !p.doctorsCount).length;
    console.log(`  list ${list.length} practices, Σ doctorsCount ${sum}, at 0: ${zero}; header stats ${JSON.stringify({ practices: stats.practices, doctors: stats.doctors, withoutContact: stats.withoutContact })}`);
    expect(stats.practices, 'header practices = list').toBe(list.length);
    expect(stats.doctors, 'header doctors = Σ list doctorsCount').toBe(sum);

    const tab = rows(await get('/v2/practices?itemsPerPage=1000&exists[doctors]=false'));
    console.log(`  tab "Ohne Arzt mit VO im CRM" (exists[doctors]=false): ${tab.length}`);
    expect(new Set(tab.map((p: any) => p.id)), 'the tab is exactly the practices at 0').toEqual(new Set(list.filter((p) => !p.doctorsCount).map((p) => p.id)));

    for (const [id, what] of Object.entries(FIXTURES)) {
      const row = list.find((p) => p.id === Number(id));
      const d = await derive(Number(id));
      console.log(`  fixture ${id} (${what}): list ${row?.doctorsCount ?? '-'}, doctors ${d.all}, derived ${d.counted} [${d.detail}]`);
      expect(row, `${id} is listed`).toBeTruthy();
      expect(row.doctorsCount ?? 0).toBe(0);
      expect(d.all, 'the practice does have a doctor').toBe(1);
      expect(d.counted).toBe(0);
      expect(tab.some((p: any) => p.id === Number(id)), `${id} sits under the tab`).toBe(true);
    }

    // A spread sample: practices at 0 that DO have doctors (the case the label must make true), and counted ones.
    const withZero = list.filter((p) => !p.doctorsCount && !(p.id in FIXTURES));
    const withSome = list.filter((p) => p.doctorsCount > 0);
    const pick = (a: any[], k: number) => a.filter((_, i) => i % Math.max(1, Math.floor(a.length / k)) === 0).slice(0, k);
    let checked = 0; let zeroWithDoctors = 0; const bad: string[] = [];
    for (const p of [...pick(withZero, 15), ...pick(withSome, 15)]) {
      const d = await derive(p.id);
      checked++;
      if (!p.doctorsCount && d.all > 0) zeroWithDoctors++;
      if (d.counted !== (p.doctorsCount ?? 0)) bad.push(`${p.id} list ${p.doctorsCount} derived ${d.counted} [${d.detail}]`);
    }
    console.log(`  sample ${checked} practices: mismatches ${bad.length}; at 0 while having doctors: ${zeroWithDoctors}`);
    if (bad.length) console.log(`  ${bad.join('\n  ')}`);
    expect(bad).toEqual([]);
    expect(zeroWithDoctors, 'the sample holds practices the old label misnamed').toBeGreaterThan(0);
  });

  test('row 3 (screen) — column, tab and header read "… mit VO im CRM"; the fixtures read 0 there and "1 Arzt" on their edit page', {
    tag: ['@SuperAdmin', '@PracticeScreens4131', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(420_000);
    const { page, close } = await open(browser, '/practice', (p) => p.getByText('Praxis Nachverfolgung CRM').first().isVisible().catch(() => false));
    try {
      await expect(page.getByText('Praxis Nachverfolgung CRM').first()).toBeVisible({ timeout: 90_000 });
      await expect(page.getByText(/^\d+ Praxen · \d+ Ärzte mit VO im CRM · \d+ ohne Kontaktnummer$/).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText('Ärzte mit VO im CRM', { exact: true }).first(), 'column header').toBeVisible();
      await expect(page.getByText('Ohne Arzt mit VO im CRM', { exact: true }).first(), 'tab').toBeVisible();
      const t = await visibleText(page);
      const header = t.split('\n').find((l) => /Praxen · .*ohne Kontaktnummer/.test(l));
      console.log(`  header: ${header}`);
      expect(t.split('\n').map((s) => s.trim()), 'the old labels are gone').not.toContain('Ärzte');
      expect(t.split('\n').map((s) => s.trim())).not.toContain('Ohne Arzt');

      // The three fixtures under the tab, searched by their shared name part.
      await page.getByText('Ohne Arzt mit VO im CRM', { exact: true }).first().click({ timeout: 15_000 });
      const search = page.getByPlaceholder('Praxis suchen');
      await search.fill('FT4131P17');
      await search.press('Enter');
      await expect.poll(async () => (await visibleText(page)).split('\n').filter((l) => /^ZZ FT4131P17 Praxis( B| C)?$/.test(l.trim())).length, { timeout: 60_000 }).toBe(3);
      const lines = (await visibleText(page)).split('\n').map((s) => s.trim()).filter(Boolean);
      console.log(`  tab + search: ${lines.slice(lines.findIndex((l) => l.startsWith('BSNR'))).slice(0, 30).join(' | ')}`);
    } catch (e) {
      await page.screenshot({ path: test.info().outputPath('row3-list.png'), fullPage: true }).catch(() => {});
      throw e;
    } finally { await close(); }

    for (const id of Object.keys(FIXTURES)) {
      const { page: p, close: c } = await open(browser, `/practice/${id}/edit`, (x) => x.getByText('Praxis bearbeiten').first().isVisible().catch(() => false));
      try {
        await expect(p.getByText('Praxis bearbeiten').first()).toBeVisible({ timeout: 90_000 });
        await expect(p.getByText(/· 1 Arzt ·/).first(), `${id}: the title line counts all doctors`).toBeVisible({ timeout: 60_000 });
        await p.getByText('Ärzte', { exact: true }).first().click({ timeout: 15_000 }).catch(() => {});
        await expect(p.getByText('Ärzte in dieser Praxis').first()).toBeVisible({ timeout: 30_000 });
        const title = (await visibleText(p)).split('\n').find((l) => /· \d+ Ärzt?e? ·/.test(l) || /· 1 Arzt ·/.test(l));
        console.log(`  /practice/${id}/edit: "${title?.trim()}"`);
      } catch (e) {
        await p.screenshot({ path: test.info().outputPath(`row3-${id}.png`), fullPage: true }).catch(() => {});
        throw e;
      } finally { await c(); }
    }
  });
});
