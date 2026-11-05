import { test, expect, type APIRequestContext, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4121 — a user who is not an Admin changes only their own name, e-mail, mobile number and password.
 *
 * WRITES TO STAGING, only on accounts this file CREATES (as the Super Admin, `isTestAccount`) and deletes in
 * `afterAll`: a therapist (with an employee number, an assigned TO staff member and follow-up ordering on),
 * an auditor, a user with no Flow role (the Praxis Flow staff shape) and an Admin (the AC5 caller).
 * AC2's own-account requests must not be STORED: the shipped rule keeps the saved value silently (200), which
 * AC2 allows, or refuses with the Localization Reference text — both are accepted, the stored value decides.
 */

const API = 'https://api.staging.therapios.de';
const SA = STAGING_CREDENTIALS.superadmin;
const REFUSAL = 'Sie können nur Ihren Namen, Ihre E-Mail-Adresse, Ihre Handynummer und Ihr Passwort ändern.';
const PW = 'Qa4121!Wegwerf-Konto-2026';
const PW2 = 'Qa4121!Neues-Passwort-2026';
const TAG = `Q4121x${Date.now().toString(36)}`;
/** A unique mobile number (the field is unique across users). */
const mobile = (n: number) => `+4917${String(Date.now()).slice(-7)}${n}`;
const TO_STAFF = 203; // Samanta Harzman, a TO staff member (only referenced, never written)

type Key = 'ther' | 'auditor' | 'praxis' | 'admin';
type U = { id: number; email: string; name: string };
const acc: Record<Key, U> = {} as never;

async function token(request: APIRequestContext, username: string, password: string): Promise<{ status: number; token?: string }> {
  for (let i = 0; i < 8; i++) {
    const r = await request.post(`${API}/auth`, { data: { username, password }, timeout: 60_000 }).catch(() => null);
    if (!r) { await new Promise((z) => setTimeout(z, 5_000)); continue; }
    if (r.status() === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    return { status: r.status(), token: r.ok() ? (await r.json()).token : undefined };
  }
  throw new Error(`no answer from /auth for ${username}`);
}
const H = (t: string) => ({ Authorization: `Bearer ${t}`, Accept: 'application/ld+json' });
const patch = (request: APIRequestContext, t: string, id: number, data: object) =>
  request.patch(`${API}/users/${id}`, { headers: { ...H(t), 'Content-Type': 'application/merge-patch+json' }, data, timeout: 60_000 });
const read = async (request: APIRequestContext, t: string, id: number) =>
  (await request.get(`${API}/users/${id}`, { headers: { ...H(t), Accept: 'application/json' }, timeout: 60_000 })).json();
const roles = (u: { roles: string[] }) => u.roles.filter((r) => r !== 'ROLE_USER');
/** The fields AC2 protects, as the Super Admin reads them. */
const guarded = (u: Record<string, any>) => ({
  roles: roles(u as { roles: string[] }), active: u.active, number: u.number ?? null, toStaff: u.toStaff,
  assignedToStaff: u.assignedToStaff?.id ?? null, followUpOrderingEnabled: u.followUpOrderingEnabled,
  performanceStatus: u.performanceStatus, isTestAccount: u.isTestAccount,
});

let saTok = '';
const tok: Partial<Record<Key, string>> = {};

test.describe('#4121 a user who is not an Admin changes only their own profile fields', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    saTok = (await token(request, SA.email, SA.password)).token!;
    const mk = async (key: Key, role: string[], extra: object = {}) => {
      const email = `${TAG.toLowerCase()}.${key}@test.therapios.de`;
      const r = await request.post(`${API}/users`, {
        headers: { ...H(saTok), 'Content-Type': 'application/ld+json' },
        data: { email, firstName: 'QA', lastName: `${TAG} ${key}`, roles: role, plainPassword: PW, confirmPassword: PW, active: true, isTestAccount: true, ...extra },
      });
      const b = await r.json();
      expect(r.status(), `create ${key}: ${JSON.stringify(b).slice(0, 300)}`).toBe(201);
      acc[key] = { id: b.id, email, name: `QA ${TAG} ${key}` };
      console.log(`  created ${key} = user ${b.id} roles ${JSON.stringify(b.roles)}`);
    };
    await mk('ther', ['ROLE_THERAPIST'], { number: `${TAG}-01`, assignedToStaff: `/users/${TO_STAFF}`, followUpOrderingEnabled: true });
    await mk('auditor', ['ROLE_AUDITOR']);
    await mk('praxis', []);
    await mk('admin', ['ROLE_ADMIN']);
    for (const k of ['ther', 'auditor', 'praxis'] as Key[]) tok[k] = (await token(request, acc[k].email, PW)).token!;
    const t = await read(request, saTok, acc.ther.id);
    console.log(`  therapist as stored: ${JSON.stringify(guarded(t))}`);
  });

  test.afterAll(async ({ request }) => {
    test.setTimeout(300_000);
    const t = (await token(request, SA.email, SA.password)).token!;
    for (const u of Object.values(acc)) {
      const r = await request.delete(`${API}/users/${u.id}`, { headers: H(t), timeout: 60_000 });
      console.log(`  cleanup: DELETE /users/${u.id} → ${r.status()}`);
    }
  });

  test('AC2 — on their own account a therapist, an auditor and a user with no Flow role cannot store role, status, employee number, Personio ID, TO staff, assigned TO staff, follow-up ordering or performance status', {
    tag: ['@SuperAdmin', '@OwnProfileFields4121', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const attempts: [string, object][] = [
      ['role Super Admin', { roles: ['ROLE_SUPER_ADMIN', 'ROLE_THERAPIST'] }],
      ['role Admin', { roles: ['ROLE_ADMIN'] }],
      ['status inactive', { active: false }],
      ['employee number', { number: 'GEKAPERT-1' }],
      ['Personio ID', { personioId: 999041 }],
      ['TO staff setting', { toStaff: true }],
      ['assigned TO staff → another', { assignedToStaff: `/users/${acc.admin.id}` }],
      ['assigned TO staff → none', { assignedToStaff: null }],
      ['follow-up ordering off', { followUpOrderingEnabled: false }],
      ['follow-up ordering on', { followUpOrderingEnabled: true }],
      ['performance status', { performanceStatus: 'needs_attention' }],
      ['Testkonto', { isTestAccount: false }],
    ];
    for (const k of ['ther', 'auditor', 'praxis'] as Key[]) {
      const before = guarded(await read(request, saTok, acc[k].id));
      console.log(`  ${k}: stored ${JSON.stringify(before)}`);
      for (const [what, data] of attempts) {
        const r = await patch(request, tok[k]!, acc[k].id, data);
        const body = await r.text();
        const outcome = r.status() === 200 ? 'kept silently (200)' : `${r.status()} ${body.slice(0, 120)}`;
        console.log(`    ${what}: ${outcome}`);
        if (r.status() !== 200) expect(body, `${k} ${what}: a refusal carries the message`).toContain(REFUSAL);
        expect([200, 403, 422], `${k} ${what}`).toContain(r.status());
        expect(guarded(await read(request, saTok, acc[k].id)), `${k} ${what}: nothing stored`).toEqual(before);
      }
    }
    // The ticket's own symptom: after the role attempt the therapist still cannot read the Admin-only change log.
    const fresh = (await token(request, acc.ther.email, PW)).token!;
    const logs = await request.get(`${API}/user_change_logs`, { headers: H(fresh) });
    console.log(`  GET /user_change_logs as the therapist (fresh sign-in): ${logs.status()}`);
    expect(logs.status()).toBe(403);
  });

  test('AC1 — they can change first name, last name, e-mail, mobile number and password on their own account', {
    tag: ['@SuperAdmin', '@OwnProfileFields4121', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(240_000);
    for (const k of ['ther', 'auditor', 'praxis'] as Key[]) {
      const before = guarded(await read(request, saTok, acc[k].id));
      const mail = `${TAG.toLowerCase()}.${k}-neu@test.therapios.de`;
      const mob = mobile(['ther', 'auditor', 'praxis'].indexOf(k));
      const r = await patch(request, tok[k]!, acc[k].id, { firstName: 'QAneu', lastName: `${TAG} ${k}neu`, email: mail, mobileNumber: mob, plainPassword: PW2, confirmPassword: PW2 });
      console.log(`  ${k}: own name/e-mail/mobile/password → ${r.status()} ${r.status() === 200 ? "" : (await r.text()).slice(0, 600)}`);
      expect(r.status()).toBe(200);
      const u = await read(request, saTok, acc[k].id);
      expect([u.firstName, u.lastName, u.email, u.mobileNumber]).toEqual(['QAneu', `${TAG} ${k}neu`, mail, mob]);
      expect(guarded(u), 'nothing else moved').toEqual(before);
      expect((await token(request, mail, PW2)).status, 'the new e-mail + password sign in').toBe(200);
      // Set back (as the user, again an allowed change), so the UI tests find the original name.
      const back = await patch(request, (await token(request, mail, PW2)).token!, acc[k].id, { firstName: 'QA', lastName: `${TAG} ${k}`, email: acc[k].email, plainPassword: PW, confirmPassword: PW });
      expect(back.status()).toBe(200);
      tok[k] = (await token(request, acc[k].email, PW)).token!;
    }
  });

  test('AC5 — an Admin still saves another user\'s status, follow-up ordering and role; a Super Admin the employee number; both their own profile', {
    tag: ['@SuperAdmin', '@OwnProfileFields4121', '@Mutating'],
  }, async ({ request }) => {
    const admin = (await token(request, acc.admin.email, PW)).token!;
    const ok = async (t: string, id: number, data: object, what: string) => {
      const r = await patch(request, t, id, data);
      console.log(`    ${what}: ${r.status()}`);
      expect(r.status(), what).toBe(200);
    };
    await ok(admin, acc.ther.id, { active: false }, 'Admin: therapist inactive');
    expect((await read(request, saTok, acc.ther.id)).active).toBe(false);
    await ok(admin, acc.ther.id, { active: true, followUpOrderingEnabled: false }, 'Admin: active again, follow-up ordering off');
    let u = await read(request, saTok, acc.ther.id);
    expect([u.active, u.followUpOrderingEnabled]).toEqual([true, false]);
    await ok(admin, acc.ther.id, { roles: ['ROLE_ADMIN'] }, 'Admin: therapist → Admin');
    expect(roles(await read(request, saTok, acc.ther.id))).toEqual(['ROLE_ADMIN']);
    await ok(admin, acc.ther.id, { roles: ['ROLE_THERAPIST'], followUpOrderingEnabled: true }, 'Admin: back to therapist, ordering on');
    await ok(saTok, acc.ther.id, { number: `${TAG}-02` }, 'Super Admin: employee number');
    expect((await read(request, saTok, acc.ther.id)).number).toBe(`${TAG}-02`);
    await ok(saTok, acc.ther.id, { number: `${TAG}-01` }, 'Super Admin: employee number back');
    const mob = mobile(7);
    await ok(admin, acc.admin.id, { mobileNumber: mob }, 'Admin: own mobile');
    expect((await read(request, saTok, acc.admin.id)).mobileNumber).toBe(mob);
    u = await read(request, saTok, acc.ther.id);
    expect(guarded(u)).toMatchObject({ roles: ['ROLE_THERAPIST'], active: true, followUpOrderingEnabled: true, number: `${TAG}-01` });
  });

  async function profileAs(browser: Browser, k: Key) {
    // A minted session can lose to the project's saved Super Admin token (then the page is the Super
    // Admin's own profile), so the signed-in account is checked and the context retried.
    for (let attempt = 1; ; attempt++) {
      // An EMPTY storageState: otherwise the context inherits the project's saved Super Admin token (IndexedDB),
      // which the app reads first, and the page is the Super Admin's own profile.
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] } });
      const page = await ctx.newPage();
      const writes: { method: string; url: string; status: number; body: any }[] = [];
      page.on('response', (r) => {
        if (/\/users(\/\d+)?$/.test(r.url()) && r.request().method() !== 'GET')
          writes.push({ method: r.request().method(), url: new URL(r.url()).pathname, status: r.status(), body: r.request().postDataJSON() });
      });
      // Seed the user's own refresh token ONCE (reload-safe, #3761), so a second load keeps the app's rotated token.
      const auth = await page.request.post(`${API}/auth`, { data: { username: acc[k].email, password: PW }, timeout: 60_000 });
      expect(auth.status(), 'the test user signs in').toBe(200);
      await seedRefreshToken(page, (await auth.json()).refresh_token, { once: true });
      // The first load can route before the app knows the user (a no-Flow-role user then lands on a blank
      // /therapist); once signed in, a second /profile load holds.
      let form = false;
      for (let load = 1; load <= 3 && !form; load++) {
        await page.goto('/profile', { waitUntil: 'domcontentloaded' });
        form = await page.getByTestId('user-form').waitFor({ timeout: 45_000 }).then(() => true, () => false);
        if (!form) console.log(`  attempt ${attempt}, load ${load}: /profile landed on ${page.url()}`);
      }
      if (!form) {
        await page.screenshot({ path: test.info().outputPath(`landing-${k}-${attempt}.png`) });
        await ctx.close();
        expect(attempt, 'the profile page opened').toBeLessThan(3);
        continue;
      }
      const me = await page.getByRole('button', { name: /^Konto: / }).first().getAttribute('aria-label', { timeout: 30_000 });
      if (me !== `Konto: ${acc[k].name}`) {
        console.log(`  attempt ${attempt}: signed in as "${me}", not ${acc[k].name} — retrying`);
        await ctx.close();
        expect(attempt, 'signed in as the test user').toBeLessThan(4);
        continue;
      }
      await expect(page.getByLabel('Vorname', { exact: true })).toHaveValue('QA', { timeout: 60_000 });
      await page.waitForTimeout(2_000);
      return { ctx, page, writes };
    }
  }
  const footer = (page: Page) => page.getByTestId('vo-action-status');

  test('AC4 — on their own profile a therapist sees Status, "Zugeordnete:r TO-Mitarbeiter:in" and "Folge-VO-Bestellung" read-only like "Rolle"; a user with no Flow role sees Rolle and Status read-only', {
    tag: ['@SuperAdmin', '@OwnProfileFields4121', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    {
      const { ctx, page, writes } = await profileAs(browser, 'ther');
      await expect(page.getByTestId('role-select')).toBeDisabled();
      await expect(page.getByTestId('assigned-to-staff-select')).toBeDisabled();
      await expect(page.getByTestId('assigned-to-staff-select')).toContainText('Samanta Harzman');
      await expect(page.getByRole('radiogroup', { name: 'Status' })).toHaveAttribute('aria-disabled', 'true');
      await expect(page.getByRole('switch', { name: 'Folge-VO-Bestellung' })).toHaveAttribute('aria-disabled', 'true');
      await expect(page.getByRole('switch', { name: 'Folge-VO-Bestellung' })).toHaveAttribute('aria-checked', 'true');
      const nr = page.getByLabel('Mitarbeiter-Nr.', { exact: true });
      console.log(`  therapist: Mitarbeiter-Nr. value "${await nr.inputValue()}", disabled ${await nr.isDisabled()}, editable ${await nr.isEditable()}`);
      // Real clicks change nothing.
      await page.getByRole('radio', { name: 'Inaktiv' }).click({ force: true, timeout: 10_000 });
      await page.getByRole('switch', { name: 'Folge-VO-Bestellung' }).click({ force: true, timeout: 10_000 });
      await page.getByTestId('assigned-to-staff-select').click({ force: true, timeout: 10_000 });
      await page.getByTestId('role-select').click({ force: true, timeout: 10_000 });
      await page.waitForTimeout(1_500);
      await expect(page.getByRole('radio', { name: 'Aktiv', exact: true })).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByRole('switch', { name: 'Folge-VO-Bestellung' })).toHaveAttribute('aria-checked', 'true');
      await expect(footer(page)).toHaveText('Keine Änderungen zum Speichern');
      await expect(page.getByTestId('user-form-submit')).toBeDisabled();
      await page.screenshot({ path: test.info().outputPath('therapist-profile.png'), fullPage: true });
      expect(writes).toEqual([]);
      await ctx.close();
    }
    {
      const { ctx, page, writes } = await profileAs(browser, 'praxis');
      await expect(page.getByTestId('role-select')).toBeDisabled();
      await expect(page.getByTestId('role-select')).toContainText('User');
      await expect(page.getByRole('radiogroup', { name: 'Status' })).toHaveAttribute('aria-disabled', 'true');
      await page.getByRole('radio', { name: 'Inaktiv' }).click({ force: true, timeout: 10_000 });
      await page.waitForTimeout(1_000);
      await expect(page.getByRole('radio', { name: 'Aktiv', exact: true })).toHaveAttribute('aria-checked', 'true');
      await expect(footer(page)).toHaveText('Keine Änderungen zum Speichern');
      await page.screenshot({ path: test.info().outputPath('no-role-profile.png'), fullPage: true });
      expect(writes).toEqual([]);
      await ctx.close();
    }
  });

  test('AC3 — a profile save that sends the whole user with unchanged values succeeds: a therapist and a user with no Flow role change only their mobile number', {
    tag: ['@SuperAdmin', '@OwnProfileFields4121', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(300_000);
    for (const k of ['ther', 'praxis'] as Key[]) {
      const before = guarded(await read(request, saTok, acc[k].id));
      const { ctx, page, writes } = await profileAs(browser, k);
      const mob = mobile(['ther', 'praxis'].indexOf(k) + 4);
      await page.getByLabel('Handynummer', { exact: true }).fill(mob, { timeout: 10_000 });
      await expect(page.getByTestId('user-form-submit')).toBeEnabled({ timeout: 10_000 });
      await page.getByTestId('user-form-submit').click({ timeout: 10_000 });
      await expect.poll(() => writes.length, { timeout: 60_000 }).toBeGreaterThan(0);
      const w = writes[0];
      console.log(`  ${k}: ${w.method} ${w.url} → ${w.status}; sent ${JSON.stringify(w.body)}`);
      expect(w.status).toBe(200);
      expect(w.url).toBe(`/users/${acc[k].id}`);
      await expect(page.getByText('Nutzer erfolgreich aktualisiert').first()).toBeVisible({ timeout: 30_000 });
      const u = await read(request, saTok, acc[k].id);
      expect(u.mobileNumber).toBe(mob);
      expect(guarded(u), `${k}: nothing else moved`).toEqual(before);
      if (k === 'praxis') {
        expect(w.body.roles, 'the profile sends the base role "User"').toEqual(['ROLE_USER']);
        expect(roles(u), 'and no Flow role is stored').toEqual([]);
      }
      await ctx.close();
    }
  });
});
