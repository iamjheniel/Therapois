import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { FlowBoardsPage } from '../../../Pages/superadmin/sa.flow-boards.page';
import { seedRefreshToken, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4048 (PR #4072) — the CRM activity report moves from "Berichte" to the Ärzte-Management board,
 * between the Duplikat list and "In Vorbereitung", for Super Admins only, ignoring the Gesellschaft picker.
 *
 * READ-ONLY on the server: the board and Berichte are opened and read; the only writes are the report's own
 * remembered selections in the browser (localStorage `crm-activity-report-region-filter` / `-admin-filter`).
 * The table is compared row for row with the page's OWN `GET /crm-activity-report` answer.
 *
 * AC3's middle row (a non-Super-Admin on the board's named staff list) needs that staff member's own login,
 * which this suite does not hold; the PM covered it (staff Admin 199, 21 Oct). The regular-Admin row is here.
 */

const API = 'https://api.staging.therapios.de';
const REGION_KEY = 'crm-activity-report-region-filter';
const ADMIN_KEY = 'crm-activity-report-admin-filter';
const SECTION = 'crm-activity-report-section';

/** Rows of the painted table: each starts at a dd.mm.yyyy cell and holds the cells that follow it. */
function tableRows(text: string): { header: string[]; rows: string[][] } {
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  const start = lines.indexOf('Datum');
  const firstDate = lines.findIndex((l, i) => i > start && /^\d\d\.\d\d\.\d{4}$/.test(l));
  const header = lines.slice(start, firstDate);
  const rows: string[][] = [];
  for (const l of lines.slice(firstDate)) {
    if (/^\d\d\.\d\d\.\d{4}$/.test(l)) rows.push([l]);
    else if (rows.length) rows.at(-1)!.push(l);
  }
  return { header, rows };
}

async function openBoard(page: Page, waitReport = true): Promise<{ report: () => any; reportRequests: string[]; worklistRequests: string[] }> {
  let report: any = null;
  const reportRequests: string[] = []; const worklistRequests: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/crm-activity-report')) reportRequests.push(r.url());
    if (r.url().includes('/kpis/duplikat/worklist')) worklistRequests.push(r.url());
  });
  page.on('response', async (r) => { if (r.url().includes('/crm-activity-report') && r.ok()) report = await r.json().catch(() => report); });
  const boards = new FlowBoardsPage(page);
  await boards.open();
  await boards.openTab('Ärzte-Management');
  await expect(page.getByTestId(SECTION)).toBeVisible({ timeout: 120_000 });
  // A repeat visit may be served from the app's saved query cache with no request at all.
  if (waitReport) await expect.poll(() => report !== null, { timeout: 120_000, message: 'the report answered' }).toBe(true);
  await expect(page.getByTestId(SECTION).getByText(/^\d\d\.\d\d\.\d{4}$/).first()).toBeVisible({ timeout: 60_000 });
  return { report: () => report, reportRequests, worklistRequests };
}

async function signedIn(browser: Browser, rq: APIRequestContext, cred: { email: string; password: string }) {
  let refresh = '';
  for (let i = 0; i < 6 && !refresh; i++) {
    const r = await rq.post(`${API}/auth`, { data: { username: cred.email, password: cred.password } }).catch(() => null);
    if (r?.ok()) refresh = (await r.json()).refresh_token; else await new Promise((z) => setTimeout(z, 12_000));
  }
  expect(refresh, `login ${cred.email}`).toBeTruthy();
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: { width: 1920, height: 1200 } });
  await seedRefreshToken(ctx, refresh, { once: true });
  return ctx;
}

