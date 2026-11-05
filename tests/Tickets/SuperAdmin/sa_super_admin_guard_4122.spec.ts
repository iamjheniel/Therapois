import { test, expect, type APIRequestContext, type Browser, type Page, type Response } from '../../fixtures/session';
import { mintUiSession, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4122 — only a Super Admin gives the Super Admin role or changes a Super Admin's account.
 *
 * WRITES TO STAGING, only on accounts this file CREATES (as the Super Admin, `isTestAccount`) and deletes
 * in `afterAll`: a throw-away Admin (the caller), an active and an inactive Super Admin (the targets) and
 * a therapist. Every Admin request in AC1 must be REFUSED, so it writes nothing — asserted by reading all
 * four accounts back (as the Super Admin) and requiring them byte-identical, `updatedAt` included.
 */

const API = 'https://api.staging.therapios.de';
const SA = STAGING_CREDENTIALS.superadmin;
const MSG = 'Nur Super-Admins dürfen die Rolle Super Admin vergeben oder ein Super-Admin-Konto ändern.';
const PW = 'Qa4122!Wegwerf-Konto-2026';
const PW2 = 'Qa4122!Neues-Passwort-2026';
const TAG = `Q4122x${Date.now().toString(36)}`;

type U = { id: number; email: string; name: string };
const acc: Record<'admin' | 'sa' | 'sa2' | 'ther', U> = {} as never;
const extra: number[] = [];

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
const rolesOf = (u: { roles: string[] }) => u.roles.filter((r) => r !== 'ROLE_USER');
const read = async (request: APIRequestContext, t: string, id: number) =>
  (await request.get(`${API}/users/${id}`, { headers: { ...H(t), Accept: 'application/json' }, timeout: 60_000 })).json();

async function refused(r: { status(): number; text(): Promise<string> }, what: string) {
  const body = await r.text();
  console.log(`    ${what}: ${r.status()} ${body.slice(0, 160)}`);
  expect(r.status(), what).toBe(403);
  expect(body, `${what} carries the refusal text`).toContain(MSG);
}


// ---- Team screen helpers ------------------------------------------------------------------------
type Leaf = { x: number; y: number; t: string };
const leaves = (page: Page): Promise<Leaf[]> => page.evaluate(() => [...document.querySelectorAll('body *')]
  .filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent !== null)
  .map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), t: (e.textContent || '').trim() }; })
  .filter((l) => l.t && !/^[\u{F0000}-\u{FFFFF}]+$/u.test(l.t)));
/** The texts that appear when `open` runs (a dropdown's options): leaves new by position + text. */
async function optionsOpenedBy(page: Page, open: () => Promise<unknown>): Promise<Leaf[]> {
  const key = (l: Leaf) => `${l.x},${l.y},${l.t}`;
  const before = new Set((await leaves(page)).map(key));
  await open();
  let opts: Leaf[] = [];
  await expect.poll(async () => { opts = (await leaves(page)).filter((l) => !before.has(key(l))); return opts.length; }, { timeout: 20_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  return (await leaves(page)).filter((l) => !before.has(key(l)));
}
async function teamAs(browser: Browser, creds: { email: string; password: string }) {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, baseURL: 'https://staging.therapios.de' });
  const page = await ctx.newPage();
  const writes: string[] = [];
  page.on('response', (r) => { if (/\/users(\/\d+)?$/.test(r.url()) && r.request().method() !== 'GET') writes.push(`${r.request().method()} ${new URL(r.url()).pathname} ${r.status()}`); });
  await mintUiSession(page, creds);
  await page.goto('/team', { waitUntil: 'domcontentloaded' });
  const box = page.getByRole('textbox', { name: 'Benutzer suchen' });
  await box.waitFor({ timeout: 120_000 });
  await page.waitForTimeout(2_500);
  await box.pressSequentially(TAG, { delay: 120, timeout: 30_000 });
  await expect(page.getByText(/^4 Nutzer · /).first()).toBeVisible({ timeout: 60_000 });
  return { ctx, page, writes };
}
/** Tick the rows of these accounts (the row checkboxes carry no name yet — #4129 — so by row y). */
async function tick(page: Page, keys: (keyof typeof acc)[]) {
  for (const k of keys) {
    const y = (await leaves(page)).find((l) => l.t === acc[k].name)!.y;
    const boxes = page.getByRole('checkbox', { name: 'Zeile auswählen' });
    const n = await boxes.count();
    for (let i = 0; i < n; i++) {
      const b = await boxes.nth(i).boundingBox();
      if (b && Math.abs(b.y + b.height / 2 - y - 8) < 20) { await boxes.nth(i).click({ timeout: 10_000 }); break; }
    }
  }
  await expect(page.getByText(`${keys.length} ausgewählt`, { exact: true })).toBeVisible({ timeout: 15_000 });
}
const roleNames = (o: Leaf[]) => o.map((l) => l.t).filter((t) => ['Super Admin', 'Admin', 'Therapeut', 'Auditor'].includes(t));

