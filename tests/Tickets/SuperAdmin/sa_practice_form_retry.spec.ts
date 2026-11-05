import { test, expect, type APIRequestContext, type Page, type Route } from '../../fixtures/session';

/**
 * RC 3.16 #3828 (PR #3909, merged into `release/3.16.0` 2026-10-01) — the practice form saves in steps
 * (practice → BSNRs → contacts → vacations → doctor vacations). When a later step failed, the retry worked
 * from the form's INITIAL values: it re-deleted a BSNR the failed save had already deleted (404, every
 * later save failing until a reload), never deleted a contact the failed save had created, and re-created
 * the vacations it had created. The fix tracks what the server holds per form mount (`serverRows`).
 *
 * Client-side fix, so it is tested on the real form (`/practice/{id}/edit`), never by API alone.
 *
 * WRITES TO STAGING, confined to a practice this file CREATES in `beforeAll` ("QA3828 Praxis …", two
 * BSNRs and one contact) and DELETES in `afterAll`. The server-side refusal the ticket needs ("a vacation
 * the server rejects") is SIMULATED with `page.route`: the chosen `POST /vacations` is answered 422 in the
 * browser and never reaches the server, so the failure is exact and repeatable.
 *
 * Every assertion is on the requests the form actually sends, plus a read-back of the practice afterwards.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const VACATION_POST = /\/vacations$/;

type Sent = { method: string; path: string; status: number };

async function token(request: APIRequestContext): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) return (await r.json()).token;
    await new Promise((z) => setTimeout(z, 10_000));
  }
  throw new Error('login failed');
}

function api(request: APIRequestContext, tok: string) {
  const H = { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' };
  return {
    get: async (p: string) => { const r = await request.get(`${API}${p}`, { headers: H, timeout: 120_000 }); expect(r.status(), `GET ${p}`).toBe(200); return r.json(); },
    post: async (p: string, data: unknown) => request.post(`${API}${p}`, { headers: { ...H, 'Content-Type': 'application/ld+json' }, data, timeout: 120_000 }),
    del: async (p: string) => request.delete(`${API}${p}`, { headers: H, timeout: 120_000 }),
  };
}

/** Records every API write the form sends, with the status it got back, and how many API calls are open. */
function recordWrites(page: Page): Sent[] & { pending: number } {
  const sent = Object.assign([] as Sent[], { pending: 0 });
  const mine = (u: string) => u.startsWith(API) && !u.endsWith('/token/refresh');
  page.on('request', (req) => { if (mine(req.url())) sent.pending++; });
  page.on('requestfailed', (req) => { if (mine(req.url())) sent.pending--; });
  page.on('response', (res) => {
    const req = res.request();
    if (!mine(req.url())) return;
    sent.pending--;
    if (req.method() !== 'GET') sent.push({ method: req.method(), path: new URL(req.url()).pathname, status: res.status() });
  });
  return sent;
}
const fmt = (s: Sent[]) => s.map((x) => `${x.method} ${x.path} ${x.status}`).join(', ');

/** Answer the n-th `POST /vacations` (1-based) with a 422, in the browser only. */
async function failVacationPosts(page: Page, failOn: number[]) {
  let n = 0;
  await page.route(VACATION_POST, async (route: Route) => {
    if (route.request().method() !== 'POST') return route.continue();
    n++;
    if (!failOn.includes(n)) return route.continue();
    await route.fulfill({
      status: 422,
      contentType: 'application/ld+json',
      body: JSON.stringify({
        '@type': 'ConstraintViolationList', title: 'An error occurred', status: 422,
        detail: 'endDate: QA #3828 simulated refusal',
        violations: [{ propertyPath: 'endDate', message: 'QA #3828 simulated refusal' }],
      }),
    });
  });
}

async function openForm(page: Page, practiceId: number) {
  await page.setViewportSize({ width: 1600, height: 1200 });
  await page.goto(`/practice/${practiceId}/edit`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('bsnr-row-0')).toBeVisible({ timeout: 120_000 });
}

