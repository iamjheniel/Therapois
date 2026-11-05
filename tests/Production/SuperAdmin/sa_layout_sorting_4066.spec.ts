import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * PRODUCTION — RC 3.17 #4066 (PR #4175), the five layout/sorting rows; staging: sa_layout_sorting_4066.spec.ts.
 *
 * STRICTLY READ-ONLY. API calls are GETs plus the `/auth` login and the app's own `/token/refresh`. Every
 * browser context answers any other API request itself (418, never reaching production) except the body
 * searches (`POST …/search`, reads since #4070), and a test fails on any blocked request.
 * Row 4 uses a production insurer with `source: manual` (5 exist; IK 103600182 is the one picked).
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const MANUAL_IK = '103600182';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };

let rq: APIRequestContext; let tok = '';
async function all(order: string): Promise<any[]> {
  const out: any[] = [];
  for (let p = 1; p < 10; p++) {
    const r = await rq.get(`${API}/v2/practices?page=${p}&itemsPerPage=500&hasAnyNonPraxisVo=true&${order}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 180_000 });
    expect(r.status()).toBe(200);
    const b = await r.json(); const m = Array.isArray(b) ? b : b.member;
    out.push(...m);
    if (m.length < 500) break;
  }
  return out;
}


async function signedIn(browser: Browser, width: number, height: number) {
  const ctx = await browser.newContext({ viewport: { width, height }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request(); const path = new URL(r.url()).pathname;
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || /\/(auth|token\/refresh)$/.test(path) || (r.method() === 'POST' && /\/search$/.test(path))) return route.continue();
    blocked.push(`${r.method()} ${path}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const lr = await rq.post(`${API}/auth`, { data: SA });
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await lr.json()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  return { ctx, page, blocked };
}

const rect = (page: Page, text: string) => page.evaluate((t) => {
  const els = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e.textContent || '').trim() === t && (e as HTMLElement).getClientRects().length);
  return els.map((e) => { const r = e.getBoundingClientRect(); const h = e as HTMLElement; return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, sw: h.scrollWidth, cw: h.clientWidth, sh: h.scrollHeight, ch: h.clientHeight, text: h.innerText }; });
}, text);

