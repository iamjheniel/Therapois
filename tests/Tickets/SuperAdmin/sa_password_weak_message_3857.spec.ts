import { test, expect, type APIRequestContext, type Browser, type Page, type Response } from '../../fixtures/session';
import { mintUiSession, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3857 (PR #3888 into `release/3.16.0`) — the "too easy to guess" password refusal is German.
 *
 * The rule is ONE constraint on `User::plainPassword` (`Assert\PasswordStrength`, STRENGTH_MEDIUM), and
 * all three screens send the password to the server and render the violation it answers with: the Team
 * page ("Nutzer hinzufügen", `POST /users`), the profile screen (`PATCH /users/{id}`) and the reset page
 * (`POST /password/reset`, whose controller runs `validator->validate($user)` on the same entity).
 *
 * WRITES TO STAGING, on a user this file CREATES: the Team test creates one throw-away admin (the
 * strong-password half of AC2), the profile test changes that user's own password, and `afterAll`
 * deletes the user. A weak password is refused, so the weak halves write nothing.
 *
 * The reset page needs a token that only arrives by e-mail (`POST /password/reset` checks the token
 * BEFORE the password — a bogus token answers 400 `invalid_reset_token`, asserted below), so the page is
 * driven with a fake token and the reset request answered in the browser with the server's own
 * violation for the same constraint (captured from the real `POST /users` refusal). The real reset
 * round trip with the e-mailed link is the PM's run (14 Oct 2026, 422 then 204).
 */

const API = 'https://api.staging.therapios.de';
const WEAK = 'thera.test1';
const STRONG = 'Qa3857!Starkes-Passwort-2026';
const STRONG2 = 'Qa3857!Noch-Ein-Neues-2026';
const GERMAN = 'Dieses Passwort ist zu leicht zu erraten. Bitte verwenden Sie ein längeres Passwort oder mehr unterschiedliche Zeichenarten.';
const ENGLISH = 'This password is too easy to guess';

async function token(request: APIRequestContext, username: string, password: string): Promise<{ status: number; token?: string }> {
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: { username, password }, timeout: 60_000 }).catch(() => null);
    if (!r) { await new Promise((z) => setTimeout(z, 5_000)); continue; }
    if (r.status() === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    return { status: r.status(), token: r.ok() ? (await r.json()).token : undefined };
  }
  throw new Error(`no answer from /auth for ${username}`);
}

/** The visible message, and whether it sits below the given password input. */
async function messageUnder(page: Page, inputTestId: string) {
  const msg = page.getByText(GERMAN, { exact: true }).filter({ visible: true }).first();
  await expect(msg, 'the German weak-password message shows').toBeVisible({ timeout: 30_000 });
  const field = await page.getByTestId(inputTestId).first().boundingBox();
  const box = await msg.boundingBox();
  console.log(`    field y ${Math.round(field!.y)}–${Math.round(field!.y + field!.height)}, message y ${Math.round(box!.y)} (x ${Math.round(box!.x)})`);
  expect(box!.y, 'the message sits under the password field').toBeGreaterThanOrEqual(field!.y + field!.height - 2);
  expect(box!.y - (field!.y + field!.height), 'directly under it').toBeLessThan(60);
  await expect(page.getByText(ENGLISH).filter({ visible: true }), 'no English sentence anywhere').toHaveCount(0);
}

async function fresh(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, baseURL: 'https://staging.therapios.de' });
  return { ctx, page: await ctx.newPage() };
}

const waitFor = (page: Page, method: string, re: RegExp) =>
  page.waitForResponse((r) => r.request().method() === method && re.test(r.url()), { timeout: 60_000 });

