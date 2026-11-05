import { createHmac } from 'node:crypto';
import { test, expect, type APIRequestContext, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3854 (PR #3870, merged into `release/3.16.0` 2026-09-29) — after a Super Admin resets a user's
 * two-factor login, the Team page row reads "Aus" at once and after a reload, and the user's own profile
 * reads "ausgeschaltet" without a new login.
 *
 * The fix: `TeamScreen` invalidates every cached `users` query after the reset (the reset is a plain
 * `fetch`, so no mutation did it), and `ProfileScreen` re-reads `/me` on every focus.
 *
 * WRITES TO STAGING, on a user this file CREATES: a throw-away test therapist, signed in on the web
 * FIRST (once two-factor is on, `POST /auth` answers 401 `two_factor_required`), then enrolled through
 * `/me/2fa/enroll` + `/me/2fa/confirm` with a TOTP computed here. The Super Admin resets it twice — once
 * from the row's "Zwei-Faktor zurücksetzen" link and once from the "⋮" menu, which the redesigned page
 * added — and `afterAll` deletes the user. The tablet half of AC3 is the PM's emulator run; the profile
 * code is shared, and the web is checked here.
 */

const API = 'https://api.staging.therapios.de';
const PASSWORD = 'Qa3854!Zwei-Faktor-Reset-2026';
const SA = STAGING_CREDENTIALS.superadmin;
const ON = 'Die Zwei-Faktor-Authentifizierung ist eingeschaltet.';
const OFF = 'Die Zwei-Faktor-Authentifizierung ist ausgeschaltet.';
const DONE = 'Die Zwei-Faktor-Authentifizierung wurde zurückgesetzt.';

function totp(secret: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/[\s=]/g, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function auth(request: APIRequestContext, username: string, password: string) {
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: { username, password }, timeout: 60_000 }).catch(() => null);
    if (r && r.status() !== 429 && r.status() < 500) return { status: r.status(), body: await r.json().catch(() => ({})) };
    await new Promise((z) => setTimeout(z, 10_000));
  }
  throw new Error(`/auth kept failing for ${username}`);
}

/** Two-factor on for the user behind `token`: enrol, then confirm with a fresh code. */
async function enrol(request: APIRequestContext, token: string) {
  const h = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const e = await request.post(`${API}/me/2fa/enroll`, { headers: h, data: {}, timeout: 60_000 });
  expect(e.status(), 'enrol').toBe(200);
  const { secret } = await e.json();
  if (30_000 - (Date.now() % 30_000) < 4_000) await new Promise((z) => setTimeout(z, 5_000));
  const c = await request.post(`${API}/me/2fa/confirm`, { headers: h, data: { code: totp(secret) }, timeout: 60_000 });
  expect(c.status(), `confirm: ${await c.text()}`).toBe(200);
}

const twoFactorOf = async (request: APIRequestContext, saToken: string, id: number) =>
  (await (await request.get(`${API}/users/${id}`, { headers: { Authorization: `Bearer ${saToken}`, Accept: 'application/json' } })).json()).twoFactorEnabled;

async function signedIn(browser: Browser, refresh: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, baseURL: 'https://staging.therapios.de' });
  const page = await ctx.newPage();
  await seedRefreshToken(page, refresh, { once: true }); // reload-safe: the app's rotated token survives a reload
  return page;
}

/** The Team page, searched for the user; returns the row's "Zwei-Faktor" cell text. */
async function searchTeam(page: Page, name: string) {
  const box = page.getByRole('textbox', { name: 'Benutzer suchen' });
  await box.waitFor({ timeout: 120_000 });
  await page.waitForTimeout(2_000);
  await box.fill('', { timeout: 10_000 });
  // The search matches the first OR the last name, not "first last" (the full name finds 0), so the
  // last name is typed — slowly: typed fast it finds nothing (PM note).
  await box.pressSequentially(name.split(' ').slice(1).join(' '), { delay: 120, timeout: 30_000 });
  await expect(page.getByRole('button', { name: `Aktionen für ${name}` })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^\d+ Nutzer · /).first()).toHaveText(/^1 Nutzer · /, { timeout: 30_000 });
}
/** The row's two-factor cell: its value and whether the inline reset link is there. */
async function cell(page: Page, name: string) {
  return page.evaluate((n) => {
    const actions = document.querySelector(`[aria-label="Aktionen für ${n}"]`);
    if (!actions) return null;
    // The row: the nearest ancestor of the row's "⋮" button that also holds the user's name.
    let row: Element | null = actions;
    while (row && !(row.textContent || '').includes(n)) row = row.parentElement;
    const leaves = [...row!.querySelectorAll('*')].filter((e) => e.childElementCount === 0).map((e) => (e.textContent || '').trim()).filter(Boolean);
    const i = leaves.findIndex((t) => t === 'Ein' || t === 'Aus');
    return { value: i >= 0 ? leaves[i] : null, link: leaves.includes('Zwei-Faktor zurücksetzen'), leaves };
  }, name);
}