test.describe('#4048 the CRM activity report on the Ärzte-Management board', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);

  test('AC1 + AC2 — section between the Duplikat list and "In Vorbereitung", caption, filters, current month; table equals the report data', {
    tag: ['@SuperAdmin', '@CrmReportBoard4048', '@ReadOnly'],
  }, async ({ page }) => {
    await page.addInitScript(([r, a]) => { localStorage.removeItem(r); localStorage.removeItem(a); }, [REGION_KEY, ADMIN_KEY]);
    const { report, reportRequests } = await openBoard(page);
    const sec = page.getByTestId(SECTION);

    const ys = await page.evaluate(() => {
      const y = (t: string) => {
        const el = [...document.querySelectorAll('div,span')].find((e) => e.children.length === 0 && e.textContent?.trim() === t);
        return el ? Math.round(el.getBoundingClientRect().top + scrollY) : null;
      };
      return { list: y('Duplikat-Anforderungen'), heading: y('CRM-Aktivitätsbericht'), caption: y('Unabhängig von der Gesellschaft'), placeholder: y('In Vorbereitung') };
    });
    console.log(`  vertical order: ${JSON.stringify(ys)}`);
    expect(ys.list! < ys.heading! && ys.heading! < ys.caption! && ys.caption! < ys.placeholder!, 'list < heading < caption < placeholder').toBe(true);

    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Berlin' }));
    const y = now.getFullYear(); const m = now.getMonth() + 1;
    const last = new Date(y, m, 0).getDate();
    const pad = (n: number) => String(n).padStart(2, '0');
    const period = `Zeitraum: 01.${pad(m)}.${y} - ${last}.${pad(m)}.${y}`;
    const text = await sec.innerText();
    expect(text).toContain(period);
    expect(reportRequests[0], 'the first read asks for the current month').toContain(`startDate=${y}-${pad(m)}-01&endDate=${y}-${pad(m)}-${last}`);
    for (const label of ['Ausstehende Folge-VOs', 'Kritische Folge-VOs']) expect(text, `chart legend "${label}"`).toContain(label);

    const data = report().member[0];
    const { header, rows } = tableRows(text);
    console.log(`  header: ${header.join(' | ')}`);
    const regionNames = header.slice(4, header.indexOf('Ausstehende Folge-VOs'));
    const adminNames = header.slice(header.indexOf('Kritische Folge-VOs') + 1);
    const regionId = (name: string) => name === 'Keine Region zugewiesen' ? 'no_region' : String((data.regions ?? []).find((r: any) => r.name === name)?.id);
    const adminId = (name: string) => (data.admins ?? []).find((a: any) => `${a.firstName} ${a.lastName}` === name)?.id;
    const today = `${y}-${pad(m)}-${pad(now.getDate())}`;
    const bad: string[] = []; let compared = 0;
    for (const d of data.days) {
      if (d.date >= today) continue; // today is live; future days read "-"
      const [dd, mm, yyyy] = [d.date.slice(8, 10), d.date.slice(5, 7), d.date.slice(0, 4)];
      const row = rows.find((r) => r[0] === `${dd}.${mm}.${yyyy}`);
      if (!row) { bad.push(`${d.date}: no row`); continue; }
      const adminCount = (name: string) => {
        const id = adminId(name);
        // `adminCounts` is a map adminId → count, served as [] on a day with none.
        return String((Array.isArray(d.adminCounts) ? undefined : d.adminCounts?.[String(id)]) ?? 0);
      };
      const expected = [
        `${dd}.${mm}.${yyyy}`, String(d.pendingOrders), String(d.ordersWaitingForTb), String(d.openPractices),
        ...regionNames.map((n) => String(d.openPracticesByRegion?.[regionId(n)] ?? 0)),
        String(d.pendingFollowUpVos), String(d.criticalFollowUps),
        ...adminNames.map(adminCount),
      ];
      compared++;
      if (JSON.stringify(row) !== JSON.stringify(expected)) bad.push(`${d.date}: painted ${row.join(',')} served ${expected.join(',')}`);
    }
    console.log(`  ${compared} past day rows compared, ${bad.length} mismatches${bad.length ? `\n  ${bad.join('\n  ')}` : ''}`);
    expect(compared).toBeGreaterThan(0);
    expect(bad).toEqual([]);
    const regionSum = (d: any) => Object.values(d.openPracticesByRegion ?? {}).reduce((s: number, n: any) => s + n, 0);
    expect(data.days.filter((d: any) => d.date < today).every((d: any) => regionSum(d) === d.openPractices), 'region columns sum to Offene Praxen').toBe(true);
  });

  test('AC2 — selections remembered under the keys "Berichte" used, and a new selection is stored', {
    tag: ['@SuperAdmin', '@CrmReportBoard4048', '@ReadOnly'],
  }, async ({ page }) => {
    // Seed the two keys exactly as the old Berichte tab wrote them, once (the app may rewrite them later).
    await page.addInitScript(([r, a]) => {
      if (sessionStorage.getItem('__qa4048')) return;
      sessionStorage.setItem('__qa4048', '1');
      localStorage.setItem(r, JSON.stringify(['2']));
      localStorage.setItem(a, JSON.stringify([167]));
    }, [REGION_KEY, ADMIN_KEY]);
    const { report } = await openBoard(page);
    const data = report().member[0];
    const hamburg = (data.regions ?? []).find((r: any) => String(r.id) === '2')?.name;
    const sa = (data.admins ?? []).find((a: any) => a.id === 167);
    console.log(`  region 2 = ${hamburg}; admin 167 = ${JSON.stringify(sa)}`);
    const sec = page.getByTestId(SECTION);
    const { header } = tableRows(await sec.innerText());
    console.log(`  header with the seeded selection: ${header.join(' | ')}`);
    const regionCols = header.slice(4, header.indexOf('Ausstehende Folge-VOs'));
    const adminCols = header.slice(header.indexOf('Kritische Folge-VOs') + 1);
    expect(regionCols, 'only the remembered region').toEqual([hamburg]);
    expect(adminCols, 'only the remembered admin').toEqual(['SA Jhen']);

    // A new selection: add "Berlin / Brandenburg" through the region dropdown and press "Fertig".
    // With one region chosen the trigger reads that region's name (the first "Hamburg" leaf, above the table).
    await sec.getByText(hamburg, { exact: true }).first().click({ timeout: 15_000 });
    await page.getByText('Berlin / Brandenburg', { exact: true }).last().click({ timeout: 15_000 });
    await page.getByText('Fertig', { exact: true }).last().click({ timeout: 15_000 });
    await expect.poll(async () => page.evaluate((k) => localStorage.getItem(k), REGION_KEY), { timeout: 20_000 }).not.toBe(JSON.stringify(['2']));
    const stored = JSON.parse((await page.evaluate((k) => localStorage.getItem(k), REGION_KEY))!);
    console.log(`  stored region selection after the change: ${JSON.stringify(stored)}`);
    expect(new Set(stored)).toEqual(new Set(['2', '6']));

    // Leave to Berichte and come back: still applied.
    await page.getByText('Berichte', { exact: true }).first().click({ timeout: 15_000 });
    await page.waitForURL(/\/reports/, { timeout: 60_000 });
    await openBoard(page, false);
    const back = tableRows(await page.getByTestId(SECTION).innerText()).header;
    const backRegions = back.slice(4, back.indexOf('Ausstehende Folge-VOs'));
    console.log(`  after Berichte and back: ${backRegions.join(' | ')}`);
    expect(new Set(backRegions)).toEqual(new Set([hamburg, 'Berlin / Brandenburg']));
    await page.evaluate(([r, a]) => { localStorage.removeItem(r); localStorage.removeItem(a); }, [REGION_KEY, ADMIN_KEY]);
  });

  test('AC4 — the header Gesellschaft narrows the Duplikat list and leaves the report untouched', {
    tag: ['@SuperAdmin', '@CrmReportBoard4048', '@ReadOnly'],
  }, async ({ page }) => {
    await page.addInitScript(([r, a]) => { localStorage.removeItem(r); localStorage.removeItem(a); }, [REGION_KEY, ADMIN_KEY]);
    const { reportRequests, worklistRequests } = await openBoard(page);
    const sec = page.getByTestId(SECTION);
    const before = await sec.innerText();
    const r0 = reportRequests.length; const w0 = worklistRequests.length;
    await new FlowBoardsPage(page).selectGesellschaft('Curano Hamburg GmbH');
    await expect.poll(() => worklistRequests.slice(w0).some((u) => /[?&]entity=\d+/.test(u)), { timeout: 60_000, message: 'the list re-reads for the Gesellschaft' }).toBe(true);
    await page.waitForTimeout(5_000);
    const after = await sec.innerText();
    console.log(`  list reads after the pick: ${worklistRequests.slice(w0).join(' ; ')}`);
    console.log(`  report reads after the pick: ${reportRequests.length - r0}; section text unchanged: ${after === before}`);
    expect(reportRequests.slice(r0).filter((u) => /entity=/.test(u)), 'the report is never asked for a Gesellschaft').toEqual([]);
    expect(after, 'the report reads the same').toBe(before);
    expect(after).toContain('Unabhängig von der Gesellschaft');
  });

  test('AC5 + AC3 — Berichte has no tab bar for a Super Admin or an Admin; an Admin gets no board and 403 on the report', {
    tag: ['@SuperAdmin', '@CrmReportBoard4048', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(420_000);
    const rq = await pwRequest.newContext();
    try {
      for (const [who, cred] of [['Super Admin', STAGING_CREDENTIALS.superadmin], ['Admin', STAGING_CREDENTIALS.admin]] as const) {
        const ctx = await signedIn(browser, rq, cred);
        const page = await ctx.newPage();
        const reportReads: string[] = [];
        page.on('request', (r) => { if (r.url().includes('/crm-activity-report')) reportReads.push(r.url()); });
        try {
          await page.goto('/reports', { waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(4_000);
          if (!page.url().includes('/reports')) await page.goto('/reports', { waitUntil: 'domcontentloaded' });
          await expect(page.getByText('Therapieform', { exact: false }).first()).toBeVisible({ timeout: 90_000 });
          await page.waitForTimeout(4_000);
          const t = await page.evaluate(() => document.body.innerText);
          console.log(`  ${who} /reports: CRM tab ${t.includes('CRM-Aktivitätsbericht')}; report reads ${reportReads.length}`);
          expect(t.includes('CRM-Aktivitätsbericht'), `${who}: no CRM tab`).toBe(false);
          expect(reportReads, `${who}: no report request`).toEqual([]);
          if (who === 'Admin') {
            await page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(8_000);
            const b = await page.evaluate(() => document.body.innerText);
            console.log(`  Admin /flow-boards → ${page.url()}; board tab shown ${/Ärzte-Management/.test(b)}; report section ${await page.getByTestId(SECTION).count()}`);
            expect(await page.getByTestId(SECTION).count()).toBe(0);
            expect(b.includes('Duplikat-Anforderungen'), 'Admin: no board').toBe(false);
          }
        } finally { await ctx.close(); }
      }
      // The API side of AC3 for the regular Admin.
      const login = await rq.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.admin.email, password: STAGING_CREDENTIALS.admin.password } });
      const H = { Authorization: `Bearer ${(await login.json()).token}` };
      const rep = await rq.get(`${API}/crm-activity-report?startDate=2026-10-01&endDate=2026-10-31`, { headers: H });
      const wl = await rq.get(`${API}/kpis/duplikat/worklist`, { headers: H });
      console.log(`  Admin API: report ${rep.status()}, Duplikat list ${wl.status()}`);
      expect(rep.status()).toBe(403);
      expect(wl.status()).toBe(403);
    } finally { await rq.dispose(); }
  });
});
