import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — #4122 (only a Super Admin gives the Super Admin role or changes a Super Admin's
 * account) and #4121 (a user who is not an Admin changes only their own profile fields). Both verified on
 * staging first (`sa_super_admin_guard_4122.spec.ts`, `sa_own_profile_fields_4121.spec.ts`).
 *
 * STRICTLY READ-ONLY. API calls are GETs plus login (`/auth`) and the app's own `/token/refresh`. Every
 * browser context answers ANY other request to the API itself (418, never reaching production) and the test
 * fails if one was attempted. Forms and menus are opened and read, never saved; no row action is clicked.
 *
 * NOT checkable without writing, and therefore left to staging: #4122 AC1/AC2/AC3 (the refused and allowed
 * requests — even a refused one is a write request) and AC6 (the bulk run); #4121 AC1/AC2/AC3/AC5 (saves).
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks', id: 167, name: 'SA Jhen' };
const ADMIN = { username: 'admin.jhen@gmail.com', password: '12345678', id: 179 };
const THER = { username: 'jhenqa@therapios.de', password: '12345678', id: 198, name: 'Jhenqa Test' };
const MSG = 'Nur Super-Admins dürfen die Rolle Super Admin vergeben oder ein Super-Admin-Konto ändern.';
const ALLOWED = /\/(auth|token\/refresh)$/;

async function login(u: { username: string; password: string }) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u.username, password: u.password }) }).catch(() => null);
    if (r?.status === 429 || !r) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status, `${u.username} signs in`).toBe(200);
    const b = await r.json();
    return { token: b.token as string, refresh: b.refresh_token as string };
  }
  throw new Error(`no login for ${u.username}`);
}
async function get(token: string, path: string) {
  const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
}

type Leaf = { x: number; y: number; t: string };
const leaves = (page: Page): Promise<Leaf[]> => page.evaluate(() => [...document.querySelectorAll('body *')]
  .filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent !== null)
  .map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), t: (e.textContent || '').trim() }; })
  .filter((l) => l.t && !/^[\u{F0000}-\u{FFFFF}-]+$/u.test(l.t)));
async function optionsOpenedBy(page: Page, open: () => Promise<unknown>): Promise<Leaf[]> {
  const key = (l: Leaf) => `${l.x},${l.y},${l.t}`;
  const before = new Set((await leaves(page)).map(key));
  await open();
  await expect.poll(async () => (await leaves(page)).filter((l) => !before.has(key(l))).length, { timeout: 20_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(700);
  return (await leaves(page)).filter((l) => !before.has(key(l)));
}
const roleNames = (o: Leaf[]) => o.map((l) => l.t).filter((t) => ['Super Admin', 'Admin', 'Therapeut', 'Auditor'].includes(t));

/** A fresh browser signed in as `u`; every API write is answered in the browser and recorded. */
async function signedIn(browser: Browser, u: { username: string; password: string }, path: string) {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || ALLOWED.test(new URL(r.url()).pathname)) return route.continue();
    blocked.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await login(u)).refresh, { once: true });
  // The first load routes to the role's home page before the app knows the user; once signed in, open `path`.
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  return { ctx, page, blocked };
}