let saTok = '';
let adminTok = '';

test.describe('#4122 only a Super Admin gives the Super Admin role or changes a Super Admin', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    saTok = (await token(request, SA.email, SA.password)).token!;
    const mk = async (key: keyof typeof acc, role: string, active = true) => {
      const name = `QA ${TAG} ${key}`;
      const email = `${TAG.toLowerCase()}.${key}@test.therapios.de`;
      const r = await request.post(`${API}/users`, {
        headers: { ...H(saTok), 'Content-Type': 'application/ld+json' },
        data: { email, firstName: 'QA', lastName: `${TAG} ${key}`, roles: [role], plainPassword: PW, confirmPassword: PW, active, isTestAccount: true },
      });
      const b = await r.json();
      expect(r.status(), `create ${key}: ${JSON.stringify(b).slice(0, 300)}`).toBe(201);
      acc[key] = { id: b.id, email, name };
      console.log(`  created ${key} = user ${b.id} (${role}, active ${active})`);
    };
    await mk('admin', 'ROLE_ADMIN');
    await mk('sa', 'ROLE_SUPER_ADMIN');
    await mk('sa2', 'ROLE_SUPER_ADMIN', false);
    await mk('ther', 'ROLE_THERAPIST');
    adminTok = (await token(request, acc.admin.email, PW)).token!;
  });

  test.afterAll(async ({ request }) => {
    const t = (await token(request, SA.email, SA.password)).token!;
    for (const id of [...Object.values(acc).map((u) => u.id), ...extra]) {
      const r = await request.delete(`${API}/users/${id}`, { headers: H(t), timeout: 60_000 });
      console.log(`  cleanup: DELETE /users/${id} → ${r.status()}`);
    }
  });

  test('AC1 + AC2 — every Admin request on the Super Admin role or a Super Admin account is refused with the German text, and nothing is stored', {
    tag: ['@SuperAdmin', '@SuperAdminGuard4122', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const ids = Object.values(acc).map((u) => u.id);
    const before = await Promise.all(ids.map((id) => read(request, saTok, id)));

    // Create an account with the Super Admin role.
    const email = `${TAG.toLowerCase()}.created@test.therapios.de`;
    await refused(await request.post(`${API}/users`, {
      headers: { ...H(adminTok), 'Content-Type': 'application/ld+json' },
      data: { email, firstName: 'QA', lastName: `${TAG} created`, roles: ['ROLE_SUPER_ADMIN'], plainPassword: PW, confirmPassword: PW, active: true },
    }), 'create with ROLE_SUPER_ADMIN');
    const found = await (await request.get(`${API}/users?email=${encodeURIComponent(email)}`, { headers: H(saTok) })).json();
    expect(found.totalItems, 'no account was created').toBe(0);

    // Give the role: to another account, to their own, alone and beside the current role.
    await refused(await patch(request, adminTok, acc.ther.id, { roles: ['ROLE_SUPER_ADMIN'] }), 'give SA to the therapist');
    await refused(await patch(request, adminTok, acc.ther.id, { roles: ['ROLE_THERAPIST', 'ROLE_SUPER_ADMIN'] }), 'give SA to the therapist (beside Therapeut)');
    await refused(await patch(request, adminTok, acc.admin.id, { roles: ['ROLE_SUPER_ADMIN'] }), 'give SA to own account');
    await refused(await patch(request, adminTok, acc.admin.id, { roles: ['ROLE_ADMIN', 'ROLE_SUPER_ADMIN'] }), 'give SA to own account (beside Admin)');
    // Remove it, change any field, deactivate / activate.
    await refused(await patch(request, adminTok, acc.sa.id, { roles: ['ROLE_ADMIN'] }), 'remove SA from a Super Admin');
    await refused(await patch(request, adminTok, acc.sa.id, { plainPassword: PW2, confirmPassword: PW2 }), "change a Super Admin's password");
    await refused(await patch(request, adminTok, acc.sa.id, { email: `${TAG.toLowerCase()}.taken@test.therapios.de` }), "change a Super Admin's e-mail");
    await refused(await patch(request, adminTok, acc.sa.id, { firstName: 'Gekapert' }), "change a Super Admin's first name");
    await refused(await patch(request, adminTok, acc.sa.id, { lastName: 'Gekapert' }), "change a Super Admin's last name");
    await refused(await patch(request, adminTok, acc.sa.id, { mobileNumber: '+491700004122' }), "change a Super Admin's mobile number");
    await refused(await patch(request, adminTok, acc.sa.id, { active: false }), 'deactivate a Super Admin');
    await refused(await patch(request, adminTok, acc.sa2.id, { active: true }), 'activate an inactive Super Admin');
    // "Please also check": delete.
    await refused(await request.delete(`${API}/users/${acc.sa.id}`, { headers: H(adminTok), timeout: 60_000 }), 'delete a Super Admin');
    // The suite's own regular Admin gets the same answer (not only a fresh account).
    const jhen = (await token(request, STAGING_CREDENTIALS.admin.email, STAGING_CREDENTIALS.admin.password)).token!;
    await refused(await patch(request, jhen, acc.sa.id, { active: false }), 'deactivate a Super Admin (admin.jhen)');

    const after = await Promise.all(ids.map((id) => read(request, saTok, id)));
    for (let i = 0; i < ids.length; i++) expect(after[i], `user ${ids[i]} unchanged`).toEqual(before[i]);
    expect((await token(request, acc.sa.email, PW)).status, "the Super Admin's old password still signs in").toBe(200);
    expect((await token(request, acc.sa.email, PW2)).status, 'the new one does not').toBe(401);
  });

  test('AC1 allowed rows — an Admin still makes a therapist an Admin (and back) and saves their own profile', {
    tag: ['@SuperAdmin', '@SuperAdminGuard4122', '@Mutating'],
  }, async ({ request }) => {
    let r = await patch(request, adminTok, acc.ther.id, { roles: ['ROLE_ADMIN'] });
    console.log(`    therapist → Admin: ${r.status()}`);
    expect(r.status()).toBe(200);
    expect(rolesOf(await read(request, saTok, acc.ther.id))).toEqual(['ROLE_ADMIN']);
    r = await patch(request, adminTok, acc.ther.id, { roles: ['ROLE_THERAPIST'] });
    expect(r.status()).toBe(200);
    expect(rolesOf(await read(request, saTok, acc.ther.id))).toEqual(['ROLE_THERAPIST']);
    r = await patch(request, adminTok, acc.admin.id, { mobileNumber: '+491700004122' });
    console.log(`    own profile (mobile): ${r.status()}`);
    expect(r.status()).toBe(200);
    expect((await read(request, saTok, acc.admin.id)).mobileNumber).toBe('+491700004122');
  });

  test('AC3 — a Super Admin keeps every one of these actions', {
    tag: ['@SuperAdmin', '@SuperAdminGuard4122', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(240_000);
    const email = `${TAG.toLowerCase()}.sacreated@test.therapios.de`;
    const c = await request.post(`${API}/users`, {
      headers: { ...H(saTok), 'Content-Type': 'application/ld+json' },
      data: { email, firstName: 'QA', lastName: `${TAG} sacreated`, roles: ['ROLE_SUPER_ADMIN'], plainPassword: PW, confirmPassword: PW, active: true, isTestAccount: true },
    });
    const cb = await c.json();
    console.log(`    create SA: ${c.status()} id ${cb.id}`);
    expect(c.status()).toBe(201);
    extra.push(cb.id);
    const ok = async (id: number, data: object, what: string) => {
      const r = await patch(request, saTok, id, data);
      console.log(`    ${what}: ${r.status()}`);
      expect(r.status(), what).toBe(200);
    };
    await ok(acc.ther.id, { roles: ['ROLE_SUPER_ADMIN'] }, 'give SA to the therapist');
    expect(rolesOf(await read(request, saTok, acc.ther.id))).toEqual(['ROLE_SUPER_ADMIN']);
    await ok(acc.ther.id, { roles: ['ROLE_THERAPIST'] }, 'remove it again');
    await ok(acc.sa.id, { plainPassword: PW2, confirmPassword: PW2 }, "change a Super Admin's password");
    expect((await token(request, acc.sa.email, PW2)).status, 'the new password signs in').toBe(200);
    await ok(acc.sa.id, { firstName: 'QA2', lastName: `${TAG} sa2nd` }, "change a Super Admin's name");
    const newMail = `${TAG.toLowerCase()}.sa-renamed@test.therapios.de`;
    await ok(acc.sa.id, { email: newMail }, "change a Super Admin's e-mail");
    const s = await read(request, saTok, acc.sa.id);
    expect([s.firstName, s.email]).toEqual(['QA2', newMail]);
    await ok(acc.sa.id, { firstName: 'QA', lastName: `${TAG} sa`, email: acc.sa.email, plainPassword: PW, confirmPassword: PW }, 'set it back');
    await ok(acc.sa.id, { active: false }, 'deactivate a Super Admin');
    expect((await read(request, saTok, acc.sa.id)).active).toBe(false);
    await ok(acc.sa.id, { active: true }, 'activate it again');
    await ok(acc.sa2.id, { roles: ['ROLE_ADMIN'], active: true }, 'remove SA from the inactive one and activate it');
    expect(rolesOf(await read(request, saTok, acc.sa2.id))).toEqual(['ROLE_ADMIN']);
    await ok(acc.sa2.id, { roles: ['ROLE_SUPER_ADMIN'], active: false }, 'set it back');
    // A Super Admin may delete a Super Admin (the created one), which also keeps the Team search at four rows.
    const del = await request.delete(`${API}/users/${cb.id}`, { headers: H(saTok), timeout: 60_000 });
    console.log(`    delete the created Super Admin: ${del.status()}`);
    expect(del.status()).toBe(204);
    extra.splice(extra.indexOf(cb.id), 1);
  });

  test('AC4 + AC5 (Admin) — no "Super Admin" in the add/edit role selects or the bulk menu, the role filter keeps it; the Super Admin row has no actions and its edit link is refused', {
    tag: ['@SuperAdmin', '@SuperAdminGuard4122', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page, writes } = await teamAs(browser, { email: acc.admin.email, password: PW });
    // AC5: every row shows, only the Super Admin rows lack the "⋮" menu.
    for (const k of ['admin', 'sa', 'sa2', 'ther'] as const) await expect(page.getByText(acc[k].name, { exact: true })).toBeVisible();
    for (const k of ['admin', 'ther'] as const) await expect(page.getByRole('button', { name: `Aktionen für ${acc[k].name}`, exact: true })).toHaveCount(1);
    for (const k of ['sa', 'sa2'] as const) await expect(page.getByRole('button', { name: `Aktionen für ${acc[k].name}`, exact: true }), `${k} row has no actions`).toHaveCount(0);

    const filter = roleNames(await optionsOpenedBy(page, () => page.getByText('Rolle: Alle').click({ timeout: 10_000 })));
    console.log(`  role filter: ${filter.join(', ')}`);
    expect(filter).toEqual(['Super Admin', 'Admin', 'Therapeut', 'Auditor']);
    await page.keyboard.press('Escape'); await page.waitForTimeout(800);

    await tick(page, ['ther']);
    const bulk = roleNames(await optionsOpenedBy(page, () => page.getByText('Rolle ändern', { exact: true }).click({ timeout: 10_000 })));
    console.log(`  bulk "Rolle ändern": ${bulk.join(', ')}`);
    expect(bulk).toEqual(['Admin', 'Therapeut', 'Auditor']);
    await page.keyboard.press('Escape'); await page.waitForTimeout(500);
    await page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 10_000 });

    await page.getByText('Nutzer hinzufügen').first().click({ timeout: 10_000 });
    const add = roleNames(await optionsOpenedBy(page, () => page.getByTestId('role-select').click({ timeout: 15_000 })));
    console.log(`  add form role select: ${add.join(', ')}`);
    expect(add).toEqual(['Admin', 'Therapeut', 'Auditor']);
    await page.keyboard.press('Escape'); await page.waitForTimeout(500);
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });

    await page.getByRole('button', { name: `Aktionen für ${acc.ther.name}`, exact: true }).filter({ visible: true }).click({ timeout: 30_000 });
    await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
    await expect(page.getByTestId('role-select').filter({ visible: true }), 'the edit form shows the therapist role').toContainText('Therapeut', { timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const sel = page.getByTestId('role-select').filter({ visible: true });
    const opened = await optionsOpenedBy(page, () => sel.click({ timeout: 15_000 }));
    // The click scrolls the form, so the field's own value moves and reads as new: drop leaves inside the field.
    const fb = (await sel.boundingBox())!;
    const edit = roleNames(opened.filter((l) => !(l.y >= fb.y - 2 && l.y <= fb.y + fb.height && l.x >= fb.x - 2 && l.x <= fb.x + fb.width)));
    console.log(`  edit form (therapist) role select: ${edit.join(', ')}`);
    expect(edit).toEqual(['Admin', 'Therapeut', 'Auditor']);
    await page.keyboard.press('Escape'); await page.waitForTimeout(500);
    await page.screenshot({ path: test.info().outputPath('edit-form.png') });
    await ctx.close();

    // AC5: the edit link of a Super Admin opens no form and shows the refusal.
    const d = await teamAs(browser, { email: acc.admin.email, password: PW }).catch(() => null);
    const p2 = d!.page;
    await p2.goto(`/team?editUser=${acc.sa.id}`, { waitUntil: 'domcontentloaded' });
    await expect(p2.getByText(MSG).filter({ visible: true }).first(), 'the deep link shows the refusal').toBeVisible({ timeout: 60_000 });
    await expect(p2.getByTestId('user-form').filter({ visible: true }), 'and no edit form').toHaveCount(0);
    await p2.screenshot({ path: test.info().outputPath('deep-link.png') });
    expect([...writes, ...d!.writes], 'nothing was sent').toEqual([]);
    await d!.ctx.close();
  });

  test('AC6 (Admin) — bulk Deaktivieren / Aktivieren / Rolle ändern leave Super Admin rows out and say how many', {
    tag: ['@SuperAdmin', '@SuperAdminGuard4122', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const saBefore = [await read(request, saTok, acc.sa.id), await read(request, saTok, acc.sa2.id)];
    const { ctx, page, writes } = await teamAs(browser, { email: acc.admin.email, password: PW });
    const notice = async (re: RegExp) => {
      await expect.poll(async () => (await leaves(page)).map((l) => l.t).find((t) => re.test(t)) ?? '', { timeout: 30_000 }).toMatch(re);
      return (await leaves(page)).map((l) => l.t).filter((t) => /ausgelassen|aktualisiert/.test(t));
    };

    await tick(page, ['sa', 'ther']);
    await page.getByText('Deaktivieren', { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
    const n1 = await notice(/^1 Super-Admin-Konto wurde ausgelassen: Nur Super-Admins dürfen es ändern\.$/);
    console.log(`  Deaktivieren (SA + therapist): ${n1.join(' | ')}`);
    await expect.poll(() => writes.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(3_000); // anything else the run sends
    console.log(`    requests: ${JSON.stringify(writes)}`);
    expect(writes, 'only the therapist got a request').toEqual([`PATCH /users/${acc.ther.id} 200`]);
    expect((await read(request, saTok, acc.ther.id)).active).toBe(false);
    await page.screenshot({ path: test.info().outputPath('bulk-deactivate.png') });
    writes.length = 0;
    await page.waitForTimeout(3_000);
    if (await page.getByText('Auswahl aufheben', { exact: true }).isVisible()) await page.getByText('Auswahl aufheben', { exact: true }).click();

    await tick(page, ['sa', 'sa2', 'ther']);
    await page.getByText('Aktivieren', { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
    const n2 = await notice(/^2 Super-Admin-Konten wurden ausgelassen: Nur Super-Admins dürfen sie ändern\.$/);
    console.log(`  Aktivieren (2 SA + therapist): ${n2.join(' | ')}`);
    await expect.poll(() => writes.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(3_000); // anything else the run sends
    console.log(`    requests: ${JSON.stringify(writes)}`);
    expect(writes, 'only the therapist got a request').toEqual([`PATCH /users/${acc.ther.id} 200`]);
    expect((await read(request, saTok, acc.ther.id)).active).toBe(true);
    writes.length = 0;
    await page.waitForTimeout(3_000);
    if (await page.getByText('Auswahl aufheben', { exact: true }).isVisible()) await page.getByText('Auswahl aufheben', { exact: true }).click();

    await tick(page, ['sa', 'sa2', 'ther']);
    const opts = await optionsOpenedBy(page, () => page.getByText('Rolle ändern', { exact: true }).click({ timeout: 10_000 }));
    const adm = opts.find((l) => l.t === 'Admin')!;
    await page.mouse.click(adm.x + 10, adm.y + 8);
    await page.waitForTimeout(500);
    await page.getByText('Anwenden', { exact: true }).click({ timeout: 10_000 });
    const n3 = await notice(/^2 Super-Admin-Konten wurden ausgelassen: Nur Super-Admins dürfen sie ändern\.$/);
    console.log(`  Rolle ändern → Admin (2 SA + therapist): ${n3.join(' | ')}`);
    await expect.poll(() => writes.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(3_000); // anything else the run sends
    console.log(`    requests: ${JSON.stringify(writes)}`);
    expect(writes, 'only the therapist got a request').toEqual([`PATCH /users/${acc.ther.id} 200`]);
    expect(rolesOf(await read(request, saTok, acc.ther.id))).toEqual(['ROLE_ADMIN']);
    await ctx.close();

    const saAfter = [await read(request, saTok, acc.sa.id), await read(request, saTok, acc.sa2.id)];
    expect(saAfter, 'both Super Admin accounts untouched').toEqual(saBefore);
    expect((await patch(request, saTok, acc.ther.id, { roles: ['ROLE_THERAPIST'] })).status(), 'therapist set back').toBe(200);
  });

  test('control (Super Admin) — the same bulk menu offers "Super Admin" and the Super Admin rows have actions', {
    tag: ['@SuperAdmin', '@SuperAdminGuard4122', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(240_000);
    const { ctx, page, writes } = await teamAs(browser, SA);
    for (const k of ['sa', 'sa2', 'ther'] as const) await expect(page.getByRole('button', { name: `Aktionen für ${acc[k].name}`, exact: true })).toHaveCount(1);
    await tick(page, ['ther']);
    const bulk = roleNames(await optionsOpenedBy(page, () => page.getByText('Rolle ändern', { exact: true }).click({ timeout: 10_000 })));
    console.log(`  bulk "Rolle ändern" as Super Admin: ${bulk.join(', ')}`);
    expect(bulk).toEqual(['Super Admin', 'Admin', 'Therapeut', 'Auditor']);
    expect(writes).toEqual([]);
    await ctx.close();
  });
});
