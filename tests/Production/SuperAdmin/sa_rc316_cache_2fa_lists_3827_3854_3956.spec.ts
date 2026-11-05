import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — three tickets verified on staging first:
 *   #3827 tag-invalidated caches shared across API containers (staging: sa_shared_cache_tags_3827.spec.ts)
 *   #3854 two-factor shows "Aus" right after a reset (staging: sa_2fa_reset_status_3854.spec.ts)
 *   #3956 admin lists keep their state, VO numbers open the VO, pending orders follow the therapist filter
 *         (staging: sa_lists_keep_state_3956.spec.ts)
 *
 * STRICTLY READ-ONLY. API calls are GETs plus the `/auth` login and the app's own `/token/refresh`. Every
 * browser context answers ANY other request to the API itself (418, never reaching production) and records
 * it; a test fails on any recorded request except the compute-only ones the VO form fires on open. Edit
 * forms are opened and left with "Abbrechen"; nothing is saved, reset or confirmed.
 *
 * What a read cannot show, and is therefore staging's: #3827 AC1/AC2 need a write to clear a tag (and a
 * client cannot pick a container); #3854's reset itself (and no production user has two-factor on); #3956's
 * "Speichern" half of AC1. What IS checked here: the cached boards agree with the live records and with
 * themselves across repeated reads; every Team row reads the stored two-factor state and the profile re-reads
 * /me when it opens; and the whole read-only side of #3956.
 *
 * NO PATIENT DATA is logged: patient-list rows are compared, never printed.
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const ADMIN = { username: 'admin.jhen@gmail.com', password: '12345678' };
const ALLOWED = /\/(auth|token\/refresh)$/;
/** POSTs the VO edit form makes on open; they compute and persist nothing, and are blocked here anyway. */
const COMPUTE_ONLY = /detect-lhb-bvb|preview-creation-validation|check-creation-validation|duplicate-check|insurance-number-check/;
const CARD = 'followupStatus=order&orderingStatus=By%20Admin&exists[practice]=true&excludeSelfManaged=true&excludeDischargeVos=true';

