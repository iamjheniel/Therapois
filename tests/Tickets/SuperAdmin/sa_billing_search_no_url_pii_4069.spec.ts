import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * RC 3.17 #4069 — the billing searches send the typed text in the request BODY, never in an address:
 * Validierung, Zuzahlungsverwaltung, PKV-Abrechnung, the "Rechnungssuche" dropdown above the tabs, and the
 * GKV-Abrechnung batch window + the unbatched-VO window. Results and badge counts are unchanged.
 *
 * AC1 on screen: every request is logged; per term no address holds the term or a word of it (raw / decoded /
 * percent-encoded) and the term travels in some request body (so the search really went out).
 * AC2 through the API: every search body the screens sent is replayed as the old address form
 * (`search[<field>]=<term>` for each field named, which the API ORs) — same totals, same ids.
 * READ-ONLY: searches only, nothing selected or saved. FT test data only (the PM's 96530136…96530138 patients,
 * VO 99679-1 / invoice R326-90 / recipient "Ft317 Rechnungsperson DX", batch S-2026-997-001).
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };

type Req = { method: string; url: string; body: string };
const arm = (page: Page) => { const log: Req[] = []; page.on('request', (r) => { if (/therapios\.de/.test(r.url())) log.push({ method: r.method(), url: r.url(), body: r.postData() ?? '' }); }); return log; };
function leaks(log: Req[], term: string): string[] {
  const words = [term, ...term.split(/[\s\-']+/).filter((w) => w.length >= 3)].map((w) => w.toLowerCase());
  return log.filter((r) => { const raw = r.url.toLowerCase(); let dec = raw; try { dec = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* raw */ } return words.some((w) => raw.includes(w) || dec.includes(w) || raw.includes(encodeURIComponent(w).toLowerCase())); }).map((r) => `${r.method} ${r.url}`);
}
/** Every search body the screens sent, kept for the AC2 replay. */
const sent: { path: string; query: string; body: any }[] = [];
async function check(log: Req[], mark: number, term: string, label: string) {
  await expect.poll(() => log.slice(mark).filter((r) => r.body.includes(term)).length, { timeout: 90_000, message: `${label}: the search for "${term}" went out` }).toBeGreaterThan(0);
  await new Promise((z) => setTimeout(z, 3_000));
  const fresh = log.slice(mark);
  const carriers = fresh.filter((r) => r.body.includes(term));
  for (const r of carriers) { const u = new URL(r.url); try { sent.push({ path: u.pathname, query: u.search.slice(1), body: JSON.parse(r.body) }); } catch { /* not JSON */ } }
  const bad = leaks(fresh, term);
  console.log(`  ${label} "${term}": body of ${[...new Set(carriers.map((r) => `${r.method} ${new URL(r.url).pathname}`))].join(', ')}; in an address: ${bad.length}`);
  expect(bad, `${label}: "${term}" in a request address`).toEqual([]);
  expect(carriers.every((r) => r.method === 'POST' && /\/search$/.test(new URL(r.url).pathname)), 'only POST …/search routes carry it').toBe(true);
}

async function openBilling(page: Page, tab?: string) {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/billing', { waitUntil: 'domcontentloaded' });
  await page.getByText(/^PKV-Abrechnung/).first().waitFor({ timeout: 180_000 });
  if (tab) await page.getByText(new RegExp(`^${tab}`)).first().click({ timeout: 60_000 });
  await page.waitForTimeout(4_000);
}
async function typeIn(page: Page, placeholder: string | RegExp, term: string, enter = true) {
  const box = page.getByPlaceholder(placeholder).filter({ visible: true }).last();
  await expect(box).toBeVisible({ timeout: 120_000 });
  await box.fill('');
  if (enter) { await box.fill(term); await box.press('Enter'); } else await box.pressSequentially(term, { delay: 40 });
}

test.describe('#4069 billing searches keep typed names out of the request address', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);

  test('AC1 row 1 — Validierung: name with hyphen/apostrophe, umlaut name, upload ID and VO number in the body only', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    for (const term of ["Müller-O'Brien FT4069", 'Weiß-Konopka FT4069', 'ADM-1388', '96530136-2']) {
      await openBilling(page);
      const mark = log.length;
      await typeIn(page, 'VO-Nr., Patient oder Upload-ID suchen...', term);
      await check(log, mark, term, 'Validierung');
      expect(new URL(page.url()).search, 'the page address holds no term').not.toMatch(/ft4069|adm-|9653/i);
    }
  });

  for (const tab of ['Zuzahlungsverwaltung', 'PKV-Abrechnung']) {
    test(`AC1 row ${tab === 'Zuzahlungsverwaltung' ? 2 : 3} — ${tab}: patient name, recipient, invoice number and VO number in the body only`, {
      tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
    }, async ({ page }) => {
      const log = arm(page);
      for (const term of ["O'Brien FT4069", 'Ft317 Rechnungsperson DX', 'R1026-94', '99679-1']) {
        await openBilling(page, tab);
        const mark = log.length;
        await typeIn(page, 'VO-Nr., Patient, Empfänger oder Rechnungs-Nr. suchen...', term);
        await check(log, mark, term, tab);
      }
    });
  }

  test('AC1 row 4 — the "Rechnungssuche" dropdown: invoice number, VO number and patient name in the body only', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await openBilling(page);
    for (const [term, shows] of [['R326-90', /R326-90/], ['99679-1', /R326-90/], ['FT3800 Entlass', /R326-90/], ["O'Brien FT4069", /R1026-9[4-6]/]] as const) {
      const mark = log.length;
      await typeIn(page, /^Suchen$/, term, false);
      await check(log, mark, term, 'Rechnungssuche');
      await expect(page.getByText(shows).filter({ visible: true }).first(), `"${term}" lists the invoice`).toBeVisible({ timeout: 60_000 });
    }
  });

  test('AC1 row 5 — GKV-Abrechnung: the batch window search (S-2026-997-001) and the unbatched-VO window search', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    const openRow = async (anchor: RegExp) => {
      await openBilling(page, 'GKV-Abrechnung');
      const row = page.getByText(anchor).filter({ visible: true }).first();
      await expect(row).toBeVisible({ timeout: 120_000 });
      const y = (await row.boundingBox())!.y;
      const views = page.getByText('Ansehen', { exact: true }).filter({ visible: true });
      let best = -1; let dist = 1e9;
      for (let i = 0; i < await views.count(); i++) { const b = await views.nth(i).boundingBox(); if (b && Math.abs(b.y - y) < dist) { dist = Math.abs(b.y - y); best = i; } }
      await views.nth(best).click({ timeout: 30_000 });
      await page.waitForTimeout(5_000);
    };
    for (const [anchor, terms, label] of [[/^S-2026-997-001$/, ['BillGKV', 'Elbasan', '96530016-1'], 'batch window'], [/^Unbatched$/, ['FT4144P17', 'Jahns'], 'unbatched window']] as const) {
      for (const term of terms) {
        await openRow(anchor);
        const mark = log.length;
        await typeIn(page, /Suchen nach VO Nr|VO Nr, Patient|Suchen\.\.\./, term);
        await check(log, mark, term, label);
      }
    }
  });

  test('AC2 — each search body the screens sent returns exactly what the old address form returned', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async () => {
    expect(sent.length, 'searches captured by the AC1 tests').toBeGreaterThan(10);
    const rq: APIRequestContext = await pwRequest.newContext();
    let tok = '';
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
    const H = { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' };
    const seen = new Set<string>(); let diff = 0; let n = 0;
    const ids = (b: any) => Array.isArray(b?.member) ? b.member.map((x: any) => x.id ?? x['@id']).join(',') : '';
    // Counts responses carry Hydra links (`@id`, `@context`) that name the route asked — drop them at every level.
    const strip = (x: any): any => Array.isArray(x) ? x.map(strip) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('@')).map(([k, v]) => [k, strip(v)])) : x;
    const total = (b: any) => b?.totalItems ?? JSON.stringify(strip(b));
    for (const s of sent) {
      const key = `${s.path}?${s.query}|${JSON.stringify(s.body)}`; if (seen.has(key)) continue; seen.add(key);
      const term = s.body.term; const fields: string[] = s.body.fields ?? [];
      if (!term || !fields.length) continue;
      const oldPath = s.path.replace(/\/search$/, '');
      const qs = [s.query, ...fields.map((f) => `search[${f}]=${encodeURIComponent(term)}`)].filter(Boolean).join('&');
      const p = await rq.post(`${API}${s.path}?${s.query}`, { headers: { ...H, 'Content-Type': 'application/json' }, data: JSON.stringify(s.body), timeout: 300_000 });
      const g = await rq.get(`${API}${oldPath}?${qs}`, { headers: H, timeout: 300_000 });
      const pb = await p.json().catch(() => null); const gb = await g.json().catch(() => null);
      const same = p.status() === 200 && g.status() === 200 && String(total(pb)) === String(total(gb)) && ids(pb) === ids(gb);
      n++; if (!same) diff++;
      console.log(`  ${same ? '=' : '≠'} ${s.path} "${term}" [${fields.join(',')}]: POST ${p.status()} ${String(total(pb)).slice(0, 90)} | GET ${g.status()} ${String(total(gb)).slice(0, 90)}`);
    }
    await rq.dispose();
    expect(n, 'distinct searches replayed').toBeGreaterThan(5);
    expect(diff, 'every search returns the same rows and counts both ways').toBe(0);
  });
});