test.describe('PRODUCTION #4066 admin tables fit, empty values sort last, filter link shows', () => {
  test.describe.configure({ mode: 'default' }); // each row passes or fails on its own
  test.setTimeout(400_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) {
      const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null);
      if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000));
    }
  });
  test.afterAll(async () => { await rq.dispose(); });

  test('row 1 — CRM "Heute bestellen" at 1920 px: 12 columns, "Details" and the whole "Anzeigen" visible, no sideways scroll', {
    tag: ['@SuperAdmin', '@Layout4066', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser, 1920, 1080);
    try {
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/^Heute bestellen \(\d+\)$/).first().click({ timeout: 120_000 });
    await expect(page.getByText('Anzeigen', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    await page.waitForTimeout(2_000);
    const headers = ['Name der Praxis', 'Telefon', 'Region', 'Arzt', 'Ausstehende Bestellungen', 'Max. Verzögerung Bestellung', 'Gesamt VOs', 'Tage seit letzter Bestellung', 'Vorlaufzeit', 'Letzte Aktivität', 'Nächste Aktivität', 'Details'];
    const geo = await page.evaluate((hs) => {
      const leaf = (t: string) => [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === t && (e as HTMLElement).getClientRects().length) as HTMLElement | undefined;
      const details = leaf('Details')!;
      // every scrolling ancestor of the header row
      const overflowing: string[] = [];
      for (let el: HTMLElement | null = details; el; el = el.parentElement) if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible') overflowing.push(`${el.tagName} ${el.scrollWidth}/${el.clientWidth}`);
      const buttons = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Anzeigen' && (e as HTMLElement).getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), right: Math.round(r.right) }; });
      return {
        headers: hs.map((h) => { const e = leaf(h); if (!e) return { h, found: false }; const r = e.getBoundingClientRect(); return { h, found: true, right: Math.round(r.right), clipped: e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1, lines: Math.round(r.height / parseFloat(getComputedStyle(e).lineHeight || '16')) }; }),
        overflowing, buttons, docScroll: document.documentElement.scrollWidth,
      };
    }, headers);
    console.log(`  headers: ${geo.headers.map((h: any) => `${h.h}${h.found ? `@${h.right}${h.clipped ? ' CLIPPED' : ''}` : ' MISSING'}`).join(' | ')}`);
    console.log(`  "Anzeigen" buttons: ${JSON.stringify(geo.buttons.slice(0, 3))} (${geo.buttons.length}); scrolling ancestors: ${JSON.stringify(geo.overflowing)}; document ${geo.docScroll}`);
    for (const h of geo.headers as any[]) {
      expect(h.found, `header "${h.h}"`).toBe(true);
      expect(h.right, `header "${h.h}" inside 1920`).toBeLessThanOrEqual(1920);
    }
    expect((geo.headers as any[]).find((h) => h.h === 'Max. Verzögerung Bestellung').clipped, '"Max. Verzögerung Bestellung" not cut').toBe(false);
    expect(geo.overflowing, 'no sideways scroll on the table').toEqual([]);
    expect(geo.docScroll).toBeLessThanOrEqual(1920);
    expect(geo.buttons.length).toBeGreaterThan(0);
    for (const b of geo.buttons) expect(b.right, '"Anzeigen" fully inside the window').toBeLessThanOrEqual(1920);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 2 — "Nächste Aktivität": practices without a next activity come last in BOTH directions (whole list + screen)', {
    tag: ['@SuperAdmin', '@Layout4066', '@ReadOnly'],
  }, async ({ browser }) => {
    for (const dir of ['asc', 'desc']) {
      const list = await all(`order[nextActivityDate]=${dir}`);
      const firstNull = list.findIndex((p) => !p.nextActivityDate);
      const datedAfterNull = list.slice(firstNull < 0 ? list.length : firstNull).filter((p) => p.nextActivityDate).length;
      const dates = list.filter((p) => p.nextActivityDate).map((p) => p.nextActivityDate as string);
      const monotone = dates.every((d, i) => i === 0 || (dir === 'asc' ? dates[i - 1] <= d : dates[i - 1] >= d));
      console.log(`  ${dir}: ${list.length} practices, ${dates.length} dated first (${dates[0]?.slice(0, 10)} … ${dates.at(-1)?.slice(0, 10)}), then ${list.length - dates.length} without; dated after the first empty: ${datedAfterNull}; dated part in order: ${monotone}`);
      expect(datedAfterNull, `${dir}: no dated practice after an empty one`).toBe(0);
      expect(monotone).toBe(true);
      expect(dates.length).toBeGreaterThan(0);
    }
    // Screen: tab "Alle", press the header — the first row carries a date, not a dash, both ways.
    const { ctx, page, blocked } = await signedIn(browser, 1920, 1080);
    try {
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/^Alle \(\d+\)$/).first().click({ timeout: 120_000 });
    await expect(page.getByText('Anzeigen', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    const sorts: string[] = [];
    page.on('request', (r) => { const m = decodeURIComponent(r.url()).match(/order\[nextActivityDate\]=\w+/); if (m) sorts.push(m[0]); });
    const seen: string[] = [];
    for (let k = 0; k < 2; k++) {
      // A repeat of a cached query sends no request, so the painted rows are the evidence.
      await page.getByText('Nächste Aktivität', { exact: true }).first().click({ timeout: 15_000 });
      await page.waitForTimeout(6_000);
      const url = sorts.at(-1) ?? '(served from cache)';
      const cells = await page.evaluate(() => {
        const head = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Nächste Aktivität') as HTMLElement;
        const hr = head.getBoundingClientRect();
        return [...document.querySelectorAll('body *')].filter((e) => {
          if (e.childElementCount || !(e as HTMLElement).getClientRects().length) return false;
          const r = e.getBoundingClientRect();
          return r.y > hr.bottom && Math.abs(r.x + r.width / 2 - (hr.x + hr.width / 2)) < hr.width;
        }).map((e) => (e.textContent || '').trim()).filter(Boolean).slice(0, 3);
      });
      console.log(`  screen click ${k + 1} (${url}): first cells ${JSON.stringify(cells)}`);
      expect(cells[0], 'the first row has a date').toMatch(/\d\d\.\d\d\./);
      seen.push(cells.join('|'));
    }
    expect(seen[0], 'the two clicks show different orders').not.toBe(seen[1]);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 3 — a leading blank does not move a practice to the top of the A–Z order', {
    tag: ['@SuperAdmin', '@Layout4066', '@ReadOnly'],
  }, async () => {
    const list = await all('order[name]=asc');
    const blanks = list.map((p, i) => ({ p, i })).filter(({ p }) => /^\s/.test(p.name));
    console.log(`  ${list.length} practices; first five: ${list.slice(0, 5).map((p) => JSON.stringify(p.name)).join(', ')}`);
    console.log(`  names with a leading blank: ${blanks.map(({ p, i }) => `${JSON.stringify(p.name)} @${i + 1} between ${JSON.stringify(list[i - 1]?.name)} and ${JSON.stringify(list[i + 1]?.name)}`).join('; ') || 'none'}`);
    expect(/^\s/.test(list[0].name), 'the list does not open on a blank-led name').toBe(false);
    for (const { p, i } of blanks) {
      const letter = p.name.trim()[0].toUpperCase();
      const near = [list[i - 1]?.name, list[i + 1]?.name].filter(Boolean).map((n: string) => n.trim()[0].toUpperCase());
      expect(near, `${JSON.stringify(p.name)} sits among the "${letter}" names`).toContain(letter);
    }
    // Production holds no blank-led name (checked 2026-11-03), so row 3's own case cannot occur here; the
    // check above re-arms itself the day one appears. Staging carries the fixture (" DFT317 Sortprobe").
    if (!blanks.length) test.info().annotations.push({ type: 'no fixture', description: 'no practice name starts with a blank on production' });
  });

  test('row 4 — Versicherungen at 1920 px: "Manuell hinzugefügt" fully readable, the pencil clear of it', {
    tag: ['@SuperAdmin', '@Layout4066', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser, 1920, 1080);
    try {
    await page.goto('/insurance-provider', { waitUntil: 'domcontentloaded' });
    const box = page.locator('input[data-testid="text-input-outlined"]').first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    await box.fill(MANUAL_IK);
    await box.press('Enter');
    await expect(page.getByText('Manuell hinzugefügt', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const g = await page.evaluate(() => {
      const chip = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Manuell hinzugefügt' && (e as HTMLElement).getClientRects().length) as HTMLElement;
      const cr = chip.getBoundingClientRect();
      // the pencil: a focusable element on the same row to the right of the chip
      const pens = [...document.querySelectorAll('[tabindex="0"]')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.width < 60 && Math.abs(r.y + r.height / 2 - (cr.y + cr.height / 2)) < 20 && r.x > cr.x - 10);
      const overlap = pens.some((r) => r.x < cr.right - 1 && r.right > cr.x + 1);
      return { chip: { x: Math.round(cr.x), right: Math.round(cr.right), sw: chip.scrollWidth, cw: chip.clientWidth, text: chip.innerText }, pens: pens.map((r) => [Math.round(r.x), Math.round(r.right)]), overlap };
    });
    console.log(`  chip ${JSON.stringify(g.chip)}; pencil(s) ${JSON.stringify(g.pens)}; overlap ${g.overlap}`);
    expect(g.chip.text).toBe('Manuell hinzugefügt');
    expect(g.chip.sw, 'the chip text is not cut').toBeLessThanOrEqual(g.chip.cw + 1);
    expect(g.pens.length, 'the row pencil is found').toBeGreaterThan(0);
    expect(g.overlap, 'the pencil does not cover the chip').toBe(false);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 5 — TO Verwaltung › Auslastung at 1280 px with "Rote Therapeut:innen": "Filter löschen" visible, filter row fits', {
    tag: ['@SuperAdmin', '@Layout4066', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, blocked } = await signedIn(browser, 1280, 900);
    try {
    await page.goto('/to-management', { waitUntil: 'domcontentloaded' });
    await page.getByText('Rote Therapeut:innen', { exact: true }).first().click({ timeout: 120_000 });
    await expect(page.getByText('Filter löschen', { exact: true }).first()).toBeAttached({ timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const link = (await rect(page, 'Filter löschen'))[0];
    const health = await page.evaluate(() => {
      const l = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && (e.textContent || '').startsWith('Therapeuten-Gesundheit')) as HTMLElement;
      const box = l.parentElement!.parentElement!.getBoundingClientRect();
      return { right: Math.round(box.right), text: l.parentElement!.parentElement!.innerText.replace(/\n/g, ' ') };
    });
    const doc = await page.evaluate(() => document.documentElement.scrollWidth);
    console.log(`  "Filter löschen" ${Math.round(link.x)}–${Math.round(link.right)}; "${health.text}" ends ${health.right}; document ${doc}`);
    expect(link.right, '"Filter löschen" inside the 1280 px window').toBeLessThanOrEqual(1280);
    expect(health.right).toBeLessThanOrEqual(1280);
    expect(doc, 'no sideways page scroll').toBeLessThanOrEqual(1280);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });
});
