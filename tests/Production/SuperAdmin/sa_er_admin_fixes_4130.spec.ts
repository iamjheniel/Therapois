import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext, type Browser } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * PRODUCTION — RC 3.17 #4130 (PR #4161); staging: sa_er_admin_fixes_4130.spec.ts.
 *
 * STRICTLY READ-ONLY. Each test runs in its own context that answers every non-GET API request itself (418,
 * never reaching production) except `/auth` and `/token/refresh`; the 403/500 refusals and failed loads are
 * produced by `page.route` in the browser. Each test asserts nothing was blocked beyond the faked saves, and
 * row 1 re-reads the ER afterwards. The fixture ER is the first active one on production (picked live).
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
let ER = 0;
const REFUSAL = 'Sie haben keine Berechtigung, diese Einrichtung zu ändern.';

let rq: APIRequestContext; let tok = '';
const get = async (p: string) => (await rq.get(`${API}${p}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 120_000 })).json();


async function signedIn(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, baseURL: 'https://app.therapios.de', storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request(); const path = new URL(r.url()).pathname;
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || /\/(auth|token\/refresh)$/.test(path) || (r.method() === 'POST' && /\/search$/.test(path))) return route.continue();
    blocked.push(`${r.method()} ${path}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  const lr = await rq.post(`${API}/auth`, { data: SA });
  await seedRefreshToken(page, (await lr.json()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  return { ctx, page, blocked };
}

async function openEdit(page: Page, id: number) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/ech/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('ech-field-name')).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => page.getByTestId('ech-field-name').inputValue(), { timeout: 60_000 }).not.toBe('');
}

