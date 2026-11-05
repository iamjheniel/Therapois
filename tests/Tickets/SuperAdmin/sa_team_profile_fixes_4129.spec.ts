import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * RC 3.17 #4129 (PR #4160) — four Team / profile gaps, each its own row:
 *  1  every Team row checkbox is named "<Name> auswählen"; a filter select with a value is named "Rolle: Super Admin";
 *  2  the add form's "N Pflichtfelder offen" counts "Passwort bestätigen" while it is empty;
 *  3  `/profile` shows "Zwei-Faktor-Authentifizierung" once;
 *  4  the "Admin" tab lists Admins AND Super Admins (count included), and the filter badge counts only filters in effect.
 *
 * READ-ONLY: the add form is filled but never saved (any write would be answered 422 in the browser and counted).
 * Row 4's count is re-derived by walking `/users` and counting each user's roles.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };

const visibleAria = (page: Page, role: string) => page.evaluate((r) => [...document.querySelectorAll(`[role="${r}"]`)]
  .filter((e) => (e as HTMLElement).getClientRects().length).map((e) => e.getAttribute('aria-label') ?? ''), role);

async function openTeam(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/team', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('textbox', { name: 'Benutzer suchen' })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole('checkbox', { name: / auswählen$/ }).nth(1)).toBeVisible({ timeout: 120_000 });
}

const tabCount = async (page: Page, name: string) => {
  const t = (await page.getByRole('tab').filter({ hasText: new RegExp(`^${name}\\s*\\d`) }).first().innerText()).replace(/\s+/g, ' ');
  return Number(t.match(/(\d+)$/)?.[1]);
};