test.describe('#3857 the weak-password message is German', () => {
  test.describe.configure({ mode: 'serial' });
  const email = `qa3857.${Date.now()}@test.therapios.de`;
  let userId = 0;
  let serverBody = '';

  test.afterAll(async ({ request }) => {
    if (!userId) return;
    const sa = await token(request, STAGING_CREDENTIALS.superadmin.email, STAGING_CREDENTIALS.superadmin.password);
    const r = await request.delete(`${API}/users/${userId}`, { headers: { Authorization: `Bearer ${sa.token}` }, timeout: 60_000 });
    console.log(`  cleanup: DELETE /users/${userId} → ${r.status()}`);
  });

  test('API — the constraint answers in German on create, whatever the request language; a bogus reset token is refused before the password is checked', {
    tag: ['@SuperAdmin', '@PasswordWeakMessage3857'],
  }, async ({ request }) => {
    const admin = await token(request, STAGING_CREDENTIALS.admin.email, STAGING_CREDENTIALS.admin.password);
    for (const lang of ['de', 'en']) {
      const r = await request.post(`${API}/users`, {
        headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/ld+json', Accept: 'application/ld+json', 'Accept-Language': lang },
        data: { email, firstName: 'QA', lastName: 'Passwort 3857', roles: ['ROLE_ADMIN'], plainPassword: WEAK, confirmPassword: WEAK, active: true, isTestAccount: true },
      });
      const body = await r.json();
      console.log(`  Accept-Language ${lang}: ${r.status()} ${JSON.stringify(body.violations)}`);
      expect(r.status()).toBe(422);
      expect(body.violations).toEqual([expect.objectContaining({ propertyPath: 'plainPassword', message: GERMAN })]);
    }
    const users = await (await request.get(`${API}/users?email=${encodeURIComponent(email)}`, { headers: { Authorization: `Bearer ${admin.token}`, Accept: 'application/ld+json' } })).json();
    expect(users.totalItems, 'no user was created').toBe(0);
    const reset = await request.post(`${API}/password/reset`, { data: { token: 'QA3857-not-a-token', plainPassword: WEAK, confirmPassword: WEAK } });
    expect(reset.status()).toBe(400);
    expect((await reset.json()).code).toBe('invalid_reset_token');
  });

  test('AC1 + AC2 Team page "Nutzer hinzufügen" (regular Admin) — weak refused in German under "Passwort", strong creates the user', {
    tag: ['@SuperAdmin', '@PasswordWeakMessage3857', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(300_000);
    const { ctx, page } = await fresh(browser);
    await mintUiSession(page, STAGING_CREDENTIALS.admin);
    await page.goto('/team', { waitUntil: 'domcontentloaded' });
    await page.getByText('Nutzer hinzufügen').first().waitFor({ timeout: 120_000 });
    await page.waitForTimeout(2_000);
    await page.getByText('Nutzer hinzufügen').first().click({ timeout: 15_000 });
    await page.getByText('Rolle auswählen').first().click({ timeout: 30_000 });
    // The top nav also reads "Admin" (first in the DOM, under the open list's backdrop); the option is the last one.
    await page.getByText('Admin', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
    await page.getByLabel('Vorname', { exact: true }).fill('QA', { timeout: 10_000 });
    await page.getByLabel('Nachname', { exact: true }).fill('Passwort 3857', { timeout: 10_000 });
    await page.getByLabel('E-Mail', { exact: true }).fill(email, { timeout: 10_000 });
    await page.getByTestId('user-password').fill(WEAK, { timeout: 10_000 });
    await page.getByTestId('user-password-confirm').fill(WEAK, { timeout: 10_000 });
    const add = page.getByText('Hinzufügen', { exact: true }).filter({ visible: true }).last();

    let res: Response = await Promise.all([waitFor(page, 'POST', /\/users$/), add.click({ timeout: 15_000 })]).then(([r]) => r);
    serverBody = await res.text();
    console.log(`  weak: POST /users → ${res.status()} ${serverBody}`);
    expect(res.status()).toBe(422);
    await messageUnder(page, 'user-password');
    await page.screenshot({ path: test.info().outputPath('team-weak.png') });

    await page.getByTestId('user-password').fill(STRONG, { timeout: 10_000 });
    await page.getByTestId('user-password-confirm').fill(STRONG, { timeout: 10_000 });
    res = await Promise.all([waitFor(page, 'POST', /\/users$/), add.click({ timeout: 15_000 })]).then(([r]) => r);
    const created = await res.json().catch(() => ({}));
    console.log(`  strong: POST /users → ${res.status()} id ${created.id}`);
    expect(res.status()).toBe(201);
    userId = created.id;
    await page.screenshot({ path: test.info().outputPath('team-strong.png') });
    expect((await token(request, email, STRONG)).status, 'the new user signs in with the strong password').toBe(200);
    await ctx.close();
  });

  test('AC1 + AC2 Profile screen "Neues Passwort (optional)" — weak refused in German, nothing saved; strong saves', {
    tag: ['@SuperAdmin', '@PasswordWeakMessage3857', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(300_000);
    test.skip(!userId, 'needs the user the Team test created');
    const { ctx, page } = await fresh(browser);
    await mintUiSession(page, { email, password: STRONG });
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await page.getByText('Neues Passwort (optional)').first().waitFor({ timeout: 120_000 });
    await page.waitForTimeout(4_000); // the profile reloads the user after it paints
    const save = page.getByText('Speichern', { exact: true }).filter({ visible: true }).last();

    await page.getByTestId('user-password').fill(WEAK, { timeout: 10_000 });
    const confirm = page.getByTestId('user-password-confirm');
    if (await confirm.isVisible().catch(() => false)) await confirm.fill(WEAK, { timeout: 10_000 });
    let res = await Promise.all([waitFor(page, 'PATCH', new RegExp(`/users/${userId}$`)), save.click({ timeout: 15_000 })]).then(([r]) => r);
    console.log(`  weak: PATCH /users/${userId} → ${res.status()} ${await res.text()}`);
    expect(res.status()).toBe(422);
    await messageUnder(page, 'user-password');
    await page.screenshot({ path: test.info().outputPath('profile-weak.png') });
    expect((await token(request, email, WEAK)).status, 'the weak password was not saved').toBe(401);
    expect((await token(request, email, STRONG)).status, 'the old password still works').toBe(200);

    await page.getByTestId('user-password').fill(STRONG2, { timeout: 10_000 });
    await expect(confirm).toBeVisible({ timeout: 10_000 });
    await confirm.fill(STRONG2, { timeout: 10_000 });
    res = await Promise.all([waitFor(page, 'PATCH', new RegExp(`/users/${userId}$`)), save.click({ timeout: 15_000 })]).then(([r]) => r);
    console.log(`  strong: PATCH /users/${userId} → ${res.status()}`);
    expect(res.status()).toBe(200);
    await page.screenshot({ path: test.info().outputPath('profile-strong.png') });
    expect((await token(request, email, STRONG2)).status, 'the new password signs in').toBe(200);
    expect((await token(request, email, STRONG)).status, 'the old one no longer does').toBe(401);
    await ctx.close();
  });

  test('AC1 + AC2 Reset page "Neues Passwort" — the server refusal shows in German under the field; a success goes to sign-in', {
    tag: ['@SuperAdmin', '@PasswordWeakMessage3857'],
  }, async ({ browser }) => {
    test.setTimeout(180_000);
    const violations = (JSON.parse(serverBody || '{}').violations ?? []).map((v: any) => ({ propertyPath: v.propertyPath, message: v.message }));
    expect(violations, 'the real server violation from the Team test').toEqual([{ propertyPath: 'plainPassword', message: GERMAN }]);
    const { ctx, page } = await fresh(browser);
    const sent: string[] = [];
    let answer: { status: number; body: string } = { status: 422, body: JSON.stringify({ violations }) };
    await ctx.route(/api\.staging\.therapios\.de\/password\/reset/, (r) => {
      sent.push(r.request().postData() ?? '');
      return r.fulfill({ status: answer.status, contentType: 'application/json', body: answer.body });
    });
    await page.goto('/reset-password?token=QA3857-fake-token', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('reset-password-new').waitFor({ timeout: 60_000 });
    await page.getByTestId('reset-password-new').fill(WEAK, { timeout: 10_000 });
    await page.getByTestId('reset-password-confirm').fill(WEAK, { timeout: 10_000 });
    await page.getByText('Passwort speichern', { exact: true }).click({ timeout: 10_000 });
    await expect.poll(() => sent.length, { timeout: 15_000 }).toBe(1);
    expect(JSON.parse(sent[0])).toMatchObject({ token: 'QA3857-fake-token', plainPassword: WEAK, confirmPassword: WEAK });
    await messageUnder(page, 'reset-password-new');
    await page.screenshot({ path: test.info().outputPath('reset-weak.png') });

    answer = { status: 204, body: '' };
    await page.getByTestId('reset-password-new').fill(STRONG, { timeout: 10_000 });
    await page.getByTestId('reset-password-confirm').fill(STRONG, { timeout: 10_000 });
    await page.getByText('Passwort speichern', { exact: true }).click({ timeout: 10_000 });
    await expect(page.getByText(/Dein Passwort wurde geändert/).first()).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: test.info().outputPath('reset-strong.png') });
    expect(sent.length).toBe(2);
    await ctx.close();
  });
});