test.describe('PRODUCTION #4130 ER admin: refused save, ID limit, counts, failed load, formal address', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(300_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) {
      const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null);
      if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000));
    }
    ER = ((await get('/elderly_care_homes?itemsPerPage=50')).member as any[]).find((e) => e.echId && e.name)!.id;
  });
  test.afterAll(async () => { await rq.dispose(); });

  test('row 1 — a 403 save answers at once and is sent once; a 500 is still retried (Out of Scope)', {
    tag: ['@SuperAdmin', '@ErAdmin4130', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser);
    try {
    const before = await get(`/elderly_care_homes/${ER}`);
    for (const [status, body] of [[403, { title: 'An error occurred', detail: 'Access Denied.', status: 403 }], [500, { title: 'An error occurred', detail: 'QA #4130 server error', status: 500 }]] as const) {
      const sent: number[] = [];
      await page.route(new RegExp(`api\\.app\\.therapios\\.de/elderly_care_homes/${ER}$`), async (route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        sent.push(Date.now());
        await route.fulfill({ status, contentType: 'application/ld+json', body: JSON.stringify(body) });
      });
      await openEdit(page, ER);
      await page.getByTestId('ech-field-name').fill(`${before.name} R`);
      const t0 = Date.now();
      await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
      if (status === 403) {
        await expect(page.getByText(REFUSAL).first()).toBeVisible({ timeout: 10_000 });
        const at = Date.now() - t0;
        await page.waitForTimeout(12_000);
        console.log(`  403: message after ${(at / 1000).toFixed(1)} s; PATCH sent ${sent.length}×`);
        expect(at).toBeLessThan(5_000);
        expect(sent.length, 'not sent again').toBe(1);
      } else {
        await page.waitForTimeout(25_000);
        console.log(`  500: PATCH sent ${sent.length}× in 25 s (${sent.map((x) => ((x - sent[0]) / 1000).toFixed(1)).join(', ')} s)`);
        expect(sent.length, 'a server error keeps its repeated attempts').toBeGreaterThan(1);
      }
      await page.unroute(new RegExp(`api\\.app\\.therapios\\.de/elderly_care_homes/${ER}$`));
    }
    expect((await get(`/elderly_care_homes/${ER}`)).name, 'the ER is unchanged').toBe(before.name);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 2 — "Einrichtungs-ID" shows "Zeichenlimit: 9" and a counter on the add and the edit form', {
    tag: ['@SuperAdmin', '@ErAdmin4130', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser);
    try {
    await page.route(/api\.app\.therapios\.de\/elderly_care_homes/, (route) => (route.request().method() === 'GET' ? route.fallback() : route.fulfill({ status: 422, contentType: 'application/ld+json', body: '{"violations":[]}' })));
    for (const path of ['/ech/add', `/ech/${ER}/edit`]) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      const id = page.getByTestId('ech-field-echId');
      await expect(id).toBeVisible({ timeout: 120_000 });
      if (path.includes('edit')) await expect.poll(() => id.inputValue(), { timeout: 60_000 }).not.toBe('');
      await expect(page.getByText('Zeichenlimit: 9', { exact: true }).first()).toBeVisible();
      const start = await id.inputValue();
      await expect(page.getByText(`${start.length}/9`, { exact: true }).first(), `${path}: counter for the stored value`).toBeVisible();
      await id.fill('');
      await id.pressSequentially('ABCDEFGHIJKL', { delay: 30 });
      const typed = await id.inputValue();
      await expect(page.getByText('9/9', { exact: true }).first()).toBeVisible();
      await id.fill('ABC');
      await expect(page.getByText('3/9', { exact: true }).first()).toBeVisible();
      console.log(`  ${path}: start "${start}" (${start.length}/9); 12 typed → "${typed}" 9/9; "ABC" → 3/9`);
      expect(typed).toBe('ABCDEFGHI');
    }
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 3 — the list says "Offene VOs" (open only), the edit subtitle "N VOs insgesamt" (all)', {
    tag: ['@SuperAdmin', '@ErAdmin4130', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser);
    try {
    // An ER whose VOs are all closed: open 0 on the list, a total > 0 on the edit page.
    const list = (await get('/elderly_care_homes?itemsPerPage=500')).member as any[];
    const zero = list.filter((e) => e.openPrescriptionsCount === 0);
    let pick: any = null; let total = 0;
    for (const e of zero.slice(0, 60)) {
      const n = (await get(`/prescriptions?itemsPerPage=1&elderlyCareHome=${e.id}`)).totalItems;
      if (n > 0 && n < 50) { pick = e; total = n; break; }
    }
    expect(pick, 'an ER with only closed VOs').toBeTruthy();
    await openEdit(page, pick.id);
    const subtitle = (await page.evaluate(() => document.body.innerText)).split('\n').find((l) => / VOs? insgesamt$/.test(l.trim()))?.trim();
    console.log(`  ER ${pick.id} "${pick.name}" (${pick.echId}): list "Offene VOs" ${pick.openPrescriptionsCount}, VOs in total ${total}; subtitle "${subtitle}"`);
    expect(subtitle).toBe(`${pick.name} · ${pick.echId} · ${total} ${total === 1 ? 'VO' : 'VOs'} insgesamt`);
    await page.goto('/ech', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('v2-header-openPrescriptionsCount')).toHaveText(/Offene VOs/, { timeout: 120_000 });
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('rows 4 + 5 — a failed load shows the error card (formal "Sie") with no 0 counts; a slow load shows the skeleton, no 0', {
    tag: ['@SuperAdmin', '@ErAdmin4130', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser);
    try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript(() => {
      try {
        localStorage.removeItem('therapios\\REACT_QUERY_OFFLINE_CACHE');
        for (const k of Object.keys(sessionStorage)) if (k.startsWith('echList')) sessionStorage.removeItem(k);
      } catch { /* ignore */ }
    });
    const zeros = async () => {
      const t = await page.evaluate(() => document.body.innerText);
      return {
        header: (t.match(/\d+ Einrichtungen · .*/) ?? [''])[0],
        tabs: await page.evaluate(() => [...document.querySelectorAll('[data-testid^="board-tab-count-"]')].filter((e) => (e as HTMLElement).getClientRects().length).map((e) => (e as HTMLElement).innerText)),
        footer: (t.match(/\d+[–-]\d+ von \d+/) ?? [''])[0],
        text: t,
      };
    };

    // Failed load.
    await page.route(/api\.app\.therapios\.de\/elderly_care_homes(\?|$)/, (route) => route.fulfill({ status: 500, contentType: 'application/ld+json', body: '{"title":"QA #4130 failed list"}' }));
    await page.goto('/ech', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Einrichtungen konnten nicht geladen werden').first()).toBeVisible({ timeout: 120_000 });
    const f = await zeros();
    console.log(`  failed: header "${f.header}", tabs ${JSON.stringify(f.tabs)}, footer "${f.footer}"; formal ${f.text.includes('Bitte versuchen Sie es erneut.')}, informal ${f.text.includes('Bitte versuche es erneut')}`);
    expect(f.header, 'no header count').not.toMatch(/^0 Einrichtungen/);
    expect(f.tabs.filter((x) => x.trim() === '0'), 'no tab reads 0').toEqual([]);
    expect(f.footer, 'no "0 von 0" footer').not.toMatch(/von 0$/);
    expect(f.text).toContain('Bitte versuchen Sie es erneut.');
    expect(f.text).not.toContain('Bitte versuche es erneut');
    await page.unroute(/api\.app\.therapios\.de\/elderly_care_homes(\?|$)/);

    // Slow load: hold each list read 6 s (the app gives a read up after ~9 s and retries) and look while it loads.
    await page.route(/api\.app\.therapios\.de\/elderly_care_homes(\?|$)/, async (route) => { await new Promise((z) => setTimeout(z, 6_000)); await route.fallback(); });
    await page.goto('/ech', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Einrichtungen (ER)').first()).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const s = await zeros();
    console.log(`  loading: header "${s.header}", tabs ${JSON.stringify(s.tabs)}, footer "${s.footer}"; header row ${await page.getByTestId('v2-header-name').count()}`);
    expect(s.header).not.toMatch(/^0 Einrichtungen/);
    expect(s.tabs.filter((x) => x.trim() === '0')).toEqual([]);
    expect(s.footer).not.toMatch(/von 0$/);
    await expect(page.getByText(/^\d+ Einrichtungen · /).first(), 'the real counts arrive').toBeVisible({ timeout: 120_000 });
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });
});
