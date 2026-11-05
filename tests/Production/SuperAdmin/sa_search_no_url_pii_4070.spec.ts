import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API as API, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4070 (PR #4101); staging: sa_search_no_url_pii_4070.spec.ts.
 * Text typed into six admin searches must not be part of ANY request address; each search still finds what it
 * found before. Every request is logged; per term no address holds the term or a word of it, and at least one
 * request carries it in its body. Then the old address form is replayed against the bodies the screens sent.
 * STRICTLY READ-ONLY: each test runs in a context that answers every non-read API request itself (418). Terms are
 * generic words ("Müller", "Meyer-", "D'Ang") and live VO numbers; results are counted, never printed.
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

let rq: APIRequestContext; let tok = '';
let VO = ''; let DOCTOR = 0; let DOC_VO = ''; let THERAPIST = '';

test.describe('PRODUCTION #4070 typed patient names stay out of request addresses', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const v = (await prodGet(rq, tok, '/prescriptions?itemsPerPage=1&treatmentStatus=Aktiv&order[id]=desc')).member[0];
    VO = v.prescriptionId; DOCTOR = v.doctor?.id; DOC_VO = v.prescriptionId; THERAPIST = v.therapist?.fullName ?? 'Test';
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('control — the detector catches a search that DOES put its text in the address (Team search, out of scope)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
    const log = arm(page);
    await page.goto('/team', { waitUntil: 'domcontentloaded' });
    const box = page.getByRole('textbox', { name: 'Benutzer suchen' });
    await expect(box).toBeVisible({ timeout: 120_000 });
    const mark = log.length;
    await box.pressSequentially('QAMARKERFOURSEVENTY', { delay: 30 });
    await expect.poll(() => leaks(log.slice(mark), 'QAMARKERFOURSEVENTY').length, { timeout: 30_000 }).toBeGreaterThan(0);
    console.log(`  control: the marker sits in ${leaks(log.slice(mark), 'QAMARKERFOURSEVENTY').length} request address(es) — the detector works`);
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 1 — Admin Board search (list + tab counts): name, VO number, hyphen/umlaut, apostrophe', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
    const log = arm(page);
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    const box = page.getByPlaceholder(/Patient, VO-Nr\. suche/).first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    for (const [term, expectVo] of [['Müller', null], [VO, VO], ['Meyer-', null], ["D'Ang", null]] as const) {
      await box.fill('');
      const mark = log.length;
      await box.fill(term);
      await box.press('Enter');
      await check(log, mark, term, 'Admin Board');
      const counts = log.slice(mark).filter((r) => /dashboard-counts/.test(r.url));
      expect(counts.length, 'the tab counts follow the search').toBeGreaterThan(0);
      if (expectVo) await expect(visible(page, expectVo), `"${term}" lists ${expectVo}`).toBeVisible({ timeout: 60_000 });
    }
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 2 — older Admin Board /v1/dashboard toolbar search', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
    const log = arm(page);
    await page.goto('/v1/dashboard', { waitUntil: 'domcontentloaded' });
    const box = page.locator('input[data-testid="text-input-outlined"]').first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    const mark = log.length;
    await box.fill(VO);
    await box.press('Enter');
    await check(log, mark, VO, '/v1/dashboard');
    await expect(visible(page, VO)).toBeVisible({ timeout: 60_000 });
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 3 — Document Center "Patient suchen..."', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
    const log = arm(page);
    await page.goto('/document-center?type=va', { waitUntil: 'domcontentloaded' });
    const box = page.getByPlaceholder('Patient suchen...').first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    const mark = log.length;
    await box.fill('Müller');
    await box.press('Enter');
    await check(log, mark, 'Müller', 'Document Center');
    expect(new URL(page.url()).search.toLowerCase(), 'the page address holds no term').not.toContain('m%c3%bcller');
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 4 — Upload Dashboard "Dokument": the patient filter (name and patient ID)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
    const log = arm(page);
    await page.goto('/document', { waitUntil: 'domcontentloaded' });
    await visible(page, 'Patient: (Auswählen)').click({ timeout: 120_000 });
    const box = page.getByPlaceholder(/Suchen|suchen/).filter({ visible: true }).last();
    await expect(box).toBeVisible({ timeout: 30_000 });
    for (const term of ['Müller', VO.split('-')[0]]) {
      await box.fill('');
      const mark = log.length;
      await box.pressSequentially(term, { delay: 40 });
      await check(log, mark, term, 'Dokument patient filter');
    }
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 5 — Export (Super Admin): the patient filter (name and patient ID)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
    const log = arm(page);
    await page.goto('/prescriptionExport', { waitUntil: 'domcontentloaded' });
    await expect(visible(page, 'VO-Export')).toBeVisible({ timeout: 120_000 });
    // The "Patient" filter: its dropdown opens from the field right of its label.
    const label = (await visible(page, 'Patient').boundingBox())!;
    await page.mouse.click(label.x + 60, label.y + label.height + 18);
    let box = page.getByPlaceholder(/suchen|Suchen/).filter({ visible: true }).last();
    if (!(await box.isVisible().catch(() => false))) { await page.mouse.click(label.x + 30, label.y + 6); box = page.getByPlaceholder(/suchen|Suchen/).filter({ visible: true }).last(); }
    await expect(box).toBeVisible({ timeout: 30_000 });
    for (const term of ['Müller', VO.split('-')[0]]) {
      await box.fill('');
      const mark = log.length;
      await box.pressSequentially(term, { delay: 40 });
      await check(log, mark, term, 'Export patient filter');
    }
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 6 — Doctor edit: the search above the doctor\'s VO list (VO number, patient, therapist)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1100 });
    try {
    const log = arm(page);
    await page.goto(`/arzt-management/${DOCTOR}/edit`, { waitUntil: 'domcontentloaded' });
    const box = page.getByPlaceholder(/VO-Nr\., Patient oder Therapeut suchen/).first();
    await expect(box).toBeVisible({ timeout: 120_000 });
    for (const [term, shows] of [[DOC_VO, DOC_VO], ['Müller', null], [THERAPIST, DOC_VO]] as const) {
      await box.fill('');
      const mark = log.length;
      await box.pressSequentially(term, { delay: 40 });
      await check(log, mark, term, 'Doctor VO list');
      if (shows) await expect(visible(page, shows), `the search lists ${shows}`).toBeVisible({ timeout: 30_000 });
    }
    expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });
  test('AC2/AC3 — every search the screens sent returns the same rows and counts as the old address form (page 1 and page 2)', {
    tag: ['@SuperAdmin', '@SearchNoUrlPii4070', '@ReadOnly'],
  }, async () => {
    expect(sent.length, 'searches captured by the row tests').toBeGreaterThan(10);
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
      sent.push({ path: '/v2/prescriptions/search', query: q, body: { term: 'Müller' } });
    sent.push({ path: '/prescriptions/dashboard-counts/search', query: '', body: { term: 'Müller' } });
    sent.push({ path: '/document_center/documents/search', query: 'page=1&itemsPerPage=50&order[createdAt]=desc&type=va', body: { term: 'Müller' } });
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
        console.log(`  ${same ? '=' : '≠'} ${s.path} ${/page=2/.test(q) ? 'p2 ' : ''}"${String(s.body.term ?? s.body.search).replace(/^[A-Za-zÀ-ÿ' -]{4,}$/, (t) => (['Müller', 'Meyer-', "D'Ang"].includes(t) ? t : '<name>'))}"${s.body.fields ? ` [${s.body.fields.join(',')}]` : ''}: POST ${p.status()} ${String(total(pb)).slice(0, 80)} | GET ${g.status()} ${String(total(gb)).slice(0, 80)}`);
      }
    }
    expect(n, 'searches replayed').toBeGreaterThan(8);
    expect(diff, 'every search returns the same rows and counts both ways').toBe(0);
  });
});