async function confirmReset(page: Page) {
  await page.getByTestId('two-factor-reset-password').fill(SA.password, { timeout: 30_000 });
  const res = page.waitForResponse((r) => /\/2fa\/reset$/.test(r.url()) && r.request().method() === 'POST', { timeout: 120_000 });
  await page.getByText('Zwei-Faktor-Authentifizierung zurücksetzen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  return (await res).status();
}

/** In-app navigation to the profile (T Board → avatar → "Profil bearbeiten"), no reload. */
async function reopenProfile(page: Page) {
  await page.getByRole('button', { name: 'T Board' }).first().click({ timeout: 30_000 }).catch(() => page.getByText('T Board', { exact: true }).first().click({ timeout: 30_000 }));
  await page.waitForTimeout(3_000);
  await page.getByText(/^[A-Z]{2}$/).filter({ visible: true }).last().click({ timeout: 30_000 }); // the avatar
  await page.getByText('Profil bearbeiten', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
}

test.describe('#3854 two-factor shows "Aus" right after a Super Admin reset', () => {
  test.describe.configure({ mode: 'serial' });
  const name = `QA Reset ${Date.now() % 100000}`;
  const email = `qa3854.${Date.now()}@test.therapios.de`;
  let userId = 0;
  let saToken = '';

  test.afterAll(async ({ request }) => {
    if (!userId) return;
    saToken ||= (await auth(request, SA.email, SA.password)).body.token;
    const r = await request.delete(`${API}/users/${userId}`, { headers: { Authorization: `Bearer ${saToken}` }, timeout: 60_000 });
    console.log(`  cleanup: DELETE /users/${userId} → ${r.status()}`);
  });

  test('AC1 + AC2 + AC3 (web) — row "Aus" at once and after a reload; the user\'s open session reads "ausgeschaltet" on reopening the profile; the "⋮" menu reset does the same', {
    tag: ['@SuperAdmin', '@TwoFactorReset3854', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    saToken = (await auth(request, SA.email, SA.password)).body.token;
    const [first, ...rest] = name.split(' ');
    const created = await request.post(`${API}/users`, {
      headers: { Authorization: `Bearer ${saToken}`, 'Content-Type': 'application/ld+json', Accept: 'application/ld+json' },
      data: { email, firstName: first, lastName: rest.join(' '), roles: ['ROLE_THERAPIST'], plainPassword: PASSWORD, active: true, isTestAccount: true },
    });
    expect(created.status()).toBe(201);
    userId = (await created.json()).id;
    console.log(`  created throw-away therapist ${userId} "${name}"`);

    // The user signs in on the web BEFORE two-factor is on, then switches it on.
    const login = await auth(request, email, PASSWORD);
    const user = await signedIn(browser, login.body.refresh_token);
    await enrol(request, login.body.token);
    expect(await twoFactorOf(request, saToken, userId)).toBe(true);
    expect((await auth(request, email, PASSWORD)).body.code, 'two-factor is now required at login').toBe('two_factor_required');

    await user.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(user.getByText(ON).filter({ visible: true }), 'the user\'s profile reads "eingeschaltet" before the reset').toBeVisible({ timeout: 120_000 });

    // ── AC1: the Super Admin resets it from the row link ──
    const admin = await signedIn(browser, (await auth(request, SA.email, SA.password)).body.refresh_token);
    await admin.goto('/team', { waitUntil: 'domcontentloaded' });
    await searchTeam(admin, name);
    const before = await cell(admin, name);
    console.log(`  before: ${JSON.stringify({ value: before?.value, link: before?.link })}`);
    expect(before?.value).toBe('Ein');
    expect(before?.link).toBe(true);
    await admin.getByText('Zwei-Faktor zurücksetzen', { exact: true }).filter({ visible: true }).first().click({ timeout: 15_000 });
    const status = await confirmReset(admin);
    expect(status, 'POST /users/{id}/2fa/reset').toBe(204);
    await expect(admin.getByText(DONE).first(), 'the success message').toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await cell(admin, name))?.value, { timeout: 30_000, message: 'the row reads "Aus" without a reload' }).toBe('Aus');
    const after = await cell(admin, name);
    console.log(`  after (no reload): ${JSON.stringify({ value: after?.value, link: after?.link })}, message shown`);
    expect(after?.link, 'no reset link any more').toBe(false);
    await admin.screenshot({ path: test.info().outputPath('ac1-row-aus.png') });
    expect(await twoFactorOf(request, saToken, userId)).toBe(false);

    // ── AC2: a reload (the persisted query cache is restored on load — the original bug) ──
    await admin.reload({ waitUntil: 'domcontentloaded' });
    await searchTeam(admin, name);
    const reloaded = await cell(admin, name);
    console.log(`  after reload: ${JSON.stringify({ value: reloaded?.value, link: reloaded?.link })}`);
    expect(reloaded?.value).toBe('Aus');
    expect(reloaded?.link).toBe(false);

    // ── AC3 (web): the user's session, open since before the reset, no logout ──
    const stillOpen = await user.getByText(ON).filter({ visible: true }).isVisible();
    console.log(`  user's profile left open: ${stillOpen ? 'still "eingeschaltet"' : 'already "ausgeschaltet"'} (AC3 asks on opening the profile)`);
    // The earlier profile screen stays mounted, hidden, beside the reopened one — read visible copies only.
    await reopenProfile(user);
    await expect(user.getByText(OFF).filter({ visible: true }), 'the reopened profile reads "ausgeschaltet"').toBeVisible({ timeout: 60_000 });
    await expect(user.getByText(ON).filter({ visible: true })).toHaveCount(0);
    await expect(user.getByText('Einrichten', { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await user.screenshot({ path: test.info().outputPath('ac3-profile-aus.png') });
    expect((await auth(request, email, PASSWORD)).status, 'the password alone signs in again').toBe(200);

    // ── The same through the "⋮" menu, after switching two-factor on again ──
    await enrol(request, (await auth(request, email, PASSWORD)).body.token);
    console.log(`  re-enrolled: API twoFactorEnabled ${await twoFactorOf(request, saToken, userId)}`);

    // OBSERVATION (outside the ACs, reported not asserted): the SAME admin tab reloaded keeps showing
    // "Aus". After a reload the list is restored from the persisted query cache
    // (`therapios\REACT_QUERY_OFFLINE_CACHE`, which holds twoFactorEnabled false) and the list request
    // is not sent again — only the tab-count requests (`itemsPerPage=1`) go out. The reset itself
    // invalidates that cache, which is why AC2 holds; a change made ELSEWHERE does not reach it.
    const listRequests: string[] = [];
    admin.on('request', (r) => { if (/\/users\?/.test(r.url()) && !/itemsPerPage=1(&|$)/.test(r.url())) listRequests.push(r.url()); });
    await admin.reload({ waitUntil: 'domcontentloaded' });
    await searchTeam(admin, name);
    await admin.waitForTimeout(20_000);
    const stale = (await cell(admin, name))?.value;
    const persisted = await admin.evaluate(() => (localStorage.getItem('therapios\\REACT_QUERY_OFFLINE_CACHE') || '').includes('qa3854'));
    console.log(`  OBSERVATION same tab reloaded 20 s: row "${stale}" (API true), list requests sent: ${listRequests.length}, user in persisted cache: ${persisted}`);
    await admin.context().close();

    // ── The "⋮" menu reset, in a fresh browser (no persisted cache) ──
    const admin2 = await signedIn(browser, (await auth(request, SA.email, SA.password)).body.refresh_token);
    await admin2.goto('/team', { waitUntil: 'domcontentloaded' });
    await searchTeam(admin2, name);
    expect((await cell(admin2, name))?.value, 'a fresh browser shows it on again').toBe('Ein');
    await admin2.getByRole('button', { name: `Aktionen für ${name}` }).click({ timeout: 15_000 });
    await admin2.getByText('Zwei-Faktor zurücksetzen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    expect(await confirmReset(admin2)).toBe(204);
    await expect.poll(async () => (await cell(admin2, name))?.value, { timeout: 30_000, message: 'menu reset: "Aus" without a reload' }).toBe('Aus');
    expect((await cell(admin2, name))?.link).toBe(false);
    console.log('  menu reset: row "Aus", no link, no reload');

    await admin2.context().close();
    await user.context().close();
  });
});
