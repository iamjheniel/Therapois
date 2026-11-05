import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * RC 3.17 #4068 (PR #4078) — the Patient Management search and the VO form's "Patient" field send the typed text
 * in the request BODY (`POST /patients/search`), never in an address; the results are the same as before.
 *
 * AC1 on screen: every request logged; per term no address holds the term or a word of it (raw/decoded/encoded)
 * and the term travels in a body (so the search really went out). AC2–AC4 through the API: the new POST against
 * the old address form (`GET /patients?search[fullName]=…&search[patientId]=…`) — same totals, same ids in the same
 * order, under sorts, a second page and the deceased filter. AC5: the #3826 checks still answer.
 * READ-ONLY; FT test names only (patient 96530900 "Jördis Ft317-Müllerhöfer", 96530901 "Seán O'Ft317rourke").
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const VO_ID = 37451; // 96530900-1

type Req = { method: string; url: string; body: string };
const arm = (page: Page) => { const log: Req[] = []; page.on('request', (r) => { if (/therapios\.de/.test(r.url())) log.push({ method: r.method(), url: r.url(), body: r.postData() ?? '' }); }); return log; };
function leaks(log: Req[], term: string): string[] {
  const words = [term, ...term.split(/[\s\-']+/).filter((w) => w.length >= 3)].map((w) => w.toLowerCase());
  return log.filter((r) => { const raw = r.url.toLowerCase(); let dec = raw; try { dec = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* raw */ } return words.some((w) => raw.includes(w) || dec.includes(w) || raw.includes(encodeURIComponent(w).toLowerCase())); }).map((r) => `${r.method} ${r.url}`);
}
async function check(log: Req[], mark: number, term: string, label: string) {
  await expect.poll(() => log.slice(mark).filter((r) => r.body.includes(term)).length, { timeout: 60_000, message: `${label}: the search for "${term}" went out` }).toBeGreaterThan(0);
  await new Promise((z) => setTimeout(z, 1_500));
  const fresh = log.slice(mark);
  const via = [...new Set(fresh.filter((r) => r.body.includes(term)).map((r) => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`))];
  const bad = leaks(fresh, term);
  console.log(`  ${label} "${term}": in the body of ${via.join(', ')}; in an address: ${bad.length}`);
  expect(bad, `${label}: "${term}" in a request address`).toEqual([]);
}

let rq: APIRequestContext; let tok = '';
const H = () => ({ Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' });

test.describe('#4068 patient searches keep typed names out of the request address', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
  });
  test.afterAll(async () => { await rq.dispose(); });

  test('AC1 row 1 — Patient Management search: name, umlaut/hyphen, apostrophe and patient ID travel in the body only', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async ({ page }) => {
    const log = arm(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const [term, id] of [['Ft317-Müller', '96530900'], ["O'Ft317", '96530901'], ['Jördis Ft317', '96530900'], ['96530900', '96530900']] as const) {
      // The box keeps its text in session storage and turns read-only after Enter — start from a clean page each time.
      await page.addInitScript(() => { try { sessionStorage.removeItem('patients.search'); } catch { /* */ } });
      await page.goto('/patient-management', { waitUntil: 'domcontentloaded' });
      const box = page.getByPlaceholder('Suche nach Name oder Patienten-ID...').first();
      await expect(box).toBeVisible({ timeout: 120_000 });
      const mark = log.length;
      await box.fill(term);
      await box.press('Enter');
      await check(log, mark, term, 'Patient Management');
      await expect(page.getByText(id).filter({ visible: true }).first(), `"${term}" lists ${id}`).toBeVisible({ timeout: 60_000 });
      expect(new URL(page.url()).search, 'the page address holds no term').not.toMatch(/ft317|9653/i);
    }
  });

  test('AC1 row 2 — the VO form "Patient" field (create, edit, old create, old edit): name and patient ID in the body only', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const log = arm(page);
    // Nothing is saved: every other write of these forms is answered in the browser.
    await page.route(/api\.staging\.therapios\.de\//, (r) => (['GET', 'OPTIONS'].includes(r.request().method()) || /\/auth$|token\/refresh|\/search\b|detect-lhb|preview-creation|duplicate-check|insurance-number-check|check-creation/.test(r.request().url()) ? r.fallback() : r.fulfill({ status: 422, contentType: 'application/ld+json', body: '{"violations":[]}' })));
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const path of ['/vo-management/add', `/vo-management/${VO_ID}/edit`, '/v1/vo-management/add', `/v1/vo-management/${VO_ID}/edit`]) {
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      // Open the patient picker: create form testid, edit form button "Patient: …", old forms' "Patient suchen..." / patient line.
      const candidates = [
        page.getByTestId('vo-patient-select'),
        page.getByRole('button', { name: /^Patient: / }),
        page.getByText(/^Patient suchen\.\.\.$/),
        page.getByText(/^Jördis Ft317-Müllerhöfer\s*[–-]/),
      ];
      let opener = null as null | ReturnType<Page['locator']>;
      for (let i = 0; i < 60 && !opener; i++) {
        for (const c of candidates) if (await c.filter({ visible: true }).count()) { opener = c.filter({ visible: true }).first(); break; }
        if (!opener) await page.waitForTimeout(2_000);
      }
      expect(opener, `${path}: the patient field`).toBeTruthy();
      await page.waitForTimeout(3_000);
      await opener!.click({ timeout: 15_000 });
      await page.waitForTimeout(1_500);
      const input = page.locator('input:visible').last();
      for (const [term, shows] of [['Ft317-Müller', /96530900/], ['96530901', /96530901/]] as const) {
        await input.fill('');
        const mark = log.length;
        await input.pressSequentially(term, { delay: 40 });
        await check(log, mark, term, path);
        await expect(page.getByText(shows).filter({ visible: true }).first(), `${path}: "${term}" offers the patient`).toBeVisible({ timeout: 30_000 });
      }
      await page.keyboard.press('Escape');
    }
  });

  test('AC2–AC4 — the new POST returns exactly what the old address form returned (totals, ids, order, sorts, page 2, deceased filter, dropdown)', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async () => {
    const cases: [string, string][] = [];
    for (const t of ['Ft3', 'Ft317-Müller', "O'Ft317", 'Jördis Ft317', 'Seán', '96530900', 'Zebrafinkt']) {
      cases.push([t, 'page=1&itemsPerPage=10&order[lastName]=asc&deceased=false&groups[]=patient:list']);
    }
    cases.push(['Ft3', 'page=2&itemsPerPage=10&order[lastName]=asc&deceased=false&groups[]=patient:list']);
    cases.push(['Ft3', 'page=1&itemsPerPage=10&order[patientId]=asc&deceased=false&groups[]=patient:list']);
    cases.push(['Ft3', 'page=1&itemsPerPage=10&order[birthDate]=desc&groups[]=patient:list']);
    for (const t of ['Ft3', 'Ft317-Müller', 'Seán', 'Zebrafinkt']) cases.push([t, 'page=1&itemsPerPage=5&order[id]=asc&groups[]=patient:dropdown']);
    let diff = 0;
    for (const [t, q] of cases) {
      const p = await rq.post(`${API}/patients/search?${q}`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ term: t }) });
      const g = await rq.get(`${API}/patients?${q}&search[fullName]=${encodeURIComponent(t)}&search[patientId]=${encodeURIComponent(t)}`, { headers: H() });
      const pb = await p.json(); const gb = await g.json();
      const ids = (b: any) => (b.member ?? []).map((x: any) => x.patientId ?? x.id).join(',');
      const same = pb.totalItems === gb.totalItems && ids(pb) === ids(gb);
      if (!same) diff++;
      console.log(`  ${same ? '=' : '≠'} "${t}" ${q.replace(/&groups.*$/, '')}: POST ${p.status()} ${pb.totalItems} [${ids(pb).slice(0, 80)}] | GET ${gb.totalItems}`);
      expect(p.status()).toBe(200);
    }
    expect(diff, 'every case returns the same result both ways').toBe(0);
  });

  test('AC5 — the #3826 duplicate check and insurance-number check still answer', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async () => {
    const dup = await rq.post(`${API}/patients/duplicate-check`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ firstName: 'Jördis', lastName: 'Ft317-Müllerhöfer', lenient: true }) });
    const ins = await rq.post(`${API}/patients/insurance-number-check`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ number: '723253500' }) });
    const d = await dup.json(); const n = await ins.json();
    console.log(`  duplicate-check ${dup.status()} members ${(d.member ?? []).map((m: any) => m.patientId ?? m.id).join(',')}; insurance-number-check ${ins.status()} ${JSON.stringify(n).slice(0, 80)}`);
    expect(dup.status()).toBe(200);
    expect(ins.status()).toBe(200);
  });
});
