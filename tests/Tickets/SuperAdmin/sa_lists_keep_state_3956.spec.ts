import { test, expect, type APIRequestContext, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3956 (PR #4013 + the AC1 fix PR #4077, both into `release/3.16.0`) — admin lists come back as
 * the admin left them, VO numbers in the Patients list open the VO, and the CRM "Ausstehende
 * Bestellungen" column follows the Therapist filter.
 *
 * Run as a REGULAR Admin (the ticket's role). WRITES only to the PM's own test records — ER 285, practice
 * 1653, insurer 1096, ICD code 46288 (ZZ99.56) and doctor 2043 — by appending " Q" to one text field
 * through the form's own "Speichern"; each is put back through the API in a `finally`. Every other record
 * is only opened and left with "Abbrechen". AC2/AC3 only read.
 *
 * Evidence per list: the search box value, the pager text and the painted rows before the item was opened
 * and after "Abbrechen" / "Speichern"; plus a filter (or a sort) per list where one exists, and page 2.
 */

const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;
const SA = STAGING_CREDENTIALS.superadmin;
const SARA = 24;
const CARD = 'followupStatus=order&orderingStatus=By%20Admin&exists[practice]=true&excludeSelfManaged=true&excludeDischargeVos=true';

async function token(request: APIRequestContext, c: { email: string; password: string }) {
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: c.email, password: c.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) return r.json() as Promise<{ token: string; refresh_token: string }>;
    await new Promise((z) => setTimeout(z, 10_000));
  }
  throw new Error(`login failed for ${c.email}`);
}
async function api(request: APIRequestContext) {
  const { token: t } = await token(request, SA);
  const H = { Authorization: `Bearer ${t}`, Accept: 'application/ld+json' };
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: H, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const patch = (path: string, data: unknown) => request.patch(`${API}${path}`, { headers: { ...H, 'Content-Type': 'application/merge-patch+json' }, data, timeout: 120_000 });
  return { get, patch };
}
const members = (b: any): any[] => (Array.isArray(b) ? b : b.member);

async function adminPage(browser: Browser, request: APIRequestContext, width = 1440, height = 900): Promise<Page> {
  const { refresh_token } = await token(request, ADMIN);
  const ctx = await browser.newContext({ viewport: { width, height }, baseURL: 'https://staging.therapios.de' });
  await seedRefreshToken(ctx, refresh_token, { once: true }); // reload-safe
  return ctx.newPage();
}

const leaves = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('#root *')]
  .filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent)
  .map((e) => (e.textContent || '').trim()).filter(Boolean));

// ───────────────────────────── AC1: the five admin lists ─────────────────────────────

type ListCase = {
  name: string; route: string; search: string; term: string;
  lastHeader: string; // the last column header; painted rows follow it
  filter?: (page: Page) => Promise<string>; // applies a filter/sort, returns its label for the log
  field: string; // the edit form's text field the save changes
  record: { path: string; key: string };
  rowName: (v: string) => string; // how the saved value is painted in the list
};

const ICON_ROW = async (page: Page, _rowText?: string) => {
  const rowText = undefined as string | undefined; // the searched list holds one row; page 2 takes the first
  // The pencil of Versicherungen / ICD / Arzt is an empty focusable div at the row's right end (Arzt has a
  // second one, delete, further right — the leftmost is the pencil).
  const pt = await page.evaluate((txt) => {
    const cells = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent && (e.textContent || '').trim());
    const anchor = txt ? cells.find((e) => (e.textContent || '').trim().includes(txt)) : null;
    const icons = [...document.querySelectorAll('[tabindex="0"]')].filter((e) => (e as HTMLElement).offsetParent && !(e.textContent || '').trim() && e.getBoundingClientRect().x > 1150 && e.getBoundingClientRect().width < 60);
    const ay = anchor ? anchor.getBoundingClientRect().y + anchor.getBoundingClientRect().height / 2 : null;
    const row = icons.filter((e) => { const r = e.getBoundingClientRect(); return r.y > 250 && (ay === null || Math.abs(r.y + r.height / 2 - ay) < 30); })
      .sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y || a.getBoundingClientRect().x - b.getBoundingClientRect().x);
    const r = row[0]?.getBoundingClientRect();
    return r ? [r.x + r.width / 2, r.y + r.height / 2] : null;
  }, rowText ?? null);
  expect(pt, `a pencil on the row ${rowText ?? '(first)'}`).not.toBeNull();
  await page.mouse.click(pt![0], pt![1]);
};
const MENU_ROW = async (page: Page, rowText?: string) => {
  const btn = rowText ? page.locator(`button[aria-label="Aktionen für ${rowText}"]`).filter({ visible: true }).first() : page.locator('button[aria-label^="Aktionen für"]').filter({ visible: true }).first();
  await btn.click({ timeout: 30_000 });
  await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
};

