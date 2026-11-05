import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * RC 3.17 #4163 — announcement screens and the notification centre on the V2 kit / `dataprovider`.
 *  AC1 list: tabs + counts, search, type filter, pagination all hit the API;
 *  AC2 add creates with the chosen active state and expiry;  AC3 edit changes and saves all four fields;
 *  AC4 delete asks first and removes the row;  AC5 the centre reads (`GET /notification-center?…user=`) and marks
 *  read (`POST /notifications/mark-as-read`) through the data layer;  AC6 rows/pinned block show type, message,
 *  expiry;  AC7 German texts complete (no raw key on screen).
 *
 * WRITES: two test announcements "QA4163 …" are created INACTIVE and deleted again. AC3 must switch "Aktiv" on;
 * the test switches it off through the API right after the save, so it is live for seconds only.
 * AC5's unread notification and AC6's pinned block are INJECTED into the panel's own response
 * (`page.route`) and the mark-as-read request is answered in the browser — staging's QA accounts hold no
 * notification, and nothing about it reaches the server.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const stamp = Date.now();
const MSG_A = `QA4163 A ${stamp}`; const MSG_B = `QA4163 B ${stamp}`;

let rq: APIRequestContext; let tok = '';
const H = () => ({ Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' });
const get = async (p: string) => { const r = await rq.get(`${API}${p}`, { headers: H(), timeout: 120_000 }); return { status: r.status(), body: r.status() === 200 ? await r.json() : null }; };
const patch = (p: string, d: unknown) => rq.patch(`${API}${p}`, { headers: { ...H(), 'Content-Type': 'application/merge-patch+json' }, data: JSON.stringify(d) });
const find = async (msg: string) => ((await get(`/announcements?itemsPerPage=50&message=${encodeURIComponent(msg)}`)).body?.member ?? []).find((a: any) => a.message === msg);

const rawKeys = (page: Page) => page.evaluate(() => [...document.querySelectorAll('body *')]
  .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length)
  .map((e) => (e.textContent || '').trim()).filter((t) => /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,}$/.test(t)));

async function openList(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/announcement', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('board-tab-count-all')).toBeVisible({ timeout: 120_000 });
  await expect.poll(async () => page.getByTestId('v2-row').count(), { timeout: 60_000 }).toBeGreaterThan(0);
}

