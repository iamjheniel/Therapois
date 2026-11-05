import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API as API, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4068 (PR #4078); staging: sa_patient_search_no_url_pii_4068.spec.ts.
 * Patient Management's search and the VO form's "Patient" field send the typed text in the BODY
 * (`POST /patients/search`), never in an address; results equal the old address form.
 *
 * STRICTLY READ-ONLY: GETs, the body searches and `/auth`; every other request is answered in the browser.
 * NO PATIENT DATA is logged: generic search words only, and results are compared as ids, never printed.
 */

type Req = { method: string; url: string; body: string };
const arm = (page: Page) => { const log: Req[] = []; page.on('request', (r) => { if (/therapios\.de/.test(r.url())) log.push({ method: r.method(), url: r.url(), body: r.postData() ?? '' }); }); return log; };
function leaks(log: Req[], term: string): string[] {
  const words = [term, ...term.split(/[\s\-']+/).filter((w) => w.length >= 3)].map((w) => w.toLowerCase());
  return log.filter((r) => { const raw = r.url.toLowerCase(); let dec = raw; try { dec = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* raw */ } return words.some((w) => raw.includes(w) || dec.includes(w) || raw.includes(encodeURIComponent(w).toLowerCase())); }).map((r) => `${r.method} ${new URL(r.url).pathname}`);
}
async function check(log: Req[], mark: number, term: string, label: string) {
  await expect.poll(() => log.slice(mark).filter((r) => r.body.includes(term)).length, { timeout: 60_000, message: `${label}: the search for "${term}" went out` }).toBeGreaterThan(0);
  await new Promise((z) => setTimeout(z, 1_500));
  const fresh = log.slice(mark);
  const via = [...new Set(fresh.filter((r) => r.body.includes(term)).map((r) => `${r.method} ${new URL(r.url).pathname}`))];
  const bad = leaks(fresh, term);
  console.log(`  ${label} "${term}": in the body of ${via.join(', ')}; in an address: ${bad.length}`);
  expect(bad, `${label}: "${term}" in a request address`).toEqual([]);
}

let rq: APIRequestContext; let tok = '';
const H = () => ({ Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' });
/** The first patient the search returns, so the screen can be checked against it (never printed). */
const firstHit = async (term: string) => (await (await rq.post(`${API}/patients/search?page=1&itemsPerPage=1&order[lastName]=asc&deceased=false&groups[]=patient:list`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ term }) })).json()).member?.[0];

test.describe('PRODUCTION #4068 patient searches keep typed text out of the request address', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(600_000);
  let liveId = ''; let voId = 0;
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    tok = (await prodLogin(rq)).token;
    const vo = (await prodGet(rq, tok, '/prescriptions?itemsPerPage=1&treatmentStatus=Aktiv&order[id]=desc')).member[0];
    voId = vo.id; liveId = vo.prescriptionId.split('-')[0];
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1 row 1 — Patient Management: name, umlaut, hyphen, apostrophe and patient ID travel in the body only', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440 });
    try {
      const log = arm(page);
      for (const term of ['Müller', 'Meyer-', "D'Ang", liveId]) {
        await page.addInitScript(() => { try { sessionStorage.removeItem('patients.search'); } catch { /* */ } });
        await page.goto('/patient-management', { waitUntil: 'domcontentloaded' });
        const box = page.getByPlaceholder('Suche nach Name oder Patienten-ID...').first();
        await expect(box).toBeVisible({ timeout: 120_000 });
        const mark = log.length;
        await box.fill(term); await box.press('Enter');
        await check(log, mark, term, 'Patient Management');
        const hit = await firstHit(term);
        if (hit) await expect(page.getByText(String(hit.patientId)).filter({ visible: true }).first(), `"${term}" lists its first hit`).toBeVisible({ timeout: 60_000 });
        expect(new URL(page.url()).search.toLowerCase(), 'the page address holds no term').not.toContain(term.toLowerCase());
      }
      expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('AC1 row 2 — the VO form "Patient" field (create, edit, old create, old edit): name and ID in the body only', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440 });
    const done: string[] = [];
    try {
      const log = arm(page);
      for (const path of ['/vo-management/add', `/vo-management/${voId}/edit`, '/v1/vo-management/add', `/v1/vo-management/${voId}/edit`]) {
        await page.goto(path, { waitUntil: 'domcontentloaded' });
        const candidates = [page.getByTestId('vo-patient-select'), page.getByRole('button', { name: /^Patient: / }), page.getByText(/^Patient suchen\.\.\.$/), page.getByText(/ – \d\d\.\d\d\.\d{4}/)];
        let opener = null as null | ReturnType<Page['locator']>;
        for (let i = 0; i < 45 && !opener; i++) {
          for (const c of candidates) if (await c.filter({ visible: true }).count()) { opener = c.filter({ visible: true }).first(); break; }
          if (!opener) await page.waitForTimeout(2_000);
        }
        if (!opener) { done.push(`${path}: no patient field found`); continue; }
        await page.waitForTimeout(3_000);
        await opener.click({ timeout: 15_000 });
        await page.waitForTimeout(1_500);
        const input = page.locator('input:visible').last();
        for (const term of ['Müller', liveId]) {
          await input.fill('');
          const mark = log.length;
          await input.pressSequentially(term, { delay: 40 });
          await check(log, mark, term, path);
        }
        done.push(`${path}: checked`);
        await page.keyboard.press('Escape');
      }
      console.log(`  ${done.join('; ')}`);
      expect(done.filter((d) => d.endsWith('checked')).length, 'at least the current create and edit forms').toBeGreaterThanOrEqual(2);
      expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('AC2–AC4 — the POST returns exactly what the old address form returned (totals, ids, order, sorts, page 2, deceased, dropdown)', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async () => {
    const cases: [string, string][] = [];
    for (const t of ['Müller', 'Meyer-', "D'Ang", 'Jürgen', 'Zebrafinkt', liveId]) cases.push([t, 'page=1&itemsPerPage=10&order[lastName]=asc&deceased=false&groups[]=patient:list']);
    cases.push(['Müller', 'page=2&itemsPerPage=10&order[lastName]=asc&deceased=false&groups[]=patient:list']);
    cases.push(['Müller', 'page=1&itemsPerPage=10&order[patientId]=asc&deceased=false&groups[]=patient:list']);
    cases.push(['Müller', 'page=1&itemsPerPage=10&order[birthDate]=desc&groups[]=patient:list']);
    for (const t of ['Müller', 'Jürgen', 'Zebrafinkt']) cases.push([t, 'page=1&itemsPerPage=5&order[id]=asc&groups[]=patient:dropdown']);
    let diff = 0;
    for (const [t, q] of cases) {
      const p = await rq.post(`${API}/patients/search?${q}`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ term: t }) });
      const g = await rq.get(`${API}/patients?${q}&search[fullName]=${encodeURIComponent(t)}&search[patientId]=${encodeURIComponent(t)}`, { headers: H() });
      const pb = await p.json(); const gb = await g.json();
      const ids = (b: any) => (b.member ?? []).map((x: any) => x.patientId ?? x.id).join(',');
      const same = pb.totalItems === gb.totalItems && ids(pb) === ids(gb);
      if (!same) diff++;
      console.log(`  ${same ? '=' : '≠'} "${t}" ${q.replace(/&groups.*$/, '')}: POST ${p.status()} total ${pb.totalItems} | GET ${g.status()} total ${gb.totalItems}`);
      expect(p.status()).toBe(200);
    }
    expect(diff, 'every case returns the same result both ways').toBe(0);
  });

  test('AC5 — the duplicate check and insurance-number check still answer', {
    tag: ['@SuperAdmin', '@PatientSearch4068', '@ReadOnly'],
  }, async () => {
    const dup = await rq.post(`${API}/patients/duplicate-check`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ firstName: 'Zebrafinkt', lastName: 'Nichtvorhanden', lenient: true }) });
    const ins = await rq.post(`${API}/patients/insurance-number-check`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ number: '000000000' }) });
    console.log(`  duplicate-check ${dup.status()}; insurance-number-check ${ins.status()} ${JSON.stringify(await ins.json()).slice(0, 60)}`);
    expect(dup.status()).toBe(200);
    expect(ins.status()).toBe(200);
  });
});