/** Picks a value in one of the filter selects ("Rolle: Alle" → option). */
async function pickFilter(page: Page, current: string, option: string) {
  await page.getByRole('button', { name: current, exact: true }).click({ timeout: 15_000 });
  await page.getByText(option, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
}

test.describe('#4129 Team and profile fixes', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);

  test('row 1 — each row checkbox names its user; "Rolle" with a value is named "Rolle: Super Admin"', {
    tag: ['@SuperAdmin', '@TeamFixes4129', '@ReadOnly'],
  }, async ({ page }) => {
    await openTeam(page);
    const labels = await visibleAria(page, 'checkbox');
    const rowNames = (await page.getByRole('button', { name: /^Aktionen für / }).evaluateAll((els) => els.filter((e) => (e as HTMLElement).getClientRects().length).map((e) => e.getAttribute('aria-label')!.replace(/^Aktionen für /, ''))));
    console.log(`  checkboxes: ${labels.join(' | ')}`);
    expect(labels[0]).toBe('Alle auswählen');
    expect(labels.filter((l) => l === 'Zeile auswählen'), 'no generic name left').toEqual([]);
    expect(labels.slice(1), 'one per row, named by the row\'s user').toEqual(rowNames.map((n) => `${n} auswählen`));
    expect(new Set(labels.slice(1)).size, 'every name differs').toBe(labels.length - 1);

    expect(await page.getByRole('button', { name: 'Rolle: Alle', exact: true }).count()).toBe(1);
    await pickFilter(page, 'Rolle: Alle', 'Super Admin');
    await expect(page.getByRole('button', { name: 'Rolle: Super Admin', exact: true })).toBeVisible({ timeout: 15_000 });
    const roleButtons = (await page.evaluate(() => [...document.querySelectorAll('button[aria-label^="Rolle"]')].map((e) => e.getAttribute('aria-label'))));
    console.log(`  role select names: ${JSON.stringify(roleButtons)}`);
    expect(roleButtons.some((l) => /^Rolle: Alle: /.test(l ?? '')), 'not the old "Rolle: Alle: Super Admin"').toBe(false);
  });

  test('row 2 — "Passwort bestätigen" is counted in "N Pflichtfelder offen" while empty', {
    tag: ['@SuperAdmin', '@TeamFixes4129', '@ReadOnly'],
  }, async ({ page }) => {
    const writes: string[] = [];
    await page.route(/api\.staging\.therapios\.de\/users/, async (route) => {
      if (route.request().method() === 'GET') return route.fallback();
      writes.push(route.request().method());
      await route.fulfill({ status: 422, contentType: 'application/ld+json', body: '{"title":"QA #4129 blocked","violations":[]}' });
    });
    await openTeam(page);
    await page.getByRole('button', { name: 'Nutzer hinzufügen' }).click({ timeout: 15_000 });
    await expect(page.getByTestId('user-password')).toBeVisible({ timeout: 60_000 });
    const footer = async () => {
      const t = await page.evaluate(() => document.body.innerText);
      const line = t.split('\n').map((s) => s.trim());
      const i = line.findIndex((l) => /Pflichtfeld(er)? offen$|Keine offenen Pflichtfelder/.test(l));
      return { count: line[i], chips: line.slice(i + 1, i + 9) };
    };
    const n = (f: { count: string }) => (/^Keine/.test(f.count ?? "") ? 0 : Number((f.count ?? "").match(/^(\d+)/)?.[1]));
    const empty = await footer();
    console.log(`  empty form: ${empty.count} — ${empty.chips.join(' | ')}`);
    // Six with the role, first and last name, e-mail, password AND its confirmation.
    expect(n(empty)).toBe(6);

    // Fill everything but the role and the confirmation, so both open fields show by name.
    await page.getByRole('textbox', { name: 'Vorname', exact: true }).fill('QA4129');
    await page.getByRole('textbox', { name: 'Nachname', exact: true }).fill('Nicht gespeichert');
    await page.getByRole('textbox', { name: 'E-Mail', exact: true }).fill('qa4129.unsaved@test.therapios.de');
    await page.getByTestId('user-password').fill('Qa4129-Very-Long-Passphrase!');
    await expect.poll(async () => n(await footer()), { timeout: 15_000 }).toBe(2);
    const open2 = await footer();
    console.log(`  all but role + confirmation: ${open2.count} — ${open2.chips.join(' | ')}`);
    expect(open2.chips, 'the empty confirmation is counted and named').toContain('Passwort bestätigen');

    await page.getByTestId('user-password-confirm').fill('Qa4129-Very-Long-Passphrase!');
    await expect.poll(async () => n(await footer()), { timeout: 15_000 }).toBe(1);
    const open1 = await footer();
    console.log(`  confirmation filled: ${open1.count} — ${open1.chips.join(' | ')}`);
    expect(open1.chips).not.toContain('Passwort bestätigen');
    expect(writes, 'nothing was saved').toEqual([]);
  });

  test('row 3 — `/profile` shows the two-factor heading once', {
    tag: ['@SuperAdmin', '@TeamFixes4129', '@ReadOnly'],
  }, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(/^Die Zwei-Faktor-Authentifizierung ist (aus|ein)geschaltet\.$/).first()).toBeVisible({ timeout: 120_000 });
    const hits = await page.evaluate(() => [...document.querySelectorAll('body *')]
      .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim() === 'Zwei-Faktor-Authentifizierung')
      .map((e) => { const r = e.getBoundingClientRect(); const nav = !!e.closest('[role="tablist"],[role="navigation"],nav') || r.x < 200; return { x: Math.round(r.x), y: Math.round(r.y + scrollY), nav, size: getComputedStyle(e).fontSize }; }));
    console.log(`  occurrences: ${JSON.stringify(hits)}`);
    const content = hits.filter((h) => !h.nav);
    expect(content, 'one heading in the page content (the side-menu entry aside)').toHaveLength(1);
  });

  test('row 4 — the "Admin" tab lists and counts Admins and Super Admins; the badge counts only filters in effect', {
    tag: ['@SuperAdmin', '@TeamFixes4129', '@ReadOnly'],
  }, async ({ page }) => {
    // Independent count: walk every user and read their roles.
    const rq: APIRequestContext = await pwRequest.newContext();
    let users: any[] = [];
    try {
      const tok = (await (await rq.post(`${API}/auth`, { data: SA })).json()).token;
      for (let p = 1; p < 20; p++) {
        const b = await (await rq.get(`${API}/users?itemsPerPage=100&page=${p}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' } })).json();
        users.push(...b.member);
        if (b.member.length < 100) break;
      }
    } finally { await rq.dispose(); }
    const has = (u: any, r: string) => (u.roles ?? []).includes(r);
    const admins = users.filter((u) => has(u, 'ROLE_ADMIN') && !has(u, 'ROLE_SUPER_ADMIN'));
    const supers = users.filter((u) => has(u, 'ROLE_SUPER_ADMIN'));
    const activeOnly = (a: any[]) => a.filter((u) => u.active !== false);
    console.log(`  users ${users.length}: Admin ${admins.length} (active ${activeOnly(admins).length}), Super Admin ${supers.length} (active ${activeOnly(supers).length})`);

    await openTeam(page);
    const tab = await tabCount(page, 'Admin');
    console.log(`  tab "Admin" ${tab}; Admin+SA ${admins.length + supers.length}, active ${activeOnly(admins).length + activeOnly(supers).length}`);
    expect([admins.length + supers.length, activeOnly(admins).length + activeOnly(supers).length], 'the tab counts Admins plus Super Admins').toContain(tab);
    expect(tab, 'Super Admins are in it').toBeGreaterThan(activeOnly(admins).length);

    await page.getByRole('tab').filter({ hasText: /^Admin\s*\d/ }).first().click({ timeout: 15_000 });
    await page.getByRole('textbox', { name: 'Benutzer suchen' }).fill('Super');
    await page.getByRole('textbox', { name: 'Benutzer suchen' }).press('Enter');
    await expect(page.getByRole('checkbox', { name: 'Super Admin auswählen', exact: true }), 'a Super Admin is listed on "Admin"').toBeVisible({ timeout: 60_000 });
    await page.getByRole('textbox', { name: 'Benutzer suchen' }).fill('');
    await page.getByRole('textbox', { name: 'Benutzer suchen' }).press('Enter');

    // Badge: "Rolle" = Super Admin counts on "Alle", not on a role tab that overrides it.
    const badge = async () => ((await page.getByRole('button', { name: 'Filter zurücksetzen' }).innerText().catch(() => '')).match(/\d+/)?.[0] ?? '');
    await page.getByRole('tab').filter({ hasText: /^Alle\s*\d/ }).first().click({ timeout: 15_000 });
    await pickFilter(page, 'Rolle: Alle', 'Super Admin');
    await expect.poll(badge, { timeout: 15_000 }).toBe('1');
    for (const t of ['Therapeut:innen', 'Admin']) {
      await page.getByRole('tab').filter({ hasText: new RegExp(`^${t}\\s*\\d`) }).first().click({ timeout: 15_000 });
      await page.waitForTimeout(2_000);
      console.log(`  tab "${t}" with Rolle = Super Admin: badge "${await badge()}"`);
      expect(await badge(), `tab "${t}": no badge`).toBe('');
    }
  });
});
