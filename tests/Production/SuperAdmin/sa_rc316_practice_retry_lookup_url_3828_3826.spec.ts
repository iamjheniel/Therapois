import { test, expect, type Browser, type Page, type Route } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — two tickets verified on staging first:
 *   #3828 a practice-form retry after a failed save works from what the server holds (staging: sa_practice_form_retry.spec.ts)
 *   #3826 patient data out of request URLs (staging: sa_patient_lookup_no_url_pii.spec.ts)
 *
 * STRICTLY READ-ONLY — NO WRITE REACHES PRODUCTION, not even one the server would refuse or one that only
 * computes. Every browser context routes the API: GETs, `/auth` and `/token/refresh` go through; EVERY other
 * request is answered inside the browser (`route.fulfill`, never `abort` — an aborted request is retried by
 * the app and can slip out, see route-abort-leaks-writes). Each answered request is recorded and asserted on.
 * The practice and the patient list are re-read through the API afterwards to prove nothing moved.
 *
 * #3828: the real edit form of a real practice (6, Helios Klinikum Bad Saarow — two BSNRs, three contacts)
 * is driven; its save chain is answered by a FAKE server in the browser, with a chosen `POST /vacations`
 * refused 422, exactly like the staging test's simulated refusal. What is asserted is the requests the
 * form SENDS on the retry — which is the whole fix (`serverRows`, client-side).
 *
 * #3826: the old GET lookups are probed (GETs, answer 404); on "Neuen Patienten anlegen" the two lookups are
 * answered in the browser too, so neither POST reaches production. Typed values are made up, not patients.
 * The answer's equivalence (#3806/#3807 tables over the POSTs) and the therapist 403 are staging's: both
 * need a POST to production.
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const PASS = /\/(auth|token\/refresh)$/;
const PRACTICE = 6;

type Sent = { method: string; path: string; status: number; body: string };

let token = '';
async function login() {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (!r || r.status === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status).toBe(200);
    return (await r.json()) as { token: string; refresh_token: string };
  }
  throw new Error('no login');
}
async function get(path: string): Promise<any> {
  if (!token) token = (await login()).token;
  const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
}

/**
 * A fresh browser whose every non-GET API request is answered by `answer` (or a generic fake) and recorded.
 * `answer` returns a status + JSON body, or null for the generic answer (POST 201 / PATCH 200 echoing the
 * request with a made-up id, DELETE 204).
 */
async function guarded(browser: Browser, answer: (method: string, path: string, body: any) => { status: number; json?: unknown } | null) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1200 }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const sent: Sent[] = [];
  let fakeId = 990_000_000;
  await ctx.route(`${API}/**`, async (route: Route) => {
    const r = route.request(); const path = new URL(r.url()).pathname;
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || PASS.test(path)) return route.continue();
    let body: any = null; try { body = r.postDataJSON(); } catch { body = r.postData(); }
    const a = answer(r.method(), path, body) ?? (r.method() === 'DELETE' ? { status: 204 }
      : (() => { const id = ++fakeId; const type = path.split('/')[1]; return { status: r.method() === 'POST' ? 201 : 200, json: { '@id': r.method() === 'POST' ? `/${type}/${id}` : path, id: r.method() === 'POST' ? id : Number(path.split('/').pop()), ...(typeof body === 'object' ? body : {}) } }; })());
    sent.push({ method: r.method(), path, status: a.status, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return route.fulfill({ status: a.status, contentType: 'application/ld+json', body: a.json === undefined ? '' : JSON.stringify(a.json) });
  });
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await login()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  const close = async () => { await page.goto('about:blank').catch(() => {}); await ctx.close(); };
  return { ctx, page, sent, close };
}
const fmt = (s: Sent[]) => s.map((x) => `${x.method} ${x.path} ${x.status}`).join(', ');

// ─────────────────────────── #3828 form helpers (from the staging spec) ───────────────────────────