const ddmmyyyy = (d: Date) => `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;

/** The calendar picker: open it from a field, switch to typing with the pencil, type, press its "Speichern". */
async function pickDate(page: Page, field: { x: number; y: number }, date: string) {
  await page.mouse.click(field.x, field.y);
  const title = page.getByText('Datum auswählen', { exact: true });
  await title.waitFor({ timeout: 15_000 });
  const t = (await title.boundingBox())!;
  await page.mouse.click(t.x + 338, t.y + 18); // the pencil, top right of the picker
  const label = page.getByText('Datum auswählen (DD.MM.YYYY)').first();
  await expect(label).toBeVisible({ timeout: 10_000 });
  const l = (await label.boundingBox())!;
  await page.mouse.click(l.x + 100, l.y + 20);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(date, { delay: 40 });
  // The picker's own "Speichern" sits above its title; the form's is at the bottom of the page.
  const saves = page.getByText('Speichern', { exact: true });
  let best = 0; let dist = Infinity;
  for (let i = 0; i < (await saves.count()); i++) {
    const b = await saves.nth(i).boundingBox();
    if (b && Math.abs(b.y - t.y) < dist) { dist = Math.abs(b.y - t.y); best = i; }
  }
  await saves.nth(best).click({ timeout: 10_000 });
  await expect(title).toBeHidden({ timeout: 10_000 });
}

/** Adds a vacation row (it opens expanded) with a reason and an end date a week out. */
async function addVacation(page: Page, reason: string) {
  await page.getByText('+ Urlaubszeit hinzufügen').click({ timeout: 15_000 });
  const reasonBox = page.getByPlaceholder('z.B. Jahresurlaub, Konferenz, Sommerpause').last();
  await reasonBox.fill(reason);
  const end = (await page.getByText('Enddatum', { exact: true }).last().boundingBox())!;
  await pickDate(page, { x: end.x + 20, y: end.y + 4 }, ddmmyyyy(new Date(Date.now() + 7 * 864e5)));
}

/** Adds a contact row (it opens expanded) with a phone number and a name. */
async function addContact(page: Page, phone: string, name: string) {
  await page.getByText('+ Kontakt hinzufügen').click({ timeout: 15_000 });
  await page.getByPlaceholder('+49 123 456789').last().fill(phone);
  await page.getByPlaceholder('z.B. Maria, Empfang').last().fill(name);
}

/** Removes a contact or vacation row by the text on its header line (the "Entfernen" level with it). */
async function removeRow(page: Page, headerText: string) {
  const head = (await page.getByText(headerText, { exact: true }).first().boundingBox())!;
  const removes = page.getByText('Entfernen', { exact: true });
  for (let i = 0; i < (await removes.count()); i++) {
    const b = await removes.nth(i).boundingBox();
    if (b && Math.abs(b.y + b.height / 2 - (head.y + head.height / 2)) < 12) { await removes.nth(i).click({ timeout: 10_000 }); return; }
  }
  throw new Error(`no "Entfernen" level with "${headerText}"`);
}

/**
 * Press the form's "Speichern" and wait until the writes it fires have answered. Also reports whether the
 * success toast ("Praxis erfolgreich aktualisiert") showed — watched from BEFORE the click, because the
 * toast is gone again within seconds and a look afterwards misses it.
 */
async function save(page: Page, sent: Sent[] & { pending: number }): Promise<{ writes: Sent[]; succeeded: boolean }> {
  const mark = sent.length;
  const toast = page.getByText('Praxis erfolgreich aktualisiert').first()
    .waitFor({ state: 'visible', timeout: 60_000 }).then(() => true).catch(() => false);
  await page.getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
  // The save is a chain of writes. It is over once the first write was sent and no API call has been
  // open for 5 s in a row (a fixed quiet window alone returns mid-save when staging is slow).
  await expect.poll(() => sent.length > mark, { timeout: 60_000, message: 'the save sent a write' }).toBe(true);
  let quiet = 0;
  for (let i = 0; i < 180 && quiet < 5; i++) { await page.waitForTimeout(1_000); quiet = sent.pending <= 0 ? quiet + 1 : 0; }
  const writes = sent.slice(mark);
  // Only wait out the toast's window when nothing failed — a failed save must not cost a minute.
  return { writes, succeeded: writes.some((w) => w.status >= 400) ? false : await toast };
}

test.describe('#3828 practice form: a retry after a failed save works from what the server holds', () => {
  test.describe.configure({ mode: 'serial' });
  let practiceId = 0;
  const base = 990_000_000 + Math.floor(Math.random() * 9_000_000);
  const A = String(base); const B = String(base + 1);
  let bIri = '';

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000);
    const a = api(request, await token(request));
    const name = `QA3828 Praxis ${base}`;
    const r = await a.post('/practices', { name, practiceId: A });
    expect(r.status(), await r.text()).toBe(201);
    practiceId = (await a.get(`/practices?itemsPerPage=5&name=${encodeURIComponent(name)}`)).member.find((p: any) => p.name === name).id;
    const b = await a.post('/practice_bsnrs', { practice: `/practices/${practiceId}`, number: B, isMain: false });
    expect(b.status(), await b.text()).toBe(201);
    bIri = (await b.json())['@id'];
    const c = await a.post('/practice_contacts', { practice: `/practices/${practiceId}`, phoneNumber: '030 3828000', contactName: 'QA Hauptkontakt', primaryContact: true });
    expect(c.status(), await c.text()).toBe(201);
    console.log(`  fixture practice ${practiceId} "${name}": BSNR A ${A} (main), B ${B} (${bIri}), one contact`);
  });

  test.afterAll(async ({ request }) => {
    if (!practiceId) return;
    const r = await api(request, await token(request)).del(`/practices/${practiceId}`);
    console.log(`  cleanup: DELETE /practices/${practiceId} → ${r.status()}`);
  });

  test('AC1 — remove BSNR B and add a vacation the server rejects; the retry succeeds, B stays deleted, one vacation', {
    tag: ['@SuperAdmin', '@PracticeFormRetry', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const sent = recordWrites(page);
    await failVacationPosts(page, [1]);
    await openForm(page, practiceId);

    await page.getByTestId('bsnr-remove-1').click({ timeout: 15_000 });
    await addVacation(page, 'QA3828 AC1 Urlaub');
    const { writes: first, succeeded: firstOk } = await save(page, sent);
    console.log(`  failed save: ${fmt(first)}`);
    expect(first.some((s) => s.method === 'DELETE' && s.path === bIri && s.status < 300), 'the failed save deleted B').toBe(true);
    expect(first.some((s) => s.method === 'POST' && VACATION_POST.test(s.path) && s.status === 422), 'the vacation was refused').toBe(true);
    expect(firstOk, 'the failed save reports no success').toBe(false);

    await page.unroute(VACATION_POST);
    const { writes: retry, succeeded } = await save(page, sent);
    console.log(`  retry: ${fmt(retry)}`);
    expect(retry.filter((s) => s.path.startsWith('/practice_bsnrs/') && s.method === 'DELETE'), 'B is not deleted a second time').toEqual([]);
    expect(retry.filter((s) => s.status >= 400), 'nothing in the retry fails').toEqual([]);
    expect(retry.filter((s) => s.method === 'POST' && VACATION_POST.test(s.path)).length, 'the vacation is created once').toBe(1);
    expect(succeeded, 'the retry succeeds without a reload').toBe(true);

    const p = await api(request, await token(request)).get(`/practices/${practiceId}`);
    console.log(`  practice now: BSNRs ${p.practiceBsnrs.map((b: any) => `${b.number}${b.isMain ? '*' : ''}`).join(', ')}, vacations ${p.vacations.length}`);
    expect(p.practiceBsnrs.map((b: any) => b.number), 'B stays deleted').toEqual([A]);
    expect(p.vacations.length, 'one vacation').toBe(1);
  });

  test('AC2 + AC3 — contacts and a vacation created by a failed save are not created again; a contact removed before the retry is deleted', {
    tag: ['@SuperAdmin', '@PracticeFormRetry', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(400_000);
    const a = api(request, await token(request));
    const before = await a.get(`/practices/${practiceId}`);
    const sent = recordWrites(page);
    await failVacationPosts(page, [2]); // the first new vacation goes through, the second is refused
    await openForm(page, practiceId);

    const KEEP = '030 3828002'; const DROP = '030 3828003';
    await addContact(page, KEEP, 'QA3828 Kontakt bleibt');
    await addContact(page, DROP, 'QA3828 Kontakt weg');
    await addVacation(page, 'QA3828 AC3 Urlaub 1');
    await addVacation(page, 'QA3828 AC3 Urlaub 2');
    const { writes: first, succeeded: firstOk } = await save(page, sent);
    console.log(`  failed save: ${fmt(first)}`);
    expect(first.filter((s) => s.method === 'POST' && s.path === '/practice_contacts' && s.status === 201).length, 'both contacts were created').toBe(2);
    expect(first.filter((s) => s.method === 'POST' && VACATION_POST.test(s.path)).map((s) => s.status), 'one vacation created, one refused').toEqual([201, 422]);
    expect(firstOk).toBe(false);

    await removeRow(page, DROP); // AC2: the admin removes a contact the failed save created
    await page.unroute(VACATION_POST);
    const { writes: retry, succeeded } = await save(page, sent);
    console.log(`  retry: ${fmt(retry)}`);
    expect(retry.filter((s) => s.status >= 400), 'nothing in the retry fails').toEqual([]);
    expect(retry.filter((s) => s.method === 'POST' && s.path === '/practice_contacts'), 'AC3: no contact is created a second time').toEqual([]);
    expect(retry.filter((s) => s.method === 'DELETE' && s.path.startsWith('/practice_contacts/')).length, 'AC2: the removed contact is deleted').toBe(1);
    expect(retry.filter((s) => s.method === 'POST' && VACATION_POST.test(s.path)).length, 'AC3: only the refused vacation is created').toBe(1);
    expect(succeeded, 'the retry succeeds').toBe(true);

    const p = await a.get(`/practices/${practiceId}`);
    const phones = p.practiceContacts.map((c: any) => c.phoneNumber).sort();
    const reasons = p.vacations.map((v: any) => v.reason);
    console.log(`  practice now: contacts ${phones.join(', ')}; vacations ${reasons.join(', ')}`);
    expect(phones, 'AC2: the removed contact is gone; AC3: the kept one exists once').toEqual(['030 3828000', KEEP].sort());
    expect(p.vacations.length, 'AC3: exactly the two new vacations were added').toBe(before.vacations.length + 2);
    for (const r of ['QA3828 AC3 Urlaub 1', 'QA3828 AC3 Urlaub 2']) expect(reasons.filter((x: string) => x === r).length, `"${r}" once`).toBe(1);
  });

  test('AC4 — a save that succeeds the first time behaves as before: one write per change, nothing deleted', {
    tag: ['@SuperAdmin', '@PracticeFormRetry', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const a = api(request, await token(request));
    const before = await a.get(`/practices/${practiceId}`);
    const sent = recordWrites(page);
    await openForm(page, practiceId);
    await addVacation(page, 'QA3828 AC4 Urlaub');
    const { writes, succeeded } = await save(page, sent);
    console.log(`  save: ${fmt(writes)}`);
    expect(succeeded, 'saved first time').toBe(true);
    expect(writes.filter((s) => s.status >= 400)).toEqual([]);
    expect(writes.filter((s) => s.method === 'DELETE'), 'nothing deleted').toEqual([]);
    expect(writes.filter((s) => s.method === 'POST').map((s) => s.path), 'one create: the new vacation').toEqual(['/vacations']);
    const p = await a.get(`/practices/${practiceId}`);
    expect(p.vacations.length).toBe(before.vacations.length + 1);
    expect(p.practiceContacts.length).toBe(before.practiceContacts.length);
    expect(p.practiceBsnrs.length).toBe(before.practiceBsnrs.length);
  });
});