/** Fills the add/edit form. */
async function fill(page: Page, o: { type?: string; message: string; active: boolean; preset: string }) {
  if (o.type) {
    await page.getByRole('button', { name: /^Ankündigungstyp:/ }).click({ timeout: 15_000 });
    await page.getByText(o.type, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  }
  await page.getByTestId('announcement-field-message').fill(o.message);
  const sw = page.getByRole('switch', { name: 'Aktiv' });
  if (((await sw.getAttribute('aria-checked')) === 'true') !== o.active) await sw.click({ timeout: 10_000 });
  await expect(sw).toHaveAttribute('aria-checked', String(o.active));
  await page.getByText('Läuft ab am', { exact: true }).first().click({ timeout: 10_000 });
  await page.getByText(o.preset, { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
}

test.describe('#4163 announcements and the notification centre in V2', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) {
      const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null);
      if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000));
    }
  });
  test.afterAll(async () => {
    for (const m of [MSG_A, MSG_B, `${MSG_A} edited`]) {
      const a = await find(m).catch(() => null);
      if (a) console.log(`  cleanup: DELETE /announcements/${a.id} → ${(await rq.delete(`${API}/announcements/${a.id}`, { headers: H() })).status()}`);
    }
    await rq.dispose();
  });

  test('AC1 + AC7 — tabs and counts equal the API; search, type filter and page 2 are server requests; no raw keys', {
    tag: ['@SuperAdmin', '@Announcements4163', '@ReadOnly'],
  }, async ({ page }) => {
    const reqs: string[] = [];
    page.on('request', (r) => { if (/\/announcements\?/.test(r.url())) reqs.push(decodeURIComponent(r.url())); });
    await openList(page);
    const api = { all: (await get('/announcements')).body.totalItems, active: (await get('/announcements?active=true')).body.totalItems, inactive: (await get('/announcements?active=false')).body.totalItems };
    const tabs = { all: await page.getByTestId('board-tab-count-all').innerText(), active: await page.getByTestId('board-tab-count-active').innerText(), inactive: await page.getByTestId('board-tab-count-inactive').innerText() };
    console.log(`  tabs ${JSON.stringify(tabs)} vs API ${JSON.stringify(api)}`);
    expect(Number(tabs.all)).toBe(api.all);
    expect(Number(tabs.active)).toBe(api.active);
    expect(Number(tabs.inactive)).toBe(api.inactive);
    await expect(page.getByText(`${api.all} Ankündigungen · ${api.active} aktiv`).first()).toBeVisible();

    let mark = reqs.length;
    await page.getByTestId('board-tab-count-inactive').click();
    await expect.poll(() => reqs.slice(mark).some((u) => /active=false/.test(u)), { timeout: 30_000 }).toBe(true);
    mark = reqs.length;
    await page.getByTestId('board-tab-count-all').click();
    const search = page.getByPlaceholder('Nachrichten durchsuchen');
    await search.fill('1783055776722');
    await search.press('Enter');
    await expect.poll(() => reqs.slice(mark).some((u) => /message=1783055776722/.test(u)), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => page.getByTestId('v2-row').count(), { timeout: 30_000 }).toBe(1);
    await search.fill('');
    await search.press('Enter');
    mark = reqs.length;
    await page.getByRole('button', { name: 'Typ', exact: true }).first().click({ timeout: 15_000 });
    await page.getByText('Neue Funktion', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    await expect.poll(() => reqs.slice(mark).some((u) => /type=new_feature/.test(u)), { timeout: 30_000 }).toBe(true);
    // With a value the button is named after it; open it again and go back to "Alle".
    await page.keyboard.press('Escape').catch(() => {});
    console.log(`  type filter names now: ${JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? '').filter((l) => /^Typ/.test(l))))}`);
    // The reset is the "✕" painted right of the label (its button has no size of its own to click).
    const lbl = (await page.getByText('Typ: Neue Funktion', { exact: true }).first().boundingBox())!;
    await page.mouse.click(lbl.x + lbl.width + 17, lbl.y + lbl.height / 2);
    await expect(page.getByRole('button', { name: 'Typ', exact: true })).toBeVisible({ timeout: 15_000 });
    if (api.all > 10) {
      mark = reqs.length;
      await page.getByRole('button', { name: 'Seite 2' }).click({ timeout: 15_000 });
      await expect.poll(() => reqs.slice(mark).some((u) => /page=2/.test(u)), { timeout: 30_000 }).toBe(true);
    }
    console.log(`  list requests: ${reqs.map((u) => u.replace(/^.*\/announcements/, '')).join(' | ')}`);
    expect(await rawKeys(page), 'no raw translation key on the list').toEqual([]);
  });

  test('AC2 — "Ankündigung hinzufügen" creates with the chosen active state and expiry', {
    tag: ['@SuperAdmin', '@Announcements4163', '@Mutating'],
  }, async ({ page }) => {
    for (const msg of [MSG_A, MSG_B]) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/announcement/add', { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('announcement-field-message')).toBeVisible({ timeout: 120_000 });
      expect(await rawKeys(page), 'no raw key on the form').toEqual([]);
      await fill(page, { message: msg, active: false, preset: 'In 1 Stunde' });
      const t0 = Date.now();
      const post = page.waitForRequest((r) => r.method() === 'POST' && /\/announcements$/.test(r.url()), { timeout: 30_000 });
      await page.getByTestId('announcement-save').click({ timeout: 15_000 });
      const body = JSON.parse((await post).postData() ?? '{}');
      console.log(`  POST ${JSON.stringify(body)}`);
      expect(body.active).toBe(false);
      const exp = Date.parse(body.expiresAt);
      expect(Math.abs(exp - (t0 + 3600_000)), 'expiry one hour ahead').toBeLessThan(5 * 60_000);
      await expect.poll(() => find(msg).then((a) => !!a), { timeout: 30_000 }).toBe(true);
      const a = await find(msg);
      console.log(`  stored #${a.id}: active ${a.active}, expiresAt ${a.expiresAt}, type ${a.type}`);
      expect(a.active).toBe(false);
      expect(Math.abs(Date.parse(a.expiresAt) - exp)).toBeLessThan(60_000);
    }
  });

  test('AC3 — edit loads, changes and saves type, message, active and expiry in one save', {
    tag: ['@SuperAdmin', '@Announcements4163', '@Mutating'],
  }, async ({ page }) => {
    const a = await find(MSG_A);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/announcement/${a.id}/edit`, { waitUntil: 'domcontentloaded' });
    const msg = page.getByTestId('announcement-field-message');
    await expect(msg).toHaveValue(MSG_A, { timeout: 120_000 });
    await expect(page.getByRole('switch', { name: 'Aktiv' })).toHaveAttribute('aria-checked', 'false');
    const t0 = Date.now();
    await fill(page, { type: 'Neue Funktion', message: `${MSG_A} edited`, active: true, preset: 'In 1 Tag' });
    const req = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith(`/announcements/${a.id}`), { timeout: 30_000 });
    await page.getByTestId('announcement-save').click({ timeout: 15_000 });
    const body = JSON.parse((await req).postData() ?? '{}');
    // Live for seconds only: switch it off again straight away.
    const off = await patch(`/announcements/${a.id}`, { active: false });
    console.log(`  PATCH ${JSON.stringify(body)}; switched off again → ${off.status()}`);
    expect(body).toMatchObject({ type: 'new_feature', message: `${MSG_A} edited`, active: true });
    expect(Math.abs(Date.parse(body.expiresAt) - (t0 + 86400_000))).toBeLessThan(5 * 60_000);
    const stored = (await get(`/announcements/${a.id}`)).body;
    expect(stored.type).toBe('new_feature');
    expect(stored.message).toBe(`${MSG_A} edited`);
    expect(Math.abs(Date.parse(stored.expiresAt) - Date.parse(body.expiresAt))).toBeLessThan(60_000);
  });

  test('AC4 — delete asks for confirmation first and then removes the row', {
    tag: ['@SuperAdmin', '@Announcements4163', '@Mutating'],
  }, async ({ page }) => {
    const b = await find(MSG_B);
    const reqs: string[] = [];
    page.on('request', (r) => { if (r.method() === 'DELETE') reqs.push(r.url()); });
    await openList(page);
    await page.getByPlaceholder('Nachrichten durchsuchen').fill(MSG_B);
    await page.getByPlaceholder('Nachrichten durchsuchen').press('Enter');
    await expect.poll(async () => page.getByTestId('v2-row').count(), { timeout: 30_000 }).toBe(1);
    await page.getByRole('button', { name: /^Aktionen für / }).filter({ visible: true }).first().click({ timeout: 15_000 });
    await page.getByText('Löschen', { exact: true }).filter({ visible: true }).first().click({ timeout: 15_000 });
    await expect(page.getByText('Ankündigung löschen?').first()).toBeVisible({ timeout: 15_000 });
    const dialog = (await page.evaluate(() => document.body.innerText)).split('\n').filter((l) => /löschen|verschwindet|QA4163/.test(l)).join(' | ');
    console.log(`  dialog: ${dialog}`);
    expect(reqs, 'nothing deleted before confirming').toEqual([]);
    await page.getByText('Löschen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    await expect.poll(() => reqs.length, { timeout: 30_000 }).toBe(1);
    await expect.poll(async () => (await get(`/announcements/${b.id}`)).status, { timeout: 30_000 }).toBe(404);
    await expect.poll(async () => page.getByTestId('v2-row').count(), { timeout: 30_000 }).toBe(0);
    console.log(`  DELETE ${reqs[0].replace(API, '')}; the API answers 404`);
  });

  test('AC5 + AC6 — the bell reads the centre for this user, marks read via the data layer, and shows type, message, expiry', {
    tag: ['@SuperAdmin', '@Announcements4163', '@ReadOnly'],
  }, async ({ page }) => {
    const me = (await get('/me')).body;
    const expires = new Date(Date.now() + 2 * 3600_000).toISOString();
    const reads: string[] = []; const marks: string[] = [];
    // Inject one unread notification and one active announcement with an expiry into the panel's answer.
    await page.route(/api\.staging\.therapios\.de\/notification-center/, async (route) => {
      reads.push(route.request().url());
      const res = await route.fetch();
      const body = await res.json();
      const m = body.member?.[0] ?? body['hydra:member']?.[0];
      m.notifications = [{ id: 999001, title: 'VO läuft bald ab', message: 'QA4163 injizierte Benachrichtigung', type: 'prescription_expiring', createdAt: new Date().toISOString() }, ...(m.notifications ?? [])];
      m.announcements = [{ '@id': '/announcements/999002', id: 999002, message: 'QA4163 injizierte Ankündigung', type: 'new_feature', active: true, expiresAt: expires, createdAt: new Date().toISOString() }, ...(m.announcements ?? [])];
      await route.fulfill({ response: res, json: body });
    });
    await page.route(/api\.staging\.therapios\.de\/notifications\/mark-as-read/, async (route) => {
      marks.push(route.request().postData() ?? '');
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"count":1}' });
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /^Benachrichtigungen/ }).click({ timeout: 120_000 });
    await expect(page.getByText('QA4163 injizierte Ankündigung').first()).toBeVisible({ timeout: 60_000 });
    const panel = (await page.evaluate(() => document.body.innerText)).split('\n').map((s) => s.trim()).filter(Boolean);
    const i = panel.findIndex((l) => l === 'QA4163 injizierte Ankündigung');
    console.log(`  reads: ${[...new Set(reads.map((u) => decodeURIComponent(u).replace(API, '')))].join(' | ')}`);
    console.log(`  pinned block: ${panel.slice(Math.max(0, i - 4), i + 1).join(' | ')}`);
    expect(reads.some((u) => decodeURIComponent(u).includes(`user=${me.id}`)), 'the centre is read for this user').toBe(true);
    expect(panel.slice(Math.max(0, i - 4), i).join(' '), 'type and expiry in the pinned block').toMatch(/Neue Funktion[\s\S]*Läuft ab/);
    expect(await rawKeys(page), 'no raw key in the panel').toEqual([]);

    // Mark read: the unread entry's click sends the data layer's POST.
    const entry = page.getByText('QA4163 injizierte Benachrichtigung').first();
    if (!(await entry.isVisible().catch(() => false))) await page.getByText(/^Ungelesen/).first().click({ timeout: 15_000 }).catch(() => {});
    await entry.click({ timeout: 15_000 });
    await expect.poll(() => marks.length, { timeout: 30_000 }).toBeGreaterThan(0);
    console.log(`  mark-as-read body ${marks[0]}`);
    expect(JSON.parse(marks[0])).toEqual({ id: [999001] });
    await page.unrouteAll({ behavior: 'ignoreErrors' }); // the panel refetches every 2 min
  });
});