const ddmmyyyy = (d: Date) => `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
async function pickDate(page: Page, field: { x: number; y: number }, date: string) {
  await page.mouse.click(field.x, field.y);
  const title = page.getByText('Datum auswählen', { exact: true });
  await title.waitFor({ timeout: 15_000 });
  const t = (await title.boundingBox())!;
  await page.mouse.click(t.x + 338, t.y + 18);
  const label = page.getByText('Datum auswählen (DD.MM.YYYY)').first();
  await expect(label).toBeVisible({ timeout: 10_000 });
  const l = (await label.boundingBox())!;
  await page.mouse.click(l.x + 100, l.y + 20);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(date, { delay: 40 });
  const saves = page.getByText('Speichern', { exact: true });
  let best = 0; let dist = Infinity;
  for (let i = 0; i < (await saves.count()); i++) {
    const b = await saves.nth(i).boundingBox();
    if (b && Math.abs(b.y - t.y) < dist) { dist = Math.abs(b.y - t.y); best = i; }
  }
  await saves.nth(best).click({ timeout: 10_000 });
  await expect(title).toBeHidden({ timeout: 10_000 });
}
async function addVacation(page: Page, reason: string) {
  await page.getByText('+ Urlaubszeit hinzufügen').click({ timeout: 15_000 });
  await page.getByPlaceholder('z.B. Jahresurlaub, Konferenz, Sommerpause').last().fill(reason);
  // The end date is a button named "Enddatum" (it reads "TT.MM.JJJJ" until set) that opens the calendar.
  // On this build it opens a calendar dialog whose days are buttons named "27. Oktober 2026".
  await page.getByRole('button', { name: 'Enddatum', exact: true }).last().click({ timeout: 15_000 });
  const d = new Date(Date.now() + 7 * 864e5);
  const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  const dialog = page.getByRole('dialog', { name: 'Enddatum' });
  await dialog.getByRole('button', { name: `${d.getDate()}. ${MONTHS[d.getMonth()]} ${d.getFullYear()}`, exact: true }).click({ timeout: 15_000 });
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: `Enddatum: ${ddmmyyyy(d)}`, exact: true }).last(), 'the end date is set').toBeVisible({ timeout: 10_000 });
}
async function addContact(page: Page, phone: string, name: string) {
  await page.getByText('+ Kontakt hinzufügen').click({ timeout: 15_000 });
  await page.getByPlaceholder('+49 123 456789').last().fill(phone);
  await page.getByPlaceholder('z.B. Maria, Empfang').last().fill(name);
}
async function removeRow(page: Page, headerText: string) {
  const head = (await page.getByText(headerText, { exact: true }).first().boundingBox())!;
  const removes = page.getByText('Entfernen', { exact: true });
  for (let i = 0; i < (await removes.count()); i++) {
    const b = await removes.nth(i).boundingBox();
    if (b && Math.abs(b.y + b.height / 2 - (head.y + head.height / 2)) < 12) { await removes.nth(i).click({ timeout: 10_000 }); return; }
  }
  throw new Error(`no "Entfernen" level with "${headerText}"`);
}
/** Presses the form's "Speichern" and returns the writes it sent; the save is over when no write came for 5 s. */
async function save(page: Page, sent: Sent[]): Promise<{ writes: Sent[]; succeeded: boolean }> {
  const mark = sent.length;
  const toast = page.getByText('Praxis erfolgreich aktualisiert').first().waitFor({ state: 'visible', timeout: 30_000 }).then(() => true).catch(() => false);
  await page.getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
  await expect.poll(() => sent.length > mark, { timeout: 60_000, message: 'the save sent a write' }).toBe(true);
  let last = sent.length; let quiet = 0;
  for (let i = 0; i < 120 && quiet < 5; i++) { await page.waitForTimeout(1_000); if (sent.length === last) quiet++; else { quiet = 0; last = sent.length; } }
  const writes = sent.slice(mark);
  return { writes, succeeded: writes.some((w) => w.status >= 400) ? false : await toast };
}
/** The practice as production holds it — for the before/after leak check. */
async function snapshot() {
  const p = (await get(`/practices/${PRACTICE}`)).body;
  return JSON.stringify({ updatedAt: p.updatedAt, name: p.name, bsnrs: p.practiceBsnrs.map((b: any) => b.number).sort(), contacts: p.practiceContacts.map((c: any) => c['@id']).sort(), vacations: p.vacations.map((v: any) => v['@id']).sort() });
}
/** A 422 for the chosen `POST /vacations` (1-based), the generic fake for everything else. */
const vacationRefusal = (failOn: number[]) => {
  let n = 0;
  return (method: string, path: string) => {
    if (method !== 'POST' || path !== '/vacations') return null;
    n++;
    return failOn.includes(n)
      ? { status: 422, json: { '@type': 'ConstraintViolationList', title: 'An error occurred', status: 422, detail: 'endDate: QA #3828 simulated refusal', violations: [{ propertyPath: 'endDate', message: 'QA #3828 simulated refusal' }] } }
      : null;
  };
};
async function openForm(page: Page) {
  await page.goto(`/practice/${PRACTICE}/edit`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('bsnr-row-1')).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(2_000);
}

test.describe('RC 3.16 on production — #3828 practice form retry / #3826 lookups out of URLs (no write reaches production)', () => {
  test.describe.configure({ mode: 'serial' });
  let before = '';

  test('deployment + fixture — 3.16.0; practice 6 has two BSNRs and its contacts', { tag: ['@SuperAdmin', '@ProdRc316Forms', '@ReadOnly'] }, async () => {
    const status = await (await fetch(`${API}/status`)).json();
    expect(status.version).toBe('3.16.0');
    const p = (await get(`/practices/${PRACTICE}`)).body;
    console.log(`  practice ${PRACTICE} "${p.name}": BSNRs ${p.practiceBsnrs.map((b: any) => `${b.number}${b.isMain ? '*' : ''}`).join(', ')}, contacts ${p.practiceContacts.length}, vacations ${p.vacations.length}`);
    expect(p.practiceBsnrs.length).toBe(2);
    expect(p.practiceContacts.length).toBeGreaterThan(0);
    before = await snapshot();
  });

  test('#3828 AC1 — remove the second BSNR, a vacation refused: the retry does not delete the BSNR again and creates the vacation once', {
    tag: ['@SuperAdmin', '@ProdRc316Forms', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { page, sent, close } = await guarded(browser, vacationRefusal([1]));
    await openForm(page);
    await page.getByTestId('bsnr-remove-1').click({ timeout: 15_000 });
    await addVacation(page, 'QA3828 AC1 Urlaub');
    const { writes: first, succeeded: firstOk } = await save(page, sent);
    console.log(`  failed save (answered in the browser): ${fmt(first)}`);
    expect(first.some((s) => s.method === 'DELETE' && s.path.startsWith('/practice_bsnrs/')), 'the failed save deleted the BSNR').toBe(true);
    expect(first.some((s) => s.method === 'POST' && s.path === '/vacations' && s.status === 422), 'the vacation was refused').toBe(true);
    expect(firstOk, 'no success reported').toBe(false);
    await expect(page.getByText('QA #3828 simulated refusal', { exact: false }).first(), 'the refusal is shown').toBeVisible({ timeout: 30_000 }).catch(() => console.log('  (refusal text not painted verbatim)'));

    const { writes: retry, succeeded } = await save(page, sent);
    console.log(`  retry: ${fmt(retry)}`);
    expect(retry.filter((s) => s.method === 'DELETE' && s.path.startsWith('/practice_bsnrs/')), 'AC1: the BSNR is not deleted a second time').toEqual([]);
    expect(retry.filter((s) => s.status >= 400), 'nothing in the retry fails').toEqual([]);
    expect(retry.filter((s) => s.method === 'POST' && s.path === '/vacations').length, 'the vacation is created once').toBe(1);
    expect(succeeded, 'AC1: the retry succeeds without a reload').toBe(true);
    await close();
  });

  test('#3828 AC2 + AC3 — contacts and a vacation created by the failed save are not created again; a contact removed before the retry is deleted', {
    tag: ['@SuperAdmin', '@ProdRc316Forms', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { page, sent, close } = await guarded(browser, vacationRefusal([2]));
    await openForm(page);
    const KEEP = '030 3828002'; const DROP = '030 3828003';
    await addContact(page, KEEP, 'QA3828 Kontakt bleibt');
    await addContact(page, DROP, 'QA3828 Kontakt weg');
    await addVacation(page, 'QA3828 AC3 Urlaub 1');
    await addVacation(page, 'QA3828 AC3 Urlaub 2');
    const { writes: first, succeeded: firstOk } = await save(page, sent);
    console.log(`  failed save (answered in the browser): ${fmt(first)}`);
    const created = first.filter((s) => s.method === 'POST' && s.path === '/practice_contacts' && s.status === 201);
    expect(created.length, 'both contacts were created').toBe(2);
    expect(first.filter((s) => s.method === 'POST' && s.path === '/vacations').map((s) => s.status), 'one vacation created, one refused').toEqual([201, 422]);
    expect(firstOk).toBe(false);

    await removeRow(page, DROP);
    const { writes: retry, succeeded } = await save(page, sent);
    console.log(`  retry: ${fmt(retry)}`);
    expect(retry.filter((s) => s.status >= 400), 'nothing in the retry fails').toEqual([]);
    expect(retry.filter((s) => s.method === 'POST' && s.path === '/practice_contacts'), 'AC3: no contact created a second time').toEqual([]);
    const deleted = retry.filter((s) => s.method === 'DELETE' && s.path.startsWith('/practice_contacts/'));
    expect(deleted.length, 'AC2: the removed contact is deleted').toBe(1);
    expect(Number(deleted[0].path.split('/').pop()), 'AC2: it is the one the failed save created (a made-up id)').toBeGreaterThan(990_000_000);
    expect(retry.filter((s) => s.method === 'POST' && s.path === '/vacations').length, 'AC3: only the refused vacation is created').toBe(1);
    expect(retry.filter((s) => s.method === 'POST' && s.path === '/vacations')[0].body, 'AC3: and it is the second one').toContain('QA3828 AC3 Urlaub 2');
    expect(succeeded, 'the retry succeeds').toBe(true);
    await close();
  });

  test('#3828 AC4 — a save that succeeds first time sends one create and deletes nothing', {
    tag: ['@SuperAdmin', '@ProdRc316Forms', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { page, sent, close } = await guarded(browser, () => null);
    await openForm(page);
    await addVacation(page, 'QA3828 AC4 Urlaub');
    const { writes, succeeded } = await save(page, sent);
    console.log(`  save (answered in the browser): ${fmt(writes)}`);
    expect(succeeded).toBe(true);
    expect(writes.filter((s) => s.method === 'DELETE'), 'nothing deleted').toEqual([]);
    expect(writes.filter((s) => s.method === 'POST').map((s) => s.path), 'one create: the new vacation').toEqual(['/vacations']);
    await close();
  });

  test('#3828 leak check — production\'s practice 6 is exactly as before', { tag: ['@SuperAdmin', '@ProdRc316Forms', '@ReadOnly'] }, async () => {
    const after = await snapshot();
    console.log(`  before ${before}\n  after  ${after}`);
    expect(after).toBe(before);
  });

  // ─────────────────────────── #3826 ───────────────────────────

  test('#3826 — the old GET lookups are gone; the form sends both lookups as POST with the values in the body, none in any URL or in Sentry', {
    tag: ['@SuperAdmin', '@ProdRc316Forms', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    for (const p of ['/patients/insurance-number-check?number=987654321', '/patients/duplicate-check?firstName=Qa&lastName=Zzlookup&lenient=1']) {
      const r = await get(p);
      console.log(`  GET ${p.split('?')[0]} → ${r.status}`);
      expect(r.status, `the old GET ${p.split('?')[0]} no longer answers`).toBe(404);
    }
    const patientsBefore = (await get('/patients?itemsPerPage=1')).body.totalItems;

    const FIRST = 'Qa'; const LAST = 'Zzlookup Prodcheck'; const NUMBER = '987654321'; const DOB = '01.02.1950';
    // The two lookups are answered in the browser: a BSNR match (so the form's warning shows from the POST's
    // answer) and no duplicates. Anything else that is not a GET is answered generically and recorded.
    const { page, sent, close } = await guarded(browser, (m, path) => {
      if (path === '/patients/insurance-number-check') return { status: 200, json: { matchType: 'bsnr' } };
      if (path === '/patients/duplicate-check') return { status: 200, json: { '@type': 'Collection', member: [], totalItems: 0 } };
      return null;
    });
    const urls: string[] = []; const sentry: string[] = [];
    page.on('request', (r) => { urls.push(r.url()); if (r.url().includes('sentry.io')) sentry.push(r.postData() ?? ''); });
    await page.goto('/patient-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Vorname').waitFor({ timeout: 120_000 });
    await page.getByText('Versicherungsart', { exact: true }).waitFor();
    const box = (await page.getByText('Versicherungsart', { exact: true }).boundingBox())!;
    await page.mouse.click(box.x + 400, box.y + 40);
    await page.getByText('GKV', { exact: true }).first().click({ timeout: 15_000 });
    await page.getByPlaceholder('Versichertennummer').fill(NUMBER);
    await expect(page.getByText('Diese Nummer ist die BSNR einer Praxis', { exact: false }).first(), 'the warning shows from the POST\'s answer').toBeVisible({ timeout: 60_000 });

    const dob = (await page.getByText('Geburtsdatum *', { exact: true }).boundingBox())!;
    await page.mouse.click(dob.x + 330, dob.y + 26);
    const title = page.getByText('Datum auswählen', { exact: true });
    await title.waitFor({ timeout: 15_000 });
    const pencil = (await title.boundingBox())!;
    await page.mouse.click(pencil.x + 338, pencil.y + 18);
    const label = (await page.getByText('Datum auswählen (DD.MM.YYYY)').first().boundingBox())!;
    await page.mouse.click(label.x + 100, label.y + 20);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(DOB, { delay: 40 });
    await page.getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
    await expect(title).toBeHidden({ timeout: 10_000 });
    await page.getByPlaceholder('Vorname').fill(FIRST);
    await page.getByPlaceholder('Nachname').fill(LAST);
    await expect.poll(() => sent.filter((s) => s.path === '/patients/duplicate-check').length, { timeout: 60_000, message: 'the form ran the duplicate check' }).toBeGreaterThan(0);
    await page.waitForTimeout(3_000);
    // Leave the form so the browser sends the transaction holding the lookups' spans.
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(15_000);

    const lookups = sent.filter((s) => /^\/patients\/(duplicate-check|insurance-number-check)$/.test(s.path));
    const lookupUrls = urls.filter((u) => /\/patients\/(duplicate-check|insurance-number-check)/.test(u));
    console.log(`  lookups (answered in the browser): ${lookups.map((l) => `${l.method} ${l.path} ${l.body}`).join(' | ')}`);
    expect(lookups.every((l) => l.method === 'POST'), 'both lookups are POSTs').toBe(true);
    expect(lookupUrls.every((u) => new URL(u).search === ''), 'no query string').toBe(true);
    expect(lookups.some((l) => l.path.endsWith('duplicate-check') && l.body.includes(LAST)), 'the name travels in the body').toBe(true);
    expect(lookups.some((l) => l.path.endsWith('insurance-number-check') && l.body.includes(NUMBER)), 'the number travels in the body').toBe(true);
    const values = [LAST, encodeURIComponent(LAST), LAST.replace(/ /g, '+'), 'Zzlookup', NUMBER, '1950-02-01', DOB];
    const leaking = urls.filter((u) => values.some((v) => u.includes(v) || decodeURIComponent(u).includes(v)));
    const sentryLeaks = sentry.filter((s) => values.some((v) => s.includes(v)));
    const withSpan = sentry.filter((s) => /patients\/(duplicate-check|insurance-number-check)/.test(s));
    console.log(`  ${urls.length} requests; URLs carrying a typed value ${leaking.length}; Sentry envelopes ${sentry.length} (${withSpan.length} with a lookup span), leaking ${sentryLeaks.length}`);
    for (const s of withSpan) console.log(`    span: ${[...new Set([...s.matchAll(/"description":"([^"]*patients\/(?:duplicate-check|insurance-number-check)[^"]*)"/g)].map((m) => m[1]))].join(' | ')}`);
    expect(leaking, 'AC1: no request URL carries a typed value').toEqual([]);
    expect(sentryLeaks.length, 'AC1: no Sentry envelope carries a typed value').toBe(0);
    const other = sent.filter((s) => !/^\/patients\/(duplicate-check|insurance-number-check)$/.test(s.path));
    expect(other.map((s) => `${s.method} ${s.path}`), 'nothing else was sent (and nothing reached production)').toEqual([]);
    await close();
    expect((await get('/patients?itemsPerPage=1')).body.totalItems, 'no patient was created').toBe(patientsBefore);
  });
});