test.describe('RC 3.16 on production — #4122 / #4121 account guards (read-only)', () => {
  test.describe.configure({ mode: 'serial' });

  test('deployment — production serves 3.16.0 and the bundle carries #4122\'s refusal and skip texts', {
    tag: ['@SuperAdmin', '@ProdAccountGuards', '@ReadOnly'],
  }, async () => {
    const status = await (await fetch(`${API}/status`)).json();
    console.log(`  /status ${JSON.stringify(status)}`);
    expect(status.version).toBe('3.16.0');
    const html = await (await fetch(`${APP}/`)).text();
    const entry = html.match(/\/_expo\/static\/js\/web\/entry-[a-f0-9]+\.js/)![0];
    const js = await (await fetch(`${APP}${entry}`)).text();
    const esc = (s: string) => s.replace(/[^\x00-\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16)}`);
    for (const s of [MSG, '1 Super-Admin-Konto wurde ausgelassen: Nur Super-Admins dürfen es ändern.', 'Super-Admin-Konten wurden ausgelassen: Nur Super-Admins dürfen sie ändern.'])
      expect(js.includes(esc(s)) || js.includes(s), `bundle ${entry} carries "${s}"`).toBe(true);
    // The edit form refuses a Super Admin target for a non-Super-Admin caller before it renders.
    expect(js).toContain("h('team.form.super_admin_locked'),'error')");
  });

  test('#4121 data — the QA accounts hold the roles they should, and no Super Admin also carries the therapist role', {
    tag: ['@SuperAdmin', '@ProdAccountGuards', '@ReadOnly'],
  }, async () => {
    const sa = await login(SA);
    for (const [u, role] of [[SA, 'ROLE_SUPER_ADMIN'], [ADMIN, 'ROLE_ADMIN'], [THER, 'ROLE_THERAPIST']] as const) {
      const me = (await get((await login(u)).token, '/me')).body;
      expect(me.roles.filter((r: string) => r !== 'ROLE_USER'), u.username).toEqual([role]);
    }
    // The therapist still cannot read the admin-only change log (the ticket's own escalation check).
    expect((await get((await login(THER)).token, '/user_change_logs?itemsPerPage=1')).status).toBe(403);
    const users: any[] = [];
    for (let p = 1; p < 20; p++) {
      const r = await get(sa.token, `/users?itemsPerPage=100&page=${p}`);
      users.push(...r.body);
      if (r.body.length < 100) break;
    }
    const supers = users.filter((u) => u.roles?.includes('ROLE_SUPER_ADMIN'));
    const mixed = supers.filter((u) => u.roles.includes('ROLE_THERAPIST'));
    console.log(`  ${users.length} users, ${supers.length} Super Admins (${supers.filter((u) => u.active).length} active), ${mixed.length} with a therapist role too`);
    expect(supers.length).toBeGreaterThan(0);
    expect(mixed.map((u) => u.id), 'no Super Admin carries the therapist role').toEqual([]);
  });

  test('#4122 AC4 + AC5 (Admin, Team screen) — "Super Admin" only in the role filter; Super Admin rows have no actions; their edit link is refused', {
    tag: ['@SuperAdmin', '@ProdAccountGuards', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { ctx, page, blocked } = await signedIn(browser, ADMIN, '/team');
    const box = page.getByRole('textbox', { name: 'Benutzer suchen' });
    await box.waitFor({ timeout: 120_000 });
    await page.waitForTimeout(2_500);

    const filter = roleNames(await optionsOpenedBy(page, () => page.getByText('Rolle: Alle').click({ timeout: 10_000 })));
    console.log(`  role filter: ${filter.join(', ')}`);
    expect(filter).toEqual(['Super Admin', 'Admin', 'Therapeut', 'Auditor']);
    await page.keyboard.press('Escape'); await page.waitForTimeout(800);

    // AC5: the Super Admin row is listed with no "⋮" menu.
    await box.pressSequentially('Jhen', { delay: 120, timeout: 30_000 });
    await expect(page.getByText(SA.name, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(1_500);
    await expect(page.getByRole('button', { name: `Aktionen für ${SA.name}`, exact: true }), 'Super Admin row has no actions').toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('sa-row.png') });

    // Add form (opened, never saved).
    await page.getByText('Nutzer hinzufügen').first().click({ timeout: 10_000 });
    const add = roleNames(await optionsOpenedBy(page, () => page.getByTestId('role-select').filter({ visible: true }).click({ timeout: 15_000 })));
    console.log(`  add form role select: ${add.join(', ')}`);
    expect(add).toEqual(['Admin', 'Therapeut', 'Auditor']);
    await page.keyboard.press('Escape'); await page.waitForTimeout(500);
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
    await ctx.close();

    // The QA therapist's row: it has actions; its edit form and the bulk menu offer no "Super Admin".
    const t = await signedIn(browser, ADMIN, '/team');
    const box2 = t.page.getByRole('textbox', { name: 'Benutzer suchen' });
    await box2.waitFor({ timeout: 120_000 });
    await t.page.waitForTimeout(2_500);
    await box2.pressSequentially('Jhenqa', { delay: 120, timeout: 30_000 });
    const actions = t.page.getByRole('button', { name: `Aktionen für ${THER.name}`, exact: true }).filter({ visible: true });
    await expect(actions).toHaveCount(1, { timeout: 60_000 });
    await t.page.waitForTimeout(1_500);

    const rowY = (await leaves(t.page)).find((l) => l.t === THER.name)!.y;
    const boxes = t.page.getByRole('checkbox', { name: 'Zeile auswählen' });
    for (let i = 0; i < await boxes.count(); i++) {
      const b = await boxes.nth(i).boundingBox();
      if (b && Math.abs(b.y + b.height / 2 - rowY - 8) < 20) { await boxes.nth(i).click({ timeout: 10_000 }); break; }
    }
    await expect(t.page.getByText('1 ausgewählt', { exact: true })).toBeVisible({ timeout: 15_000 });
    const bulk = roleNames(await optionsOpenedBy(t.page, () => t.page.getByText('Rolle ändern', { exact: true }).click({ timeout: 10_000 })));
    console.log(`  bulk "Rolle ändern": ${bulk.join(', ')}`);
    expect(bulk).toEqual(['Admin', 'Therapeut', 'Auditor']);
    await t.page.keyboard.press('Escape'); await t.page.waitForTimeout(500);
    await t.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 10_000 });

    await actions.click({ timeout: 30_000 });
    await t.page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
    const sel = t.page.getByTestId('role-select').filter({ visible: true });
    await expect(sel, 'the edit form shows the therapist role').toContainText('Therapeut', { timeout: 60_000 });
    await expect(sel, '#4121 AC5: an Admin can still change another user\'s role').toBeEnabled();
    await t.page.waitForTimeout(2_000);
    const opened = await optionsOpenedBy(t.page, () => sel.click({ timeout: 15_000 }));
    const fb = (await sel.boundingBox())!;
    const edit = roleNames(opened.filter((l) => !(l.y >= fb.y - 2 && l.y <= fb.y + fb.height && l.x >= fb.x - 2 && l.x <= fb.x + fb.width)));
    console.log(`  edit form (therapist) role select: ${edit.join(', ')}`);
    expect(edit).toEqual(['Admin', 'Therapeut', 'Auditor']);
    await t.page.keyboard.press('Escape'); await t.page.waitForTimeout(500);
    await t.ctx.close();

    // AC5: the edit link of the Super Admin opens no form and shows the refusal.
    const d = await signedIn(browser, ADMIN, `/team?editUser=${SA.id}`);
    await expect(d.page.getByText(MSG).filter({ visible: true }).first(), 'the deep link shows the refusal').toBeVisible({ timeout: 120_000 });
    await expect(d.page.getByTestId('user-form').filter({ visible: true }), 'and no edit form').toHaveCount(0);
    await d.page.screenshot({ path: test.info().outputPath('deep-link.png') });
    await d.ctx.close();
    expect([...blocked, ...t.blocked, ...d.blocked], 'no write was attempted').toEqual([]);
  });

  test('control (Super Admin) — the same Team screen offers "Super Admin" in the add form and the Super Admin row has actions', {
    tag: ['@SuperAdmin', '@ProdAccountGuards', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page, blocked } = await signedIn(browser, SA, '/team');
    const box = page.getByRole('textbox', { name: 'Benutzer suchen' });
    await box.waitFor({ timeout: 120_000 });
    await page.waitForTimeout(2_500);
    await box.pressSequentially('Jhen', { delay: 120, timeout: 30_000 });
    await expect(page.getByRole('button', { name: `Aktionen für ${THER.name}`, exact: true }).filter({ visible: true })).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByRole('button', { name: `Aktionen für ${SA.name}`, exact: true }).filter({ visible: true })).toHaveCount(1);
    const add = async () => {
      await page.getByText('Nutzer hinzufügen').first().click({ timeout: 10_000 });
      return roleNames(await optionsOpenedBy(page, () => page.getByTestId('role-select').filter({ visible: true }).click({ timeout: 15_000 })));
    };
    const opts = await add();
    console.log(`  add form role select as Super Admin: ${opts.join(', ')}`);
    expect(opts).toContain('Super Admin');
    await page.keyboard.press('Escape'); await page.waitForTimeout(500);
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
    expect(blocked).toEqual([]);
    await ctx.close();
  });

  test('#4121 AC4 (therapist, own profile) — Rolle, Status, "Zugeordnete:r TO-Mitarbeiter:in" and "Folge-VO-Bestellung" are read-only', {
    tag: ['@SuperAdmin', '@ProdAccountGuards', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page, blocked } = await signedIn(browser, THER, '/profile');
    let form = await page.getByTestId('user-form').waitFor({ timeout: 60_000 }).then(() => true, () => false);
    for (let i = 0; i < 2 && !form; i++) {
      await page.goto('/profile', { waitUntil: 'domcontentloaded' });
      form = await page.getByTestId('user-form').waitFor({ timeout: 60_000 }).then(() => true, () => false);
    }
    expect(form, 'the profile page opened').toBe(true);
    await expect(page.getByLabel('Vorname', { exact: true }).filter({ visible: true }).first()).toHaveValue('Jhenqa', { timeout: 30_000 });
    await expect(page.getByTestId('role-select')).toBeDisabled();
    await expect(page.getByTestId('assigned-to-staff-select')).toBeDisabled();
    await expect(page.getByRole('radiogroup', { name: 'Status' })).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('switch', { name: 'Folge-VO-Bestellung' })).toHaveAttribute('aria-disabled', 'true');
    const nr = page.getByLabel('Mitarbeiter-Nr.', { exact: true });
    console.log(`  Mitarbeiter-Nr. "${await nr.inputValue()}", editable ${await nr.isEditable()}`);
    expect(await nr.isEditable()).toBe(false);
    // The four allowed fields stay editable.
    for (const f of ['Vorname', 'Nachname', 'Handynummer']) expect(await page.getByLabel(f, { exact: true }).filter({ visible: true }).first().isEditable(), f).toBe(true);
    // Forced clicks on the locked controls change nothing (no save is pressed).
    await page.getByRole('radio', { name: 'Inaktiv', exact: true }).click({ force: true, timeout: 10_000 });
    await page.getByRole('switch', { name: 'Folge-VO-Bestellung' }).click({ force: true, timeout: 10_000 });
    await page.waitForTimeout(1_500);
    await expect(page.getByRole('radio', { name: 'Aktiv', exact: true })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('switch', { name: 'Folge-VO-Bestellung' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('vo-action-status')).toHaveText('Keine Änderungen zum Speichern');
    await expect(page.getByTestId('user-form-submit')).toBeDisabled();
    await page.screenshot({ path: test.info().outputPath('therapist-profile.png'), fullPage: true });
    expect(blocked).toEqual([]);
    await ctx.close();
  });
});
