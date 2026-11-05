import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };

/**
 * RC 3.17 #4070 (PR #4101) — text typed into six admin searches must not be part of ANY request address
 * (the access log keeps addresses); each search still finds what it found before.
 *
 * Every request the page sends is logged (address + body). For each typed term the check is twofold:
 *  - no address contains the term or any word of it (≥ 3 letters), raw, URL-decoded or percent-encoded;
 *  - at least one request carries the term in its BODY (so the search really went out — a search that sent
 *    nothing would pass the first check vacuously).
 * Then the screen must show the expected result. READ-ONLY; terms are FT test names only
 * (patient 96530900 "Jördis Ft317-Müllerhöfer", VO 96530900-1; "O'Brien FT4069" patients with an apostrophe).
 */

type Req = { method: string; url: string; body: string };

function arm(page: Page): Req[] {
  const log: Req[] = [];
  page.on('request', (r) => { if (/therapios\.de/.test(r.url())) log.push({ method: r.method(), url: r.url(), body: r.postData() ?? '' }); });
  return log;
}

function leaks(log: Req[], term: string): string[] {
  const words = [term, ...term.split(/[\s\-']+/).filter((w) => w.length >= 3)].map((w) => w.toLowerCase());
  return log.filter((r) => {
    const raw = r.url.toLowerCase();
    let dec = raw; try { dec = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    return words.some((w) => raw.includes(w) || dec.includes(w) || raw.includes(encodeURIComponent(w).toLowerCase()));
  }).map((r) => `${r.method} ${r.url}`);
}

/** Every search body the screens sent, kept for the AC2 replay against the old address form. */
const sent: { path: string; query: string; body: any }[] = [];

const carried = (log: Req[], term: string) => log.filter((r) => r.body.includes(term) || r.body.includes(JSON.stringify(term).slice(1, -1)));

async function check(log: Req[], mark: number, term: string, label: string) {
  await expect.poll(() => carried(log.slice(mark), term).length, { timeout: 60_000, message: `${label}: the search for "${term}" went out` }).toBeGreaterThan(0);
  await new Promise((z) => setTimeout(z, 1_500));
  const fresh = log.slice(mark);
  const via = carried(fresh, term).map((r) => `${r.method} ${new URL(r.url).pathname}`);
  for (const r of carried(fresh, term)) { const u = new URL(r.url); try { sent.push({ path: u.pathname, query: u.search.slice(1), body: JSON.parse(r.body) }); } catch { /* not JSON */ } }
  const bad = leaks(fresh, term);
  console.log(`  ${label} "${term}": ${fresh.length} requests, term in the body of ${[...new Set(via)].join(', ')}; in an address: ${bad.length}`);
  expect(bad, `${label}: "${term}" in a request address`).toEqual([]);
}

const visible = (page: Page, text: string | RegExp) => page.getByText(text).filter({ visible: true }).first();

test.describe('#4070 typed patient names stay out of request addresses', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);

  test('control — the detector catches a search that DOES put its text in the address (Team search, out of scope)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/team', { waitUntil: 'domcontentloaded' });
    const box = page.getByRole('textbox', { name: 'Benutzer suchen' });
    await expect(box).toBeVisible({ timeout: 120_000 });
    const mark = log.length;
    await box.pressSequentially('QAMARKERFOURSEVENTY', { delay: 30 });
    await expect.poll(() => leaks(log.slice(mark), 'QAMARKERFOURSEVENTY').length, { timeout: 30_000 }).toBeGreaterThan(0);
    console.log(`  control: the marker sits in ${leaks(log.slice(mark), 'QAMARKERFOURSEVENTY').length} request address(es) — the detector works`);
  });

  test('row 1 — Admin Board search (list + tab counts): name, VO number, hyphen/umlaut, apostrophe', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    const box = page.getByPlaceholder(/Patient, VO-Nr\. suche/).first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    for (const [term, expectVo] of [['Ft317-Müller', '96530900-1'], ['96530900-1', '96530900-1'], ['Jördis Ft317', '96530900-1'], ["O'Brien FT4069", null]] as const) {
      await box.fill('');
      const mark = log.length;
      await box.fill(term);
      await box.press('Enter');
      await check(log, mark, term, 'Admin Board');
      const counts = log.slice(mark).filter((r) => /dashboard-counts/.test(r.url));
      expect(counts.length, 'the tab counts follow the search').toBeGreaterThan(0);
      if (expectVo) await expect(visible(page, expectVo), `"${term}" lists ${expectVo}`).toBeVisible({ timeout: 60_000 });
      else await expect(visible(page, /^\d+-\d+$/), `"${term}" lists VOs`).toBeVisible({ timeout: 60_000 });
    }
  });

  test('row 2 — older Admin Board /v1/dashboard toolbar search', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/v1/dashboard', { waitUntil: 'domcontentloaded' });
    const box = page.locator('input[data-testid="text-input-outlined"]').first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    const mark = log.length;
    await box.fill('Ft317-Müller');
    await box.press('Enter');
    await check(log, mark, 'Ft317-Müller', '/v1/dashboard');
    await expect(visible(page, '96530900-1')).toBeVisible({ timeout: 60_000 });
  });

  test('row 3 — Document Center "Patient suchen..."', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/document-center?type=va', { waitUntil: 'domcontentloaded' });
    const box = page.getByPlaceholder('Patient suchen...').first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    const mark = log.length;
    await box.fill('Ft317-Müller');
    await box.press('Enter');
    await check(log, mark, 'Ft317-Müller', 'Document Center');
    await expect(visible(page, /Ft317-Müller/)).toBeVisible({ timeout: 60_000 });
    expect(new URL(page.url()).search, 'the page address holds no term').not.toMatch(/ft317/i);
  });

  test('row 4 — Upload Dashboard "Dokument": the patient filter (name and patient ID)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/document', { waitUntil: 'domcontentloaded' });
    await visible(page, 'Patient: (Auswählen)').click({ timeout: 120_000 });
    const box = page.getByPlaceholder(/Suchen|suchen/).filter({ visible: true }).last();
    await expect(box).toBeVisible({ timeout: 30_000 });
    for (const term of ['Ft317-Müller', '96530900']) {
      await box.fill('');
      const mark = log.length;
      await box.pressSequentially(term, { delay: 40 });
      await check(log, mark, term, 'Dokument patient filter');
      await expect(visible(page, /Ft317-Müller/), `"${term}" offers the patient`).toBeVisible({ timeout: 30_000 });
    }
  });

  test('row 5 — Export (Super Admin): the patient filter (name and patient ID)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/prescriptionExport', { waitUntil: 'domcontentloaded' });
    await expect(visible(page, 'VO-Export')).toBeVisible({ timeout: 120_000 });
    // The "Patient" filter: its dropdown opens from the field right of its label.
    const label = (await visible(page, 'Patient').boundingBox())!;
    await page.mouse.click(label.x + 60, label.y + label.height + 18);
    let box = page.getByPlaceholder(/suchen|Suchen/).filter({ visible: true }).last();
    if (!(await box.isVisible().catch(() => false))) { await page.mouse.click(label.x + 30, label.y + 6); box = page.getByPlaceholder(/suchen|Suchen/).filter({ visible: true }).last(); }
    await expect(box).toBeVisible({ timeout: 30_000 });
    for (const term of ['Ft317-Müller', '96530900']) {
      await box.fill('');
      const mark = log.length;
      await box.pressSequentially(term, { delay: 40 });
      await check(log, mark, term, 'Export patient filter');
      await expect(visible(page, /Ft317-Müller/), `"${term}" offers the patient`).toBeVisible({ timeout: 30_000 });
    }
  });

  test('row 6 — Doctor edit: the search above the doctor\'s VO list (VO number, patient, therapist)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto('/arzt-management/2030/edit', { waitUntil: 'domcontentloaded' });
    const box = page.getByPlaceholder(/VO-Nr\., Patient oder Therapeut suchen/).first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    for (const [term, shows] of [['96530900-1', '96530900-1'], ['Ft317-Müller', '96530900-1'], ['Andreas Rosky', /^\d+-\d+$/]] as const) {
      await box.fill('');
      const mark = log.length;
      await box.pressSequentially(term, { delay: 40 });
      await check(log, mark, term, 'Doctor VO list');
      await expect(visible(page, shows), `"${term}" lists VOs`).toBeVisible({ timeout: 30_000 });
    }
  });
  test('AC2/AC3 — every search the screens sent returns the same rows and counts as the old address form (page 1 and page 2)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async () => {
    expect(sent.length, 'searches captured by the row tests').toBeGreaterThan(10);
    const rq: APIRequestContext = await pwRequest.newContext();
    let tok = '';
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
    expect(tok, 'API token').not.toBe('');
    const H = { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' };
    const rows = (b: any) => (Array.isArray(b) ? b : Array.isArray(b?.member) ? b.member : null);
    const ids = (b: any) => (rows(b) ?? []).map((x: any) => x.id ?? x['@id']).join(',');
    const strip = (x: any): any => Array.isArray(x) ? x.map(strip) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('@')).map(([k, v]) => [k, strip(v)])) : x;
    const total = (b: any) => b?.totalItems ?? (rows(b) ? rows(b).length : JSON.stringify(strip(b)));
    // The old address form of a body: `search[<field>]=<term>` per field (ORed by the API); a body with no
    // `fields` uses the route's own old key (Document Center: bare `search`; patients: fullName OR patientId).
    const oldKeys = (path: string, body: any): string[] => {
      const term = encodeURIComponent(body.term ?? body.search ?? '');
      if (Array.isArray(body.fields) && body.fields.length) return body.fields.map((f: string) => `search[${f}]=${term}`);
      if (/document_center/.test(path)) return [`search=${term}`];
      // Admin Board list + tab counts (rows 1 and 2): VO number OR patient name, as the 3.16 build sent them.
      if (/\/v2\/prescriptions\/search|dashboard-counts/.test(path)) return [`search[prescriptionId]=${term}`, `search[patient.fullName]=${term}`];
      if (/\/patients\//.test(path)) return [`search[fullName]=${term}`, `search[patientId]=${term}`];
      return [];
    };
    // A broad FT term too (AC2: sorting, paging and tab filters on a list long enough to page), in the shapes the
    // board sends: list sorted two ways and on the "Fertig behandelt" tab, plus the tab counts.
    const board = 'groups[]=prescription-list:read&exclude[treatmentStatus][]=Archiviert&itemsPerPage=30&page=1';
    for (const q of [`${board}&order[voNumber]=desc`, `${board}&order[date]=asc`, `${board.replace('exclude[treatmentStatus][]=Archiviert', 'treatmentStatus[]=Fertig Behandelt')}&order[voNumber]=desc`])
      sent.push({ path: '/v2/prescriptions/search', query: q, body: { term: 'Ft3' } });
    sent.push({ path: '/prescriptions/dashboard-counts/search', query: '', body: { term: 'Ft3' } });
    sent.push({ path: '/document_center/documents/search', query: 'page=1&itemsPerPage=50&order[createdAt]=desc&type=va', body: { term: 'Ft3' } });
    const seen = new Set<string>(); let diff = 0; let n = 0;
    for (const s of sent) {
      const key = `${s.path}?${s.query}|${JSON.stringify(s.body)}`; if (seen.has(key)) continue; seen.add(key);
      const keys = oldKeys(s.path, s.body);
      if (!keys.length) { console.log(`  ? ${s.path} body ${JSON.stringify(s.body)} — no old form known, skipped`); continue; }
      const pages = /[?&]page=1(&|$)/.test(`?${s.query}`) && !/dashboard-counts|\/patients\//.test(s.path) ? [s.query, s.query.replace(/(^|&)page=1(?=&|$)/, '$1page=2')] : [s.query];
      for (const q of pages) {
        const p = await rq.post(`${API}${s.path}?${q}`, { headers: { ...H, 'Content-Type': 'application/json' }, data: JSON.stringify(s.body), timeout: 300_000 });
        const g = await rq.get(`${API}${s.path.replace(/\/search$/, '')}?${[q, ...keys].filter(Boolean).join('&')}`, { headers: H, timeout: 300_000 });
        const pb = await p.json().catch(() => null); const gb = await g.json().catch(() => null);
        const same = p.status() === 200 && g.status() === 200 && String(total(pb)) === String(total(gb)) && ids(pb) === ids(gb);
        n++; if (!same) diff++;
        console.log(`  ${same ? '=' : '≠'} ${s.path} ${/page=2/.test(q) ? 'p2 ' : ''}"${s.body.term ?? s.body.search}"${s.body.fields ? ` [${s.body.fields.join(',')}]` : ''}: POST ${p.status()} ${String(total(pb)).slice(0, 80)} | GET ${g.status()} ${String(total(gb)).slice(0, 80)}`);
      }
    }
    await rq.dispose();
    expect(n, 'searches replayed').toBeGreaterThan(8);
    expect(diff, 'every search returns the same rows and counts both ways').toBe(0);
  });
});