/** Opens a "<label>" picker (button or text trigger) and chooses `option`, typing `typed` first when given. */
async function pick(page: Page, trigger: string, option: string, typed?: string) {
  await page.getByText(trigger, { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
  await page.waitForTimeout(1_500);
  if (typed) {
    const box = page.locator('input[placeholder="Suchen"], input[placeholder*="uchen"]').filter({ visible: true }).last();
    await box.pressSequentially(typed, { delay: 80, timeout: 30_000 });
    await page.waitForTimeout(3_000);
  }
  await page.getByText(option, { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
  await page.waitForTimeout(3_000);
}

const CASES: ListCase[] = [
  {
    name: 'Einrichtungen (ER)', route: '/ech', search: 'input[placeholder="Name oder ER-ID"]', term: 'FT3956', lastHeader: 'Status',
    filter: async (p) => { await pick(p, 'Status: Alle', 'Aktiv'); return 'Status: Aktiv'; },
    field: '[data-testid="ech-field-name"]', record: { path: '/elderly_care_homes/285', key: 'name' }, rowName: (v) => v,
  },
  {
    name: 'Praxis Nachverfolgung CRM', route: '/practice', search: 'input[placeholder="Praxis suchen"]', term: 'FT3956P16', lastHeader: 'Merkmale',
    filter: async (p) => { await pick(p, 'Region: Alle', 'Berlin / Brandenburg'); return 'Region: Berlin / Brandenburg'; },
    field: 'input[aria-label="Praxis Name"]', record: { path: '/practices/1653', key: 'name' }, rowName: (v) => v,
  },
  {
    name: 'Versicherungen', route: '/insurance-provider', search: 'input[data-testid="text-input-outlined"]', term: 'FT3956P16', lastHeader: 'Quelle',
    filter: async (p) => { await p.getByText('IK Nummer', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 }); await p.waitForTimeout(3_000); return 'sort IK Nummer'; },
    field: 'input[data-testid="text-input-outlined"]', record: { path: '/insurance_providers/1096', key: 'name' }, rowName: (v) => v,
  },
  {
    name: 'ICD-Code Verwaltung', route: '/icd-code', search: 'input[data-testid="text-input-outlined"]', term: 'ZZ99.56', lastHeader: 'Aktionen',
    filter: async (p) => { await pick(p, 'Alle Therapiebereiche', 'Physiotherapie'); return 'Therapiebereich Physiotherapie'; },
    field: 'input[placeholder="Geben Sie die Beschreibung ein"]', record: { path: '/icd_codes/46288', key: 'description' }, rowName: (v) => v,
  },
  {
    name: 'Arzt Management', route: '/arzt-management', search: 'input[data-testid="text-input-outlined"]', term: 'FT3917P16', lastHeader: 'Aktion',
    filter: async (p) => { await pick(p, 'Alle Praxen', 'ZZ FT3917P16', 'FT3917'); return 'Praxis ZZ FT3917P16'; },
    field: 'input[placeholder="Geben Sie den Vornamen ein"]', record: { path: '/doctors/2043', key: 'firstName' }, rowName: (v) => v,
  },
];

async function listState(page: Page, c: ListCase) {
  const l = await leaves(page);
  const i = l.lastIndexOf(c.lastHeader);
  const j = l.findIndex((t, k) => k > i && /^Zeilen/.test(t));
  const pager = l.find((t) => /^\d+\s*[–-]\s*\d+ (von|of) \d+$/.test(t)) ?? '';
  const rows = l.slice(i + 1, j).filter((t) => !/^[↕↑↓]$/.test(t) && !/^[\u{F0000}-\u{FFFFF}]+$/u.test(t)).join(' | ');
  const search = await page.locator(c.search).filter({ visible: true }).first().inputValue({ timeout: 10_000 }).catch(() => '(none)');
  return { search, pager, rows };
}
async function waitForList(page: Page, c: ListCase) {
  await page.locator(c.search).filter({ visible: true }).first().waitFor({ timeout: 180_000 });
  await expect.poll(async () => (await listState(page, c)).pager, { timeout: 120_000 }).toMatch(/\d/);
  await page.waitForTimeout(2_000);
}
async function doSearch(page: Page, c: ListCase) {
  const box = page.locator(c.search).filter({ visible: true }).first();
  await box.pressSequentially(c.term, { delay: 80, timeout: 30_000 });
  await box.press('Enter');
  await expect.poll(async () => (await listState(page, c)).pager, { timeout: 60_000 }).toMatch(/^1\s*[–-]\s*\d+ (von|of) [1-9]$/);
  await page.waitForTimeout(2_000);
}
const opener = (c: ListCase) => (c.route === '/ech' || c.route === '/practice' ? MENU_ROW : ICON_ROW);
async function backToList(page: Page, c: ListCase, before: Awaited<ReturnType<typeof listState>>, what: string) {
  await expect.poll(() => new URL(page.url()).pathname.replace(/\/$/, ''), { timeout: 60_000, message: `${what}: back on ${c.route}` }).toBe(c.route);
  await waitForList(page, c);
  await expect.poll(() => listState(page, c), { timeout: 60_000, message: `${c.name} — ${what}: search, page and rows as before` }).toEqual(before);
}

test.describe('#3956 lists keep their state, VO numbers open the VO, Pending orders follow the Therapist filter', () => {
  test.describe.configure({ mode: 'default' }); // independent records — one failure must not hide the rest

  for (const c of CASES) {
    test(`AC1 ${c.name} — search + filter kept after "Abbrechen" and after "Speichern"; page kept after "Abbrechen"`, {
      tag: ['@SuperAdmin', '@ListsKeepState3956', '@Mutating'],
    }, async ({ browser, request }) => {
      test.setTimeout(600_000);
      const { get, patch } = await api(request);
      const original = (await get(c.record.path))[c.record.key] as string;
      const saved = `${original} Q`;
      const page = await adminPage(browser, request);
      const writes: string[] = [];
      page.on('response', (r) => { const q = r.request(); if (q.url().startsWith(API) && !['GET', 'OPTIONS'].includes(q.method()) && !/\/token\/refresh|\/auth$/.test(q.url())) writes.push(`${q.method()} ${q.url().slice(API.length)} ${r.status()}`); });
      try {
        await page.goto(c.route, { waitUntil: 'domcontentloaded' });
        await waitForList(page, c);
        const filterLabel = c.filter ? await c.filter(page) : 'none';
        await doSearch(page, c);
        const before = await listState(page, c);
        console.log(`  ${c.name} [${filterLabel}] before: search "${before.search}", ${before.pager}, rows ${before.rows.slice(0, 160)}`);
        expect(before.rows, 'the test record is listed').toContain(original);

        // 1. open → Abbrechen
        await opener(c)(page, original);
        await page.locator(c.field).filter({ visible: true }).first().waitFor({ timeout: 120_000 });
        console.log(`    opened ${new URL(page.url()).pathname}`);
        await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
        await backToList(page, c, before, '"Abbrechen"');
        expect(writes, '"Abbrechen" sends nothing').toEqual([]);

        // 2. open → change → Speichern
        await opener(c)(page, original);
        const field = page.locator(c.field).filter({ visible: true }).first();
        await field.waitFor({ timeout: 120_000 });
        await expect(field).toHaveValue(original, { timeout: 30_000 });
        await field.click();
        await page.keyboard.press('End');
        await field.pressSequentially(' Q', { delay: 60 });
        await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
        const after = { ...before, rows: before.rows.split(c.rowName(original)).join(c.rowName(saved)) };
        await backToList(page, c, after, '"Speichern"');
        const toast = (await leaves(page)).filter((t) => /aktualisiert|gespeichert|updated/i.test(t));
        console.log(`    saved: ${writes.join(', ')}; toast ${JSON.stringify(toast)}; list "${(await listState(page, c)).search}", ${(await listState(page, c)).pager}`);
        expect(writes.length, 'the save wrote').toBeGreaterThan(0);
        expect(writes.every((w) => / 20\d$/.test(w)), `every write answered 2xx: ${writes}`).toBe(true);
        expect((await get(c.record.path))[c.record.key], 'the API holds the saved value').toBe(saved);
      } finally {
        const now = (await get(c.record.path))[c.record.key];
        if (now !== original) {
          const r = await patch(c.record.path, { [c.record.key]: original });
          console.log(`    restore ${c.record.path} ${c.record.key} → "${original}": ${r.status()}`);
          expect(r.ok()).toBe(true);
        }
      }

      // 3. page 2, unfiltered and unsearched — a record that is not ours is opened and cancelled only.
      const p2 = await adminPage(browser, request);
      const w2: string[] = [];
      p2.on('request', (q) => { if (q.url().startsWith(API) && !['GET', 'OPTIONS'].includes(q.method()) && !/\/token\/refresh|\/auth$/.test(q.url())) w2.push(`${q.method()} ${q.url()}`); });
      await p2.goto(c.route, { waitUntil: 'domcontentloaded' });
      await waitForList(p2, c);
      const next = p2.locator('button[aria-label="Nächste Seite"], button[aria-label="chevron-right"]').filter({ visible: true }).first();
      await next.click({ timeout: 30_000 });
      await expect.poll(async () => (await listState(p2, c)).pager, { timeout: 60_000 }).toMatch(/^(11|26)\s*[–-]/);
      await p2.waitForTimeout(2_000);
      const pg = await listState(p2, c);
      console.log(`    page 2: ${pg.pager}, first rows ${pg.rows.slice(0, 100)}`);
      await opener(c)(p2);
      await p2.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 120_000 });
      await p2.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
      await backToList(p2, c, pg, 'page 2 "Abbrechen"');
      expect(w2, 'page 2: nothing written').toEqual([]);

      if (c.route === '/arzt-management') {
        // PR #4077: a stored practice outside the drop-down's first page keeps its label across a reload.
        await p2.goto(c.route, { waitUntil: 'domcontentloaded' });
        await waitForList(p2, c);
        await c.filter!(p2);
        await expect.poll(async () => (await listState(p2, c)).pager, { timeout: 60_000 }).toMatch(/^1-\d+ of [1-9]$/);
        const filtered = await listState(p2, c);
        await p2.reload({ waitUntil: 'domcontentloaded' });
        await waitForList(p2, c);
        await expect.poll(async () => (await leaves(p2)).includes('ZZ FT3917P16') && !(await leaves(p2)).includes('Alle Praxen'), { timeout: 60_000, message: 'after a reload the drop-down reads the practice' }).toBe(true);
        expect((await listState(p2, c)).pager, 'and the list is still cut to it').toBe(filtered.pager);
        console.log(`    reload: drop-down "ZZ FT3917P16", ${filtered.pager}`);
      }
      await p2.context().close();
      await page.context().close();
    });
  }

  // ───────────────────── AC1 Patients row + AC2: VO numbers open the VO ─────────────────────

  test('AC1 Patients + AC2 — each VO number of "VOs ohne Versichertenstatus" opens its own VO; "Zurück" keeps filter, search and page', {
    tag: ['@SuperAdmin', '@ListsKeepState3956', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const { get } = await api(request);
    const vos = members(await get('/prescriptions?prescriptionId[]=117090-1&prescriptionId[]=117090-2&prescriptionId[]=117090-3'));
    const idOf = new Map(vos.map((v: any) => [v.prescriptionId, v.id]));
    console.log(`  patient 117090 VOs: ${[...idOf].map(([n, i]) => `${n}=${i}`).join(', ')}`);
    expect(idOf.size).toBe(3);
    // The filter's label paints the option alone ("Offene GKV-VO ohne V…"); 1920 puts the VO column on screen.
    const page = await adminPage(browser, request, 1920, 1080);
    const writes: string[] = [];
    page.on('request', (q) => { if (q.url().startsWith(API) && !['GET', 'OPTIONS'].includes(q.method()) && !/\/token\/refresh|\/auth$|detect-lhb-bvb|check-creation-validation|preview-creation-validation|duplicate-check/.test(q.url())) writes.push(`${q.method()} ${q.url()}`); });
    const box = () => page.locator('input[data-testid="text-input-outlined"]').filter({ visible: true }).first();
    const state = async () => {
      const l = await leaves(page);
      return {
        filter: l.find((t) => /^(Abrechnungsdaten:|Offene GKV-VO)/.test(t)) ?? '',
        search: await box().inputValue().catch(() => '(none)'),
        pager: l.find((t) => /^\d+-\d+ of \d+$/.test(t)) ?? '',
        rows: l.slice(l.lastIndexOf('Aktion') + 1, l.findIndex((t) => t === 'Zeilen pro Seite')).filter((t) => !/^[\u{F0000}-\u{FFFFF}]+$/u.test(t)).join(' | '),
      };
    };
    await page.goto('/patient-management', { waitUntil: 'domcontentloaded' });
    await box().waitFor({ timeout: 180_000 });
    await expect.poll(async () => (await state()).pager, { timeout: 120_000 }).toMatch(/of \d/);
    await pick(page, 'Abrechnungsdaten: Alle', 'Offene GKV-VO ohne Versichertenstatus');
    await expect.poll(async () => (await state()).filter, { timeout: 60_000 }).toContain('Offene GKV-VO ohne Versichertenstatus');
    await expect.poll(async () => (await state()).pager, { timeout: 120_000 }).toMatch(/of \d/);
    const unsearched = await state();
    await box().pressSequentially('FT3956P16', { delay: 80 });
    await box().press('Enter');
    await expect.poll(async () => (await state()).pager, { timeout: 60_000 }).toMatch(/^1-\d+ of [1-9]$/);
    await page.waitForTimeout(2_000);
    const before = await state();
    console.log(`  filtered + searched: ${JSON.stringify(before)} (filter alone: ${unsearched.pager})`);
    expect(before.rows).toContain('Mehrfach');

    for (const n of ['117090-2', '117090-1', '117090-3']) {
      const link = page.getByText(n, { exact: true }).filter({ visible: true });
      await expect(link, `AC2: ${n} is its own element`).toHaveCount(1, { timeout: 30_000 });
      await link.click({ timeout: 30_000 });
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 60_000, message: `AC2: ${n} opens its own VO` }).toBe(`/vo-management/${idOf.get(n)}/edit`);
      await expect(page.getByText(new RegExp(`\\[${n}\\]`)).filter({ visible: true }).first()).toBeVisible({ timeout: 120_000 });
      console.log(`    ${n} → ${page.url().replace('https://staging.therapios.de', '')}`);
      await page.getByRole('link', { name: '‹ Zurück' }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await expect.poll(() => new URL(page.url()).pathname.replace(/\/$/, ''), { timeout: 60_000 }).toBe('/patient-management');
      await expect.poll(state, { timeout: 120_000, message: `AC1: back from ${n} with filter, search and rows` }).toEqual(before);
    }

    // Page 2 of the filter alone, in a fresh tab (the search box locks after a search — Out of Scope).
    const p2 = await adminPage(browser, request, 1920, 1080);
    const b2 = () => p2.locator('input[data-testid="text-input-outlined"]').filter({ visible: true }).first();
    const st2 = async () => { const l = await leaves(p2); return { filter: l.find((t) => /^(Abrechnungsdaten:|Offene GKV-VO)/.test(t)) ?? '', search: await b2().inputValue().catch(() => '(none)'), pager: l.find((t) => /^\d+-\d+ of \d+$/.test(t)) ?? '', rows: l.slice(l.lastIndexOf('Aktion') + 1, l.findIndex((t) => t === 'Zeilen pro Seite')).filter((t) => !/^[\u{F0000}-\u{FFFFF}]+$/u.test(t)).join(' | ') }; };
    await p2.goto('/patient-management', { waitUntil: 'domcontentloaded' });
    await b2().waitFor({ timeout: 180_000 });
    await expect.poll(async () => (await st2()).pager, { timeout: 120_000 }).toMatch(/of \d/);
    await pick(p2, 'Abrechnungsdaten: Alle', 'Offene GKV-VO ohne Versichertenstatus');
    await expect.poll(async () => (await st2()).filter, { timeout: 60_000 }).toContain('Offene GKV-VO');
    await p2.locator('button[aria-label="chevron-right"]').filter({ visible: true }).first().click({ timeout: 30_000 });
    await expect.poll(async () => (await st2()).pager, { timeout: 60_000 }).toMatch(/^11-20 of/);
    await p2.waitForTimeout(2_000);
    const pg = await st2();
    const firstVo = (await leaves(p2)).find((t, i, l) => i > l.lastIndexOf('Aktion') && /^\d+-\d+(, |$)/.test(t))!.split(',')[0].trim();
    console.log(`  page 2: ${pg.pager}; opening ${firstVo}`);
    await p2.getByText(firstVo, { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await expect.poll(() => new URL(p2.url()).pathname, { timeout: 60_000 }).toMatch(/^\/vo-management\/\d+\/edit$/);
    await expect(p2.getByText(new RegExp(`\\[${firstVo}\\]`)).filter({ visible: true }).first()).toBeVisible({ timeout: 120_000 });
    await p2.getByRole('link', { name: '‹ Zurück' }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await expect.poll(st2, { timeout: 120_000, message: 'AC1: page 2 and the filter kept' }).toEqual(pg);
    expect(writes, 'nothing written').toEqual([]);
    await p2.context().close();
    await page.context().close();
  });

  // ───────────────────── AC3: Pending orders follow the Therapist filter ─────────────────────

  test('AC3 — with the Therapist filter "Ausstehende Bestellungen" (and "Max. Verzögerung") count only that therapist\'s VOs; without it the practice', {
    tag: ['@SuperAdmin', '@ListsKeepState3956', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const { get } = await api(request);
    const berlinDay = (d: string | Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(d));
    const today = berlinDay(new Date());
    const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
    const maxDelay = (vs: any[]) => { const w = vs.flatMap((v) => { const u = v.postponedUntil ? berlinDay(v.postponedUntil) : null; if (u && u > today) return []; return [days(u ?? berlinDay(v.orderDate), today)]; }); return w.length ? Math.max(...w) : null; };
    const allVos = async (q: string) => { const out: any[] = []; for (let p = 1; ; p++) { const b = await get(`/prescriptions?${q}&itemsPerPage=100&page=${p}`); out.push(...b.member); if (out.length >= b.totalItems || !b.member.length) return out; } };

    const scoped = members(await get(`/v2/practices?page=1&itemsPerPage=100&order[maxOrderDelay]=desc&practiceTodayOrder=true&hasCrmPrescriptions=true&hasCrmPrescriptions[therapistId][]=${SARA}&therapist=${SARA}`));
    const whole = members(await get('/v2/practices?page=1&itemsPerPage=400&practiceTodayOrder=true&hasCrmPrescriptions=true'));
    const wrong: string[] = []; let differs = 0;
    for (const p of scoped) {
      const sara = await allVos(`practice.id=${p.id}&followupStatus=order&orderingStatus=By%20Admin&excludeDischargeVos=true&includePostponed=true&therapist[]=${SARA}`);
      const every = await allVos(`practice.id=${p.id}&followupStatus=order&orderingStatus=By%20Admin&excludeDischargeVos=true&includePostponed=true`);
      const cnt = (await get(`/prescriptions?itemsPerPage=1&${CARD}&therapist[]=${SARA}&practice=${p.id}`)).totalItems;
      const cntAll = (await get(`/prescriptions?itemsPerPage=1&${CARD}&practice=${p.id}`)).totalItems;
      const w = whole.find((x) => x.id === p.id);
      if (w && (w.pendingOrders !== p.pendingOrders || w.maxOrderDelay !== p.maxOrderDelay)) differs++;
      const line = `${p.id} ${p.name.slice(0, 34)}: Sara ${p.pendingOrders}/${p.maxOrderDelay} (derived ${cnt}/${maxDelay(sara)}) · practice ${w?.pendingOrders}/${w?.maxOrderDelay} (derived ${cntAll}/${maxDelay(every)})`;
      console.log(`    ${line}`);
      if (p.pendingOrders !== cnt || p.maxOrderDelay !== maxDelay(sara) || (w && (w.pendingOrders !== cntAll || w.maxOrderDelay !== maxDelay(every)))) wrong.push(line);
    }
    const card = (await get(`/prescriptions?itemsPerPage=1&${CARD}&therapist[]=${SARA}`)).totalItems;
    const sum = scoped.reduce((s, p) => s + p.pendingOrders, 0);
    console.log(`  ${scoped.length} practices for Sara; column sum ${sum} = card population ${card}; ${differs} rows differ from the practice-wide value`);
    expect(wrong, 'every row equals its derivation').toEqual([]);
    expect(sum, 'column and card describe one set of VOs').toBe(card);
    expect(differs, 'anti-vacuity: some practice holds other therapists\' orders').toBeGreaterThan(0);

    // On screen, at 1920 (the "Fertig" button is cut off at 1280 — PM observation, re-measured below).
    const page = await adminPage(browser, request, 1920, 1080);
    const lists: string[] = [];
    page.on('request', (q) => { if (q.url().includes('/v2/practices?') || q.url().includes('/prescriptions?')) lists.push(decodeURIComponent(q.url().split('.de')[1])); });
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/^Heute bestellen \(\d+\)$/).first().waitFor({ timeout: 240_000 });
    const rows = async () => {
      const l = await leaves(page);
      const i = l.lastIndexOf('Details'); const j = l.indexOf('Zeilen pro Seite', i);
      const body = l.slice(i + 1, j); const out: { name: string; pending: number; delay: number }[] = [];
      let start = 0;
      body.forEach((t, k) => { if (t === 'Anzeigen') { const r = body.slice(start, k); const lt = r.findIndex((x) => /^\d+ · /.test(x)); if (lt > 3) out.push({ name: r[0], pending: Number(r[lt - 4]), delay: Number(r[lt - 3]) }); start = k + 1; } });
      return out;
    };
    await expect.poll(async () => (await rows()).length, { timeout: 180_000 }).toBeGreaterThan(5);
    const tabCount = async () => (await leaves(page)).find((t) => /^Heute bestellen \(\d+\)$/.test(t));
    const cardVal = async () => { const l = await leaves(page); return Number(l[l.indexOf('Ausstehende Bestellungen') - 1]); };
    const t0 = await tabCount(); const c0 = await cardVal();
    console.log(`  unfiltered: ${t0}, card ${c0}, rows ${JSON.stringify((await rows()).slice(0, 4))}`);
    const mark = lists.length;
    await page.getByText('Therapist: (Select)', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await page.waitForTimeout(1_500);
    await page.locator('input').filter({ visible: true }).last().pressSequentially('Sara', { delay: 80 });
    await page.waitForTimeout(3_000);
    await page.getByText('Sara Fischer', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
    await page.getByText('Fertig', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
    await expect.poll(tabCount, { timeout: 180_000 }).toBe(`Heute bestellen (${scoped.length})`);
    await expect.poll(async () => (await rows()).length, { timeout: 120_000 }).toBe(Math.min(10, scoped.length));
    const painted = await rows();
    const c1 = await cardVal();
    console.log(`  Sara: ${await tabCount()}, card ${c1}, rows ${JSON.stringify(painted)}`);
    for (const r of painted) {
      const a = scoped.find((p) => p.name.replace(/\s+/g, ' ').trim() === r.name.replace(/\s+/g, ' ').trim());
      expect(a, `painted row ${r.name} is a Sara practice`).toBeTruthy();
      expect([r.pending, r.delay], `${r.name}: painted = served (Sara)`).toEqual([a!.pendingOrders, a!.maxOrderDelay]);
    }
    const listReq = lists.slice(mark).filter((u) => u.startsWith('/v2/practices?') && u.includes('practiceTodayOrder')).at(-1) ?? '';
    console.log(`  list request: ${listReq}`);
    expect(listReq, 'the list is scoped to the therapist').toContain(`hasCrmPrescriptions[therapistId][]=${SARA}`);
    for (const n of ['Nervenzentrum Potsdam', 'Dr.med. Martin Schühle', 'JhenQA Medical Center']) {
      const s = scoped.find((p) => p.name.startsWith(n)); const w = whole.find((p) => p.name.startsWith(n));
      console.log(`    ticket table: ${n} — practice ${w?.pendingOrders}, Sara ${s?.pendingOrders}`);
    }
    await page.context().close();

    // 1280: is "Fertig" reachable? (PM observation; not an AC)
    const narrow = await adminPage(browser, request, 1280, 900);
    await narrow.goto('/crm', { waitUntil: 'domcontentloaded' });
    await narrow.getByText(/^Heute bestellen \(\d+\)$/).first().waitFor({ timeout: 240_000 });
    await narrow.getByText('Therapist: (Select)', { exact: true }).filter({ visible: true }).first().click({ timeout: 60_000 });
    await narrow.waitForTimeout(3_000);
    const box = await narrow.getByText('Fertig', { exact: true }).last().boundingBox();
    console.log(`  1280 px: "Fertig" at ${JSON.stringify(box)} (viewport 1280)`);
    await narrow.context().close();
  });
});