const tokens = new Map<string, string>();
async function login(u: { username: string; password: string }) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u) }).catch(() => null);
    if (!r || r.status === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status, `${u.username} signs in`).toBe(200);
    return (await r.json()) as { token: string; refresh_token: string };
  }
  throw new Error(`no login for ${u.username}`);
}
async function get(path: string, accept = 'application/ld+json'): Promise<any> {
  if (!tokens.has('sa')) tokens.set('sa', (await login(SA)).token);
  for (let i = 0; ; i++) {
    const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${tokens.get('sa')}`, Accept: accept } }).catch(() => null);
    if ((!r || r.status >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
    if (r!.status === 401 && i < 5) { tokens.set('sa', (await login(SA)).token); continue; }
    expect(r!.status, `GET ${path}`).toBe(200);
    return r!.json();
  }
}
const members = (b: any): any[] => (Array.isArray(b) ? b : b.member);

async function signedIn(browser: Browser, u: { username: string; password: string }, width = 1440, height = 900) {
  const ctx = await browser.newContext({ viewport: { width, height }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || ALLOWED.test(new URL(r.url()).pathname)) return route.continue();
    blocked.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await login(u)).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  const unexpected = () => blocked.filter((b) => !COMPUTE_ONLY.test(b));
  return { ctx, page, blocked, unexpected };
}
const leaves = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('#root *')]
  .filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent)
  .map((e) => (e.textContent || '').trim()).filter(Boolean));

// ═══════════════════════════════ #3827 ═══════════════════════════════

test.describe('RC 3.16 on production — #3827 / #3854 / #3956 (read-only)', () => {
  test.describe.configure({ mode: 'default' }); // independent checks — one failure must not hide the rest

  test('deployment — production serves 3.16.0', { tag: ['@SuperAdmin', '@ProdRc316Batch', '@ReadOnly'] }, async () => {
    const status = await (await fetch(`${API}/status`)).json();
    console.log(`  /status ${JSON.stringify(status)}`);
    expect(status.version).toBe('3.16.0');
  });

  test('#3827 — the cached boards agree with themselves across repeated reads (any container) and with the live records', {
    tag: ['@SuperAdmin', '@ProdRc316Batch', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    // Repeated reads land on whichever container the load balancer picks; each must give the same answer.
    const worklistKey = (b: any) => JSON.stringify(members(b)[0].rows.map((r: any) => [r.prescriptionId, r.duplikatStatus, r.tile]).sort());
    const problemsKey = (b: any) => JSON.stringify(members(b).map((p: any) => [p.batchId, p.status, p.problemVoCount, p.prescriptions.map((x: any) => [x.prescriptionId, x.errors.map((e: any) => e.code).sort()])]).sort());
    for (const [label, path, key] of [['Duplikat worklist (kpi_data)', '/kpis/duplikat/worklist', worklistKey], ['Export-Probleme (optica_export_problems)', '/billing_batches/export-problems', problemsKey]] as const) {
      let distinct = new Set<string>();
      for (let attempt = 0; attempt < 3; attempt++) {
        distinct = new Set<string>();
        for (let i = 0; i < 10; i++) distinct.add(key(await get(path)));
        if (distinct.size === 1) break; // a real write between two reads is allowed to move it once — retry
      }
      console.log(`  ${label}: 10 reads → ${distinct.size} distinct answer(s)`);
      expect(distinct.size, `${label}: every read the same`).toBe(1);
    }

    // The cached worklist against the uncached VO records: each row's status is the VO's status now.
    const rows = members(await get('/kpis/duplikat/worklist'))[0].rows as any[];
    const stale: string[] = [];
    for (const r of rows) {
      const vo = await get(`/prescriptions/${r.prescriptionId}`);
      if ((vo.duplikatStatus ?? null) !== (r.duplikatStatus ?? null)) stale.push(`${r.voNumber}: worklist ${r.duplikatStatus}, VO ${vo.duplikatStatus}`);
    }
    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.duplikatStatus] = (byStatus[r.duplikatStatus] ?? 0) + 1;
    console.log(`  worklist ${rows.length} rows ${JSON.stringify(byStatus)}; stale against the VO record: ${stale.length}`);
    for (const s of stale) console.log(`    ✘ ${s}`);
    expect(rows.length).toBeGreaterThan(0);
    expect(stale, 'the cached worklist shows every VO\'s current Duplikat status').toEqual([]);

    // The cached badge against the live submissions: every listed submission is still unsent, with the status it shows.
    const problems = members(await get('/billing_batches/export-problems'));
    const want = new Set(problems.map((p: any) => p.batchId));
    const live = new Map<number, string>();
    for (let p = 1; p < 100 && live.size < want.size; p++) {
      const b = members(await get(`/billing_batches?itemsPerPage=50&page=${p}&order[id]=desc`));
      for (const x of b) if (want.has(x.id)) live.set(x.id, x.status);
      if (b.length < 50) break;
    }
    const mismatch = problems.filter((p: any) => live.get(p.batchId) !== p.status).map((p: any) => `${p.batchLabel}: badge ${p.status}, live ${live.get(p.batchId)}`);
    console.log(`  Export-Probleme: ${problems.length} submissions (${problems.reduce((s: number, p: any) => s + p.problemVoCount, 0)} problem VOs), statuses ${JSON.stringify([...new Set(problems.map((p: any) => p.status))])}; live status found for ${live.size}; mismatches ${mismatch.length}`);
    for (const m of mismatch) console.log(`    ✘ ${m}`);
    expect(mismatch, 'the cached badge lists each submission at its live status').toEqual([]);
    expect([...live.values()].filter((s) => /sent/i.test(s) && s !== 'pending'), 'no sent submission on the badge').toEqual([]);
  });

  // ═══════════════════════════════ #3854 ═══════════════════════════════

  test('#3854 — every Team row shows the stored two-factor state; no reset is offered where it is off; the profile re-reads /me when it opens', {
    tag: ['@SuperAdmin', '@ProdRc316Batch', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const users: any[] = [];
    for (let p = 1; p < 20; p++) { const b = await get(`/users?itemsPerPage=100&page=${p}`, 'application/json'); users.push(...b); if (b.length < 100) break; }
    const on = users.filter((u) => u.twoFactorEnabled);
    console.log(`  ${users.length} users, two-factor on: ${on.length}`);

    const { ctx, page, unexpected } = await signedIn(browser, SA, 1920, 1080);
    const meReads: number[] = [];
    page.on('request', (r) => { if (r.method() === 'GET' && new URL(r.url()).pathname === '/me') meReads.push(Date.now()); });
    await page.goto('/team', { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Benutzer suchen' }).waitFor({ timeout: 120_000 });
    await expect.poll(async () => page.locator('button[aria-label^="Aktionen für "]').count(), { timeout: 120_000 }).toBeGreaterThan(3);
    await page.waitForTimeout(2_000);
    const cells = await page.evaluate(() => [...document.querySelectorAll('button[aria-label^="Aktionen für "]')].filter((b) => (b as HTMLElement).offsetParent).map((b) => {
      const name = b.getAttribute('aria-label')!.replace('Aktionen für ', '');
      let row: Element | null = b;
      while (row && !(row.textContent || '').includes(name)) row = row.parentElement;
      const l = [...row!.querySelectorAll('*')].filter((e) => e.childElementCount === 0).map((e) => (e.textContent || '').trim()).filter(Boolean);
      return { name, value: l.find((t) => t === 'Ein' || t === 'Aus') ?? null, link: l.includes('Zwei-Faktor zurücksetzen') };
    }));
    const byName = new Map(users.map((u) => [`${u.firstName} ${u.lastName}`.replace(/\s+/g, ' ').trim(), u]));
    const wrong = cells.filter((c) => { const u = byName.get(c.name.replace(/\s+/g, ' ').trim()); return !u || c.value !== (u.twoFactorEnabled ? 'Ein' : 'Aus') || c.link !== !!u.twoFactorEnabled; });
    console.log(`  ${cells.length} painted rows: ${cells.filter((c) => c.value === 'Aus').length} "Aus", ${cells.filter((c) => c.value === 'Ein').length} "Ein", ${cells.filter((c) => c.link).length} with a reset link; mismatches ${wrong.length}`);
    for (const w of wrong.slice(0, 10)) console.log(`    ✘ ${JSON.stringify(w)}`);
    expect(cells.length).toBeGreaterThan(3);
    expect(wrong, 'every row reads the stored state; the reset link only where it is on').toEqual([]);

    // The "⋮" menu of a user with two-factor off offers no reset (opened and closed — nothing is clicked in it).
    await page.locator('button[aria-label^="Aktionen für "]').filter({ visible: true }).first().click({ timeout: 30_000 });
    await page.waitForTimeout(1_500);
    const menu = await leaves(page);
    console.log(`  ⋮ menu of "${cells[0].name}": ${menu.includes('Bearbeiten') ? 'Bearbeiten' : '?'} …; reset offered: ${menu.filter((t) => t === 'Zwei-Faktor zurücksetzen').length > 0}`);
    if (!cells[0].link) expect(menu.filter((t) => t === 'Zwei-Faktor zurücksetzen'), 'no reset in the menu of a user with it off').toEqual([]);
    await page.keyboard.press('Escape');

    // AC3's mechanism: the profile reads /me every time it opens, not only on login.
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect.poll(async () => (await leaves(page)).some((t) => /Zwei-Faktor-Authentifizierung ist (ein|aus)geschaltet/.test(t)), { timeout: 120_000 }).toBe(true);
    const status1 = (await leaves(page)).find((t) => /Zwei-Faktor-Authentifizierung ist/.test(t));
    const me = await (await fetch(`${API}/me`, { headers: { Authorization: `Bearer ${tokens.get('sa') ?? (await login(SA)).token}`, Accept: 'application/json' } })).json();
    console.log(`  profile: "${status1}" (API twoFactorEnabled ${me.twoFactorEnabled})`);
    expect(status1).toBe(me.twoFactorEnabled ? 'Die Zwei-Faktor-Authentifizierung ist eingeschaltet.' : 'Die Zwei-Faktor-Authentifizierung ist ausgeschaltet.');
    // Leave in-app and come back: a new GET /me must go out on the second opening.
    await page.getByText('Flow', { exact: true }).first().click({ timeout: 30_000 });
    await page.waitForTimeout(4_000);
    const mark = meReads.length;
    const avatar = await page.evaluate(() => { const e = [...document.querySelectorAll('#root *')].find((x) => x.childElementCount === 0 && /^[A-Z]{2}$/.test((x.textContent || '').trim()) && x.getBoundingClientRect().y < 60 && x.getBoundingClientRect().x > 1500); const r = e?.getBoundingClientRect(); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; });
    expect(avatar, 'the avatar in the top bar').not.toBeNull();
    await page.mouse.click(avatar![0], avatar![1]);
    await page.getByText('Profil bearbeiten', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await expect.poll(async () => (await leaves(page)).some((t) => /Zwei-Faktor-Authentifizierung ist/.test(t)), { timeout: 120_000 }).toBe(true);
    await expect.poll(() => meReads.length, { timeout: 30_000, message: 'reopening the profile re-reads /me' }).toBeGreaterThan(mark);
    console.log(`  reopened the profile in-app: ${meReads.length - mark} new GET /me`);
    expect(unexpected(), 'no write was attempted').toEqual([]);
    await ctx.close();
  });

  // ═══════════════════════════════ #3956 ═══════════════════════════════

  type ListCase = { name: string; route: string; search: string; term: string; lastHeader: string; menu: boolean; filter?: (p: Page) => Promise<string> };
  const pick = async (page: Page, trigger: string, option: string) => {
    await page.getByText(trigger, { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await page.waitForTimeout(1_500);
    await page.getByText(option, { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
    await page.waitForTimeout(3_000);
  };
  const CASES: ListCase[] = [
    { name: 'Einrichtungen (ER)', route: '/ech', search: 'input[placeholder="Name oder ER-ID"]', term: 'Haus', lastHeader: 'Status', menu: true, filter: async (p) => { await pick(p, 'Status: Alle', 'Aktiv'); return 'Status: Aktiv'; } },
    { name: 'Praxis Nachverfolgung CRM', route: '/practice', search: 'input[placeholder="Praxis suchen"]', term: 'Praxis', lastHeader: 'Merkmale', menu: true, filter: async (p) => { await pick(p, 'Region: Alle', 'Hamburg'); return 'Region: Hamburg'; } },
    { name: 'Versicherungen', route: '/insurance-provider', search: 'input[data-testid="text-input-outlined"]', term: 'AOK', lastHeader: 'Quelle', menu: false, filter: async (p) => { await p.getByText('IK Nummer', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 }); await p.waitForTimeout(3_000); return 'sort IK Nummer'; } },
    { name: 'ICD-Code Verwaltung', route: '/icd-code', search: 'input[data-testid="text-input-outlined"]', term: 'M54', lastHeader: 'Aktionen', menu: false, filter: async (p) => { await pick(p, 'Alle Therapiebereiche', 'Physiotherapie'); return 'Therapiebereich Physiotherapie'; } },
    { name: 'Arzt Management', route: '/arzt-management', search: 'input[data-testid="text-input-outlined"]', term: 'Müller', lastHeader: 'Aktion', menu: false },
  ];
  async function listState(page: Page, c: ListCase) {
    const l = await leaves(page);
    const i = l.lastIndexOf(c.lastHeader);
    const j = l.findIndex((t, k) => k > i && /^Zeilen/.test(t));
    const pager = l.find((t) => /^\d+\s*[–-]\s*\d+ (von|of) \d+$/.test(t)) ?? '';
    const rows = l.slice(i + 1, j).filter((t) => !/^[↕↑↓]$/.test(t) && !/^[\u{F0000}-\u{FFFFF}]+$/u.test(t)).join(' | ');
    const search = await page.locator(c.search).filter({ visible: true }).first().inputValue({ timeout: 10_000 }).catch(() => '(none)');
    return { search, pager, rows };
  }
  async function waitForList(page: Page, c: ListCase) {
    await page.locator(c.search).filter({ visible: true }).first().waitFor({ timeout: 180_000 });
    await expect.poll(async () => (await listState(page, c)).pager, { timeout: 120_000 }).toMatch(/\d/);
    await page.waitForTimeout(2_000);
  }
  /** Opens the first painted row's edit form: "⋮" › "Bearbeiten" on ER/Praxis, the row-end pencil elsewhere. */
  async function openFirst(page: Page, c: ListCase) {
    if (c.menu) {
      await page.locator('button[aria-label^="Aktionen für"]').filter({ visible: true }).first().click({ timeout: 30_000 });
      await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
      return;
    }
    const pt = await page.evaluate(() => {
      const icons = [...document.querySelectorAll('[tabindex="0"]')].filter((e) => (e as HTMLElement).offsetParent && !(e.textContent || '').trim() && e.getBoundingClientRect().x > 1150 && e.getBoundingClientRect().width < 60 && e.getBoundingClientRect().y > 250)
        .sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y || a.getBoundingClientRect().x - b.getBoundingClientRect().x);
      const r = icons[0]?.getBoundingClientRect();
      return r ? [r.x + r.width / 2, r.y + r.height / 2] : null;
    });
    expect(pt, 'a pencil on the first row').not.toBeNull();
    await page.mouse.click(pt![0], pt![1]);
  }
  async function cancelAndCompare(page: Page, c: ListCase, before: Awaited<ReturnType<typeof listState>>, what: string) {
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 120_000 });
    console.log(`    opened ${new URL(page.url()).pathname}`);
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
    await expect.poll(() => new URL(page.url()).pathname.replace(/\/$/, ''), { timeout: 60_000 }).toBe(c.route);
    await waitForList(page, c);
    await expect.poll(() => listState(page, c), { timeout: 60_000, message: `${c.name} — ${what}: search, page and rows as before` }).toEqual(before);
  }

  for (const c of CASES) {
    test(`#3956 AC1 ${c.name} — search + filter, and page 2, kept after opening an item and "Abbrechen"`, {
      tag: ['@SuperAdmin', '@ProdRc316Batch', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      const W = c.route === '/icd-code' ? 1920 : 1440;
      const { ctx, page, unexpected } = await signedIn(browser, ADMIN, W, 900);
      await page.goto(c.route, { waitUntil: 'domcontentloaded' });
      await waitForList(page, c);
      const filterLabel = c.filter ? await c.filter(page) : 'none';
      const box = page.locator(c.search).filter({ visible: true }).first();
      await box.pressSequentially(c.term, { delay: 80, timeout: 30_000 });
      await box.press('Enter');
      await expect.poll(async () => (await listState(page, c)).pager, { timeout: 60_000 }).toMatch(/^1\s*[–-]\s*\d+ (von|of) \d+$/);
      await page.waitForTimeout(2_000);
      const before = await listState(page, c);
      console.log(`  ${c.name} [${filterLabel}, search "${before.search}"]: ${before.pager}`);
      expect(before.search).toBe(c.term);
      await openFirst(page, c);
      await cancelAndCompare(page, c, before, 'search + filter');
      await ctx.close();

      // Page 2, unfiltered, in a fresh tab.
      const s2 = await signedIn(browser, ADMIN, W, 900);
      await s2.page.goto(c.route, { waitUntil: 'domcontentloaded' });
      await waitForList(s2.page, c);
      await s2.page.locator('button[aria-label="Nächste Seite"], button[aria-label="chevron-right"]').filter({ visible: true }).first().click({ timeout: 30_000 });
      await expect.poll(async () => (await listState(s2.page, c)).pager, { timeout: 60_000 }).toMatch(/^(11|26)\s*[–-]/);
      await s2.page.waitForTimeout(2_000);
      const pg = await listState(s2.page, c);
      console.log(`    page 2: ${pg.pager}`);
      await openFirst(s2.page, c);
      await cancelAndCompare(s2.page, c, pg, 'page 2');
      expect([...unexpected(), ...s2.unexpected()], 'no write was attempted').toEqual([]);
      await s2.ctx.close();
    });
  }

  test('#3956 AC1 Patients + AC2 — each VO number of "VOs ohne Versichertenstatus" opens its own VO; "‹ Zurück" keeps filter and page', {
    tag: ['@SuperAdmin', '@ProdRc316Batch', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const { ctx, page, blocked, unexpected } = await signedIn(browser, ADMIN, 1920, 1080);
    const VO = /^\d+-\d+$/;
    const state = async () => {
      const l = await leaves(page);
      return {
        filter: l.find((t) => /^(Abrechnungsdaten:|Offene GKV-VO)/.test(t)) ?? '',
        pager: l.find((t) => /^\d+-\d+ of \d+$/.test(t)) ?? '',
        rows: l.slice(l.lastIndexOf('Aktion') + 1, l.findIndex((t) => t === 'Zeilen pro Seite')).filter((t) => !/^[\u{F0000}-\u{FFFFF}]+$/u.test(t)).join(' | '),
      };
    };
    await page.goto('/patient-management', { waitUntil: 'domcontentloaded' });
    await expect.poll(async () => (await state()).pager, { timeout: 180_000 }).toMatch(/of \d/);
    await pick(page, 'Abrechnungsdaten: Alle', 'Offene GKV-VO ohne Versichertenstatus');
    await expect.poll(async () => (await state()).filter, { timeout: 60_000 }).toContain('Offene GKV-VO');
    await expect.poll(async () => (await state()).pager, { timeout: 120_000 }).toMatch(/of \d/);
    await page.waitForTimeout(3_000);
    // Page 2 of the filter, so both the filter and the page must come back.
    await page.locator('button[aria-label="chevron-right"]').filter({ visible: true }).first().click({ timeout: 30_000 });
    await expect.poll(async () => (await state()).pager, { timeout: 60_000 }).toMatch(/^11-20 of/);
    await page.waitForTimeout(3_000);
    const before = await state();
    console.log(`  filter "${before.filter}", ${before.pager}`);
    // A row with several VO numbers: VO-number leaves grouped by their row's y.
    const numbers = await page.evaluate(() => [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent && /^\d+-\d+$/.test((e.textContent || '').trim()))
      .map((e) => ({ n: (e.textContent || '').trim(), y: Math.round(e.getBoundingClientRect().y / 8) })));
    const byRow = new Map<number, string[]>();
    for (const x of numbers) byRow.set(x.y, [...(byRow.get(x.y) ?? []), x.n]);
    const multi = [...byRow.values()].find((v) => v.length >= 2) ?? [...byRow.values()][0];
    expect(multi?.length, 'a row with VO numbers on page 2').toBeGreaterThan(0);
    const ids = new Map(members(await get(`/prescriptions?${multi.map((n) => `prescriptionId[]=${n}`).join('&')}`)).map((v: any) => [v.prescriptionId, v.id]));
    console.log(`  row with ${multi.length} VO numbers (${[...byRow.values()].filter((v) => v.length >= 2).length} such rows on the page)`);
    for (const n of multi) {
      const link = page.getByText(n, { exact: true }).filter({ visible: true });
      await expect(link, `AC2: ${n} is its own element`).toHaveCount(1, { timeout: 30_000 });
      await link.click({ timeout: 30_000 });
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 60_000, message: `AC2: ${n} opens its own VO` }).toBe(`/vo-management/${ids.get(n)}/edit`);
      await expect(page.getByText(new RegExp(`\\[${n}\\]`)).filter({ visible: true }).first()).toBeVisible({ timeout: 120_000 });
      await page.getByRole('link', { name: /Zurück/ }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await expect.poll(() => new URL(page.url()).pathname.replace(/\/$/, ''), { timeout: 60_000 }).toBe('/patient-management');
      await expect.poll(state, { timeout: 120_000, message: `AC1: back from ${n} with filter, page and rows` }).toEqual(before);
      console.log(`    ${n} → VO ${ids.get(n)} and back: filter, page and rows kept`);
    }
    console.log(`  blocked compute-only requests from the VO form: ${blocked.filter((b) => COMPUTE_ONLY.test(b)).length}`);
    expect(unexpected(), 'no write was attempted').toEqual([]);
    await ctx.close();
  });

  test('#3956 AC3 — with the Therapist filter "Ausstehende Bestellungen" counts only that therapist\'s VOs; without it the practice', {
    tag: ['@SuperAdmin', '@ProdRc316Batch', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    // The therapist with the most VOs on Bestellen.
    const pop: any[] = [];
    for (let p = 1; ; p++) { const b = await get(`/prescriptions?${CARD}&itemsPerPage=200&page=${p}`); pop.push(...b.member); if (pop.length >= b.totalItems || !b.member.length) break; }
    const per = new Map<number, Set<string>>();
    for (const v of pop) { const t = Number(String(v.therapist?.['@id'] ?? v.therapist).match(/(\d+)$/)?.[1]); if (t) per.set(t, (per.get(t) ?? new Set()).add(String(v.practice?.['@id'] ?? v.practice))); }
    const [tid] = [...per].sort((a, b) => b[1].size - a[1].size)[0];
    const therapist = await get(`/users/${tid}`, 'application/json');
    const tname = `${therapist.firstName} ${therapist.lastName}`;
    const scoped = members(await get(`/v2/practices?page=1&itemsPerPage=100&order[maxOrderDelay]=desc&practiceTodayOrder=true&hasCrmPrescriptions=true&hasCrmPrescriptions[therapistId][]=${tid}&therapist=${tid}`));
    const whole = members(await get('/v2/practices?page=1&itemsPerPage=500&practiceTodayOrder=true&hasCrmPrescriptions=true'));
    const wrong: string[] = []; let differs = 0;
    for (const p of scoped) {
      const cnt = (await get(`/prescriptions?itemsPerPage=1&${CARD}&therapist[]=${tid}&practice=${p.id}`)).totalItems;
      const cntAll = (await get(`/prescriptions?itemsPerPage=1&${CARD}&practice=${p.id}`)).totalItems;
      const w = whole.find((x) => x.id === p.id);
      if (w && w.pendingOrders !== p.pendingOrders) differs++;
      if (p.pendingOrders !== cnt || (w && w.pendingOrders !== cntAll)) wrong.push(`${p.id} ${p.name.slice(0, 30)}: ${tname} ${p.pendingOrders} (derived ${cnt}) · practice ${w?.pendingOrders} (derived ${cntAll})`);
    }
    const card = (await get(`/prescriptions?itemsPerPage=1&${CARD}&therapist[]=${tid}`)).totalItems;
    // The card counts every practice; "Heute bestellen" lists only those due today, so the sum runs over "Alle".
    const everyPractice: any[] = [];
    for (let pg = 1; pg < 30; pg++) { const b = members(await get(`/v2/practices?page=${pg}&itemsPerPage=100&hasCrmPrescriptions=true&hasCrmPrescriptions[therapistId][]=${tid}&therapist=${tid}`)); everyPractice.push(...b); if (b.length < 100) break; }
    const sum = everyPractice.reduce((s, p) => s + (p.pendingOrders ?? 0), 0);
    console.log(`  ${tname} (${tid}): ${scoped.length} practices on "Heute bestellen", ${everyPractice.filter((p) => p.pendingOrders).length} with orders in all; column sum ${sum} = card ${card}; ${differs} rows differ from the practice-wide value; disagreements ${wrong.length}`);
    for (const p of scoped.slice(0, 5)) console.log(`    ${p.name.slice(0, 34)}: ${tname.split(' ')[0]} ${p.pendingOrders} · practice ${whole.find((x) => x.id === p.id)?.pendingOrders}`);
    for (const x of wrong) console.log(`    ✘ ${x}`);
    expect(wrong).toEqual([]);
    expect(sum, 'column and card describe one set of VOs').toBe(card);
    expect(differs, 'anti-vacuity: some practice holds other therapists\' orders').toBeGreaterThan(0);

    // On screen: the CRM with that therapist chosen paints the scoped numbers.
    const { ctx, page, unexpected } = await signedIn(browser, ADMIN, 1920, 1080);
    const lists: string[] = [];
    page.on('request', (q) => { if (q.url().includes('/v2/practices?')) lists.push(decodeURIComponent(q.url().split('/v2/practices?')[1])); });
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/^Heute bestellen \(\d+\)$/).first().waitFor({ timeout: 240_000 });
    const rows = async () => {
      const l = await leaves(page);
      const i = l.lastIndexOf('Details'); const j = l.indexOf('Zeilen pro Seite', i);
      const body = l.slice(i + 1, j); const out: { name: string; pending: number }[] = [];
      let start = 0;
      body.forEach((t, k) => { if (t === 'Anzeigen') { const r = body.slice(start, k); const lt = r.findIndex((x) => /^\d+ · /.test(x)); if (lt > 3) out.push({ name: r[0], pending: r[lt - 4] === '-' ? 0 : Number(r[lt - 4]) }); /* "-" is the column's empty value */ start = k + 1; } });
      return out;
    };
    await expect.poll(async () => (await rows()).length, { timeout: 180_000 }).toBeGreaterThan(5);
    const mark = lists.length;
    await page.getByText('Therapist: (Select)', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await page.waitForTimeout(1_500);
    await page.locator('input').filter({ visible: true }).last().pressSequentially(therapist.lastName, { delay: 80 });
    await page.waitForTimeout(3_000);
    await page.getByText(tname, { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
    await page.getByText('Fertig', { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
    await expect.poll(async () => (await leaves(page)).find((t) => /^Heute bestellen \(\d+\)$/.test(t)), { timeout: 180_000 }).toBe(`Heute bestellen (${scoped.length})`);
    await expect.poll(async () => (await rows()).length, { timeout: 120_000 }).toBe(Math.min(10, scoped.length));
    const painted = await rows();
    for (const r of painted) {
      const a = scoped.find((p) => p.name.replace(/\s+/g, ' ').trim() === r.name.replace(/\s+/g, ' ').trim());
      expect(a, `painted row ${r.name} is one of ${tname}'s practices`).toBeTruthy();
      expect(r.pending, `${r.name}: painted = served for ${tname}`).toBe(a!.pendingOrders);
    }
    const listReq = lists.slice(mark).filter((u) => u.includes('practiceTodayOrder')).at(-1) ?? '';
    console.log(`  on screen: ${painted.length} rows match; list request scoped: ${listReq.includes(`hasCrmPrescriptions[therapistId][]=${tid}`)}`);
    expect(listReq).toContain(`hasCrmPrescriptions[therapistId][]=${tid}`);
    expect(unexpected(), 'no write was attempted').toEqual([]);
    await ctx.close();
  });
});
