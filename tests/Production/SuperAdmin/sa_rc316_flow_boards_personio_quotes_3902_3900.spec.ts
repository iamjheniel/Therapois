import { test, expect, type APIRequestContext, type Browser, type Page } from '../../fixtures/session';
import { DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';
import { FlowBoardsPage } from '../../../Pages/superadmin/sa.flow-boards.page';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — #3902 ("Keine Personio-Daten" instead of 0,0 % when a period has no Personio hours)
 * and #3900 (Krankenquote / Urlaubsquote / Fehlquote measured against the target hours WITHOUT long leave).
 * Verified on staging first (`tests/Staging/SuperAdmin/sa_flow_boards_personio_quotes.spec.ts`).
 *
 * STRICTLY READ-ONLY: API calls are GETs plus `/auth`; the boards are opened on a chosen month by seeding
 * their own sessionStorage filter state (#3761). Every browser context answers any non-GET API request in
 * the browser and the screen tests fail if one was attempted. The download (#3902 AC4) is a POST and is not
 * sent: this account is not on the download allowlist anyway (`canDownloadManagementData: false`).
 *
 * Production periods (measured 2026-10-20):
 *   - Januar 2025: NO Personio hours (Personio data starts later) but €97,943 treated revenue — #3902's case
 *     on real data; November 2026 is the same shape (€203.96 treated, 0 Personio minutes).
 *   - Oktober 2026: Personio hours on the board; therapist rows with Personio hours and NO treatment (real 0)
 *     and rows with treatment and no Personio hours (no data).
 *   - Mai / Sep / Okt 2026: months with Mutterschutz, Elternzeit and Unbezahlter Urlaub — #3900.
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const LONG_LEAVE = ['Mutterschutz', 'Elternzeit', 'Unbezahlter Urlaub'];
const NO_PERSONIO = { from: '2025-01-01', to: '2025-01-31', anchor: '2025-01-15', label: 'Januar 2025', tip: /^(Jan\.?|Januar)[^:]{0,10}: \S/, next: ['2025-02-01', '2025-02-28'] as [string, string] };
const NO_PERSONIO_2 = { from: '2026-11-01', to: '2026-11-30' };
const REAL_ZERO = { from: '2026-10-01', to: '2026-10-31', anchor: '2026-10-15', label: 'Oktober 2026' };
const KEINE = 'Keine Personio-Daten';

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  expect(token, 'logged in').toBeTruthy();
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' };
  const raw = async (path: string) => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: H, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      return r!;
    }
  };
  const get = async (path: string): Promise<any> => { const r = await raw(path); expect(r.status(), `GET ${path}`).toBe(200); return r.json(); };
  const rows = (b: any): any[] => (Array.isArray(b) ? b : b.member ?? []);
  const kpi = async (from: string, to: string, cf?: string, ct?: string) =>
    (await get(`/kpis/management?from=${from}&to=${to}${cf ? `&compareFrom=${cf}&compareTo=${ct}` : ''}`)).member[0];
  const workingHours = async (from: string, to: string) => rows(await get(`/kpis/management/working-hours?from=${from}&to=${to}`));
  // TRAP: `/absence-days` IGNORES `date[after]` / `date[before]` and answers the whole table, so the
  // window is applied here. Read once and shared.
  let allAbsences: any[] | null = null;
  const absences = async (from: string, to: string) => {
    if (!allAbsences) {
      allAbsences = [];
      for (let p = 1; ; p++) {
        const m = rows(await get(`/absence-days?itemsPerPage=500&page=${p}`));
        allAbsences.push(...m);
        if (m.length < 500) break;
      }
    }
    return allAbsences.filter((x) => x.date.slice(0, 10) >= from && x.date.slice(0, 10) <= to);
  };
  return { get, raw, kpi, workingHours, absences, token, H };
}
const userId = (x: any) => Number(String(x?.['@id'] ?? x).match(/(\d+)$/)?.[1]);
const isWeekday = (d: string) => { const w = new Date(`${d.slice(0, 10)}T12:00:00Z`).getUTCDay(); return w >= 1 && w <= 5; };
const weekdaysIn = (from: string, to: string) => {
  let n = 0;
  for (let d = new Date(`${from}T12:00:00Z`); d <= new Date(`${to}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) if (isWeekday(d.toISOString())) n++;
  return n;
};
const close = (a: number | null | undefined, b: number | null | undefined, eps = 1e-6) =>
  (a == null && b == null) || (a != null && b != null && Math.abs(a - b) <= eps);

/**
 * A fresh browser signed in as the Super Admin on Flow Boards, `board` open on the month around `anchor`
 * (the board's own session state). Every non-GET API request is answered in the browser and recorded.
 */
async function openBoardOn(browser: Browser, board: 'management' | 'therapeutenOrga', anchor: string, width = 1920, height = 1200) {
  const ctx = await browser.newContext({ viewport: { width, height }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || /\/(auth|token\/refresh)$/.test(new URL(r.url()).pathname)) return route.continue();
    blocked.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  const slice = { ...DEFAULT_SLICE, level: 'monat', periodAnchor: anchor };
  await page.addInitScript((e: Record<string, string>) => { try { for (const [k, v] of Object.entries(e)) sessionStorage.setItem(k, v); } catch { /* noop */ } }, {
    'flowBoards.selectedTab': JSON.stringify(board),
    'flowBoards.filtersByTab': JSON.stringify({ management: slice, therapeutenOrga: slice, adminPerformance: { ...DEFAULT_SLICE, periodAnchor: anchor } }),
  });
  let refresh = '';
  for (let i = 0; i < 6 && !refresh; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (r?.ok) refresh = (await r.json()).refresh_token; else await new Promise((z) => setTimeout(z, 15_000));
  }
  await seedRefreshToken(page, refresh, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  await page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('kpi-efficiency').first()).toBeVisible({ timeout: 240_000 });
  const boards = new FlowBoardsPage(page);
  return { page, boards, blocked, close: async () => { await page.goto('about:blank').catch(() => {}); await ctx.close(); } };
}
/**
 * The text of the card whose value carries `testId`: the nearest ancestor that also holds the card's
 * "Ziel" line (each live card shows its label, its value, an optional arrow and its target).
 */
async function cardText(page: Page, testId: string) {
  return page.getByTestId(testId).first().evaluate((el) => {
    let card: HTMLElement | null = el as HTMLElement;
    while (card && !/Ziel/.test(card.innerText ?? '')) card = card.parentElement;
    return (card?.innerText ?? '').replace(/\s+/g, ' ').trim();
  });
}

// ════════════════════════════════════ #3902 ════════════════════════════════════

test.describe('RC 3.16 on production — #3902 — no Personio hours reads "Keine Personio-Daten", never 0,0 %', () => {
  test('API — a period without Personio hours has no efficiency and no €/hour, on every source; a period with them still has numbers', {
    tag: ['@SuperAdmin', '@ProdNoPersonioData', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const nov = await a.kpi(NO_PERSONIO.from, NO_PERSONIO.to, NO_PERSONIO.next[0], NO_PERSONIO.next[1]);
    console.log(`  ${NO_PERSONIO.label}: personioMinutes ${nov.personioMinutes}, treatedRevenue ${nov.treatedRevenue}, efficiency ${nov.efficiency}, revenuePerHour ${nov.revenuePerHour}`);
    expect(nov.personioMinutes, 'the fixture has no Personio hours').toBe(0);
    expect(nov.treatedRevenue, '…but it does have treated revenue, so a 0 would be a fabricated result').toBeGreaterThan(0);
    expect(nov.efficiency ?? null, 'Effizienz card: no number').toBeNull();
    expect(nov.revenuePerHour ?? null, 'Umsatz / Stunde card: no number').toBeNull();
    expect(nov.efficiencyTrend ?? null, 'AC3: no arrow').toBeNull();
    expect(nov.revenuePerHourTrend ?? null, 'AC3: no arrow').toBeNull();
    expect(nov.treatedRevenueTrend, 'control: a card WITH a value still gets its arrow').not.toBeNull();

    const rows = await a.workingHours(NO_PERSONIO.from, NO_PERSONIO.to);
    const withNumbers = rows.filter((r) => r.efficiency != null || r.revenuePerHour != null);
    console.log(`  Übersicht/Detail rows: ${rows.length}, carrying an efficiency or €/hour: ${withNumbers.length}`);
    expect(withNumbers, 'table rows: no efficiency or €/hour anywhere').toEqual([]);

    const trend = await a.get(`/kpis/management/orga-trend?level=monat&to=${NO_PERSONIO.to}`);
    const last = trend.member.at(-1);
    expect(last.periodStart, 'the chart\'s last period is the month').toBe(NO_PERSONIO.from);
    expect(last.gesamt.efficiency ?? null, 'chart: no point for the month').toBeNull();
    const nov26 = await a.kpi(NO_PERSONIO_2.from, NO_PERSONIO_2.to);
    console.log(`  November 2026 too: personioMinutes ${nov26.personioMinutes}, treatedRevenue ${nov26.treatedRevenue}, efficiency ${nov26.efficiency}`);
    expect(nov26.personioMinutes).toBe(0);
    expect(nov26.efficiency ?? null).toBeNull();
    expect(last.teams.filter((t: any) => t.efficiency != null), 'chart: no team point either').toEqual([]);

    const oct = await a.kpi(NO_PERSONIO.next[0], NO_PERSONIO.next[1]);
    console.log(`  control ${NO_PERSONIO.next[0].slice(0, 7)}: personioMinutes ${oct.personioMinutes}, efficiency ${oct.efficiency}, revenuePerHour ${oct.revenuePerHour}`);
    // AC3's other half: a current period WITH a number compared against one WITHOUT gets no arrow either.
    const ctl = await a.kpi('2026-10-01', '2026-10-31');
    expect(ctl.personioMinutes).toBeGreaterThan(0);
    expect(ctl.efficiency, 'control: with Personio hours there is a number').not.toBeNull();
    const octVsNov = await a.kpi('2026-10-01', '2026-10-31', NO_PERSONIO_2.from, NO_PERSONIO_2.to);
    console.log(`  October 2026 against November 2026: efficiencyTrend ${octVsNov.efficiencyTrend}, revenuePerHourTrend ${octVsNov.revenuePerHourTrend}, treatedRevenueTrend ${octVsNov.treatedRevenueTrend}`);
    expect(octVsNov.efficiencyTrend ?? null, 'AC3: previous period without Personio hours → no arrow').toBeNull();
    expect(octVsNov.revenuePerHourTrend ?? null).toBeNull();
    expect(octVsNov.treatedRevenueTrend, 'control').not.toBeNull();
  });

  test('AC2 — a real 0 stays 0: a therapist row with Personio hours and no treatment time reads 0; one with treatment and no Personio hours reads no data', {
    tag: ['@SuperAdmin', '@ProdNoPersonioData', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const rows = await a.workingHours(REAL_ZERO.from, REAL_ZERO.to);
    const zero = rows.filter((r) => r.personioMinutes > 0 && !r.treatmentMinutes);
    const noData = rows.filter((r) => !r.personioMinutes && (r.treatmentMinutes ?? 0) > 0);
    const normal = rows.filter((r) => r.personioMinutes > 0 && r.treatmentMinutes > 0);
    console.log(`  ${REAL_ZERO.label}: ${rows.length} rows — Personio, no treatment ${zero.length} (efficiency ${JSON.stringify(zero.map((r) => r.efficiency))}); treatment, no Personio ${noData.length} (efficiency ${JSON.stringify([...new Set(noData.map((r) => r.efficiency ?? null))])}); both ${normal.length}`);
    expect(zero.length, 'a real-0 row exists').toBeGreaterThan(0);
    for (const r of zero) { expect(r.efficiency, `t${r.therapistId}: a real 0`).toBe(0); expect(r.revenuePerHour, `t${r.therapistId}: €/h a real 0`).toBe(0); }
    expect(noData.length).toBeGreaterThan(0);
    for (const r of noData) { expect(r.efficiency ?? null, `t${r.therapistId}: no data`).toBeNull(); expect(r.revenuePerHour ?? null).toBeNull(); }
    for (const r of normal) expect(r.efficiency, `t${r.therapistId}: a number`).not.toBeNull();
  });

  test('AC4 — the download: this account is not allowed to download (read from /me; no POST is sent on production)', {
    tag: ['@SuperAdmin', '@ProdNoPersonioData', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    const me = await a.get('/me');
    console.log(`  canDownloadManagementData ${me.canDownloadManagementData}`);
    test.skip(me.canDownloadManagementData !== true, 'sa.jhen is not on the Management download allowlist — AC4 needs an allowlisted account');
  });

  test('Screen — Januar 2025 on both boards: the cards, both tables say "Keine Personio-Daten"; no arrow', {
    tag: ['@SuperAdmin', '@ProdNoPersonioData', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const s = await openBoardOn(browser, 'management', NO_PERSONIO.anchor);
    const page = s.page;
    // Management cards.
    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(KEINE, { timeout: 120_000 });
    await expect(page.getByTestId('kpi-revenuePerHour').first()).toHaveText(KEINE);
    const effCard = await cardText(page, 'kpi-efficiency');
    const rphCard = await cardText(page, 'kpi-revenuePerHour');
    console.log(`  Management cards: "${effCard}" | "${rphCard}"`);
    for (const c of [effCard, rphCard]) { expect(c).not.toMatch(/[↑↓]/); expect(c).not.toMatch(/0,0 ?%|0,00 ?€/); }
    // Management "Detail" table: every efficiency / €/Stunde cell is the labelled dash.
    await expect.poll(() => page.locator(`[aria-label="${KEINE}"]`).count(), { timeout: 120_000, message: 'Detail table dashes' }).toBeGreaterThan(0);
    const mgmtDashes = await page.locator(`[aria-label="${KEINE}"]`).count();
    console.log(`  Management: ${mgmtDashes} cells labelled "${KEINE}"`);

    // Therapeuten-Orga board.
    await s.boards.openTab('Therapeuten-Orga');
    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(KEINE, { timeout: 120_000 });
    const orgaCard = await cardText(page, 'kpi-efficiency');
    console.log(`  Therapeuten-Orga card: "${orgaCard}"`);
    expect(orgaCard).not.toMatch(/[↑↓]/);
    await expect.poll(() => page.locator('[data-testid^="working-hours-efficiency-"]').count(), { timeout: 180_000, message: 'Übersicht efficiency cells' }).toBeGreaterThan(0);
    const effCells = page.locator('[data-testid^="working-hours-efficiency-"]');
    const n = await effCells.count();
    const labelled = await page.locator(`[data-testid^="working-hours-efficiency-"][aria-label="${KEINE}"]`).count();
    const texts = [...new Set(await effCells.allInnerTexts())];
    console.log(`  Übersicht (Operativ): ${n} Effizienz cells, ${labelled} labelled "${KEINE}", texts ${JSON.stringify(texts)}`);
    expect(labelled, 'every Effizienz cell is the labelled dash').toBe(n);
    // Details view: the €/Stunde column too.
    await page.getByText('Details', { exact: true }).first().click({ timeout: 15_000 });
    await expect.poll(() => page.locator('[data-testid^="working-hours-revenuePerHour-"]').count(), { timeout: 60_000 }).toBeGreaterThan(0);
    const rph = await page.locator('[data-testid^="working-hours-revenuePerHour-"]').count();
    const rphLabelled = await page.locator(`[data-testid^="working-hours-revenuePerHour-"][aria-label="${KEINE}"]`).count();
    console.log(`  Übersicht (Details): ${rph} €/Stunde cells, ${rphLabelled} labelled`);
    expect(rphLabelled).toBe(rph);
    expect(s.blocked, 'no write was attempted').toEqual([]);
    await s.close();
  });

  test('Screen — the "Verlauf nach Gruppe" chart: hovering Januar 2025 reads "Keine Personio-Daten" (Management €/Stunde, Orga Effizienz)', {
    tag: ['@SuperAdmin', '@ProdNoPersonioData', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const s = await openBoardOn(browser, 'management', NO_PERSONIO.anchor);
    const page = s.page;
    /** Hovers across the right end of the chart under "Verlauf nach Gruppe" until a tooltip names November. */
    const hoverMonth = async (): Promise<string | null> => {
      const heading = page.getByText('Verlauf nach Gruppe', { exact: true }).first();
      await heading.scrollIntoViewIfNeeded();
      // The chart is an SVG (echarts' svg renderer) drawn below its heading once its data has loaded.
      const chartIndex = () => page.locator('svg').evaluateAll((els, headY) => {
        const c = els.map((e, i) => ({ i, r: e.getBoundingClientRect() }))
          .filter(({ r }) => r.width > 400 && r.height > 150 && r.y > headY)
          .sort((a, b) => a.r.y - b.r.y);
        return c.length ? c[0].i : -1;
      }, 0).then(async (i) => {
        const hy = (await heading.boundingBox())!.y;
        const idx = await page.locator('svg').evaluateAll((els, y) => {
          const c = els.map((e, j) => ({ j, r: e.getBoundingClientRect() })).filter(({ r }) => r.width > 400 && r.height > 150 && r.y > y).sort((a, b) => a.r.y - b.r.y);
          return c.length ? c[0].j : -1;
        }, hy);
        void i; return idx;
      });
      await expect.poll(chartIndex, { timeout: 240_000, message: 'the chart drew' }).toBeGreaterThanOrEqual(0);
      const chart = page.locator('svg').nth(await chartIndex());
      await chart.scrollIntoViewIfNeeded();
      await page.mouse.wheel(0, 250);
      await page.waitForTimeout(800);
      const b = (await chart.boundingBox())!;
      const texts = () => page.evaluate(() => [...document.querySelectorAll('body *')]
        .filter((e) => e.childElementCount === 0).map((e) => (e.textContent || '').trim()).filter(Boolean));
      const before = new Set(await texts());
      for (const fx of [0.92, 0.9, 0.88, 0.94, 0.86, 0.96, 0.84]) {
        await page.mouse.move(b.x + b.width * fx, b.y + b.height * 0.5, { steps: 4 });
        await page.waitForTimeout(800);
        const now = await texts();
        const tip = now.find((t) => NO_PERSONIO.tip.test(t)) ?? null;
        if (tip) return tip;
        const fresh = now.filter((t) => !before.has(t));
        if (fresh.length) console.log(`    hover at ${fx}: new text ${JSON.stringify(fresh.slice(0, 6))}`);
      }
      return null;
    };

    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(KEINE, { timeout: 120_000 });
    await page.getByText('€/Stunde', { exact: true }).first().click({ timeout: 15_000 });
    await page.waitForTimeout(3_000);
    const mgmt = await hoverMonth();
    console.log(`  Management chart (€/Stunde), month tooltip: ${JSON.stringify(mgmt)}`);
    expect(mgmt, 'Management €/Stunde: the month\'s hover label').toContain(KEINE);

    await s.boards.openTab('Therapeuten-Orga');
    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(KEINE, { timeout: 120_000 });
    await page.waitForTimeout(3_000);
    const orga = await hoverMonth();
    console.log(`  Therapeuten-Orga chart (Effizienz), month tooltip: ${JSON.stringify(orga)}`);
    expect(orga, 'Orga Effizienz: the month\'s hover label').toContain(KEINE);
    expect(s.blocked, 'no write was attempted').toEqual([]);
    await s.close();
  });

  test('Screen AC2 — Oktober 2026 (Personio hours): the Effizienz card shows a number, not "Keine Personio-Daten"', {
    tag: ['@SuperAdmin', '@ProdNoPersonioData', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const s = await openBoardOn(browser, 'management', REAL_ZERO.anchor);
    await expect(s.page.getByTestId('kpi-efficiency').first()).toHaveText(/^\d+,\d\s?%$/, { timeout: 120_000 });
    console.log(`  ${REAL_ZERO.label} Effizienz card: "${await cardText(s.page, 'kpi-efficiency')}"`);
    expect(s.blocked).toEqual([]);
    await s.close();
  });
});

// ════════════════════════════════════ #3900 ════════════════════════════════════

test.describe('RC 3.16 on production — #3900 — absence rates are measured against the target hours without long leave', () => {
  const MONTHS: [string, string][] = [['2026-05-01', '2026-05-31'], ['2026-09-01', '2026-09-30'], ['2026-10-01', '2026-10-31']];

  test('AC1/AC2 — every therapist row: the rate denominator is Soll minus the long-leave weekdays, re-derived from /absence-days', {
    tag: ['@SuperAdmin', '@ProdAbsenceRateLongLeave', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const a = await api(request);
    let discriminating = 0; let fullLongLeave = 0; let childcareOnly = 0; let halfDays = 0; let checked = 0;
    const wrong: string[] = [];
    for (const [from, to] of MONTHS) {
      const rows = await a.workingHours(from, to);
      const abs = await a.absences(from, to);
      const workdays = weekdaysIn(from, to);
      for (const r of rows) {
        if (r.sollMinutes == null || r.contractualWeeklyHours == null) continue;
        checked++;
        const daily = (r.contractualWeeklyHours / 5) * 60;
        const mine = abs.filter((x) => userId(x.user) === r.therapistId && isWeekday(x.date));
        const long = mine.filter((x) => LONG_LEAVE.includes(x.absenceType?.name));
        const w = long.reduce((s, x) => s + (x.dayPortion === 'FULL' ? 1 : 0.5), 0);
        halfDays += long.filter((x) => x.dayPortion !== 'FULL').length;
        const expectedQ = w > 0 ? Math.max(0, workdays - w) * daily : r.sollMinutes;
        const expKrank = expectedQ > 0 ? r.krankMinutes / expectedQ : null;
        const expUrlaub = expectedQ > 0 ? r.urlaubMinutes / expectedQ : null;
        const expFehl = expectedQ > 0 ? (r.krankMinutes + r.urlaubMinutes) / expectedQ : null;
        if (w > 0) discriminating++;
        if (w > 0 && expectedQ === 0) fullLongLeave++;
        if (!w && mine.some((x) => x.absenceType?.name === 'Kinderbetreuung ohne LfZ')) childcareOnly++;
        const ok = Math.abs((r.quoteSollMinutes ?? 0) - expectedQ) < 1
          && close(r.krankQuote, expKrank) && close(r.urlaubQuote, expUrlaub) && close(r.fehlQuote, expFehl);
        if (!ok) wrong.push(`${from.slice(0, 7)} t${r.therapistId}: soll ${r.sollMinutes}, served quoteSoll ${r.quoteSollMinutes} vs ${expectedQ} (long-leave weekdays ${w}); krank ${r.krankQuote} vs ${expKrank}`);
        if (w > 0) console.log(`    ${from.slice(0, 7)} t${r.therapistId}: Soll ${r.sollMinutes} → rate base ${r.quoteSollMinutes} (${w} long-leave weekdays: ${[...new Set(long.map((x) => x.absenceType.name))].join('/')}), Krank % ${r.krankQuote == null ? '— (no base)' : (r.krankQuote * 100).toFixed(1)}`);
      }
    }
    console.log(`  ${checked} therapist-months checked; ${discriminating} with long leave (${fullLongLeave} with no workable day left); ${childcareOnly} with only "Kinderbetreuung ohne LfZ"; long-leave half days ${halfDays}; mismatches ${wrong.length}`);
    for (const w of wrong.slice(0, 15)) console.log(`    ✘ ${w}`);
    expect(discriminating, 'the months hold long leave, so the check can fail').toBeGreaterThan(5);
    expect(fullLongLeave, 'AC2 last row is exercised (all days on long leave → no rate)').toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });

  test('AC3/AC4 — the board totals add up members and divide once; the Management tiles equal that, and differ from the old full-Soll rate', {
    tag: ['@SuperAdmin', '@ProdAbsenceRateLongLeave', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    for (const [from, to] of MONTHS) {
      const k = await a.kpi(from, to);
      const rows = await a.workingHours(from, to);
      const S = (f: string) => rows.reduce((s, r) => s + (r[f] ?? 0), 0);
      const newK = S('krankMinutes') / S('quoteSollMinutes');
      const newU = S('urlaubMinutes') / S('quoteSollMinutes');
      const oldK = S('krankMinutes') / S('sollMinutes');
      console.log(`  ${from.slice(0, 7)}: Krankenquote ${(k.krankenquote * 100).toFixed(2)} % (Σ members ÷ Σ base ${(newK * 100).toFixed(2)} %, old full-Soll rule ${(oldK * 100).toFixed(2)} %); Urlaubsquote ${(k.urlaubsquote * 100).toFixed(2)} %; Fehlquote ${(k.fehlquote * 100).toFixed(2)} %; Soll gesamt ${k.sollMinutes} = Σ rows ${S('sollMinutes')}`);
      expect(close(k.krankenquote, newK, 1e-9), 'Krankenquote = Σ sick ÷ Σ target without long leave').toBe(true);
      expect(close(k.urlaubsquote, newU, 1e-9), 'Urlaubsquote likewise').toBe(true);
      expect(close(k.fehlquote, k.krankenquote + k.urlaubsquote, 1e-9), 'AC5: Fehlquote = Krank + Urlaub').toBe(true);
      expect(k.krankenquote, 'the new denominator actually changes the figure').not.toBeCloseTo(oldK, 6);
      expect(k.sollMinutes, 'AC6: "Soll gesamt" keeps the full target hours').toBe(S('sollMinutes'));
    }
    // The chart (orga-trend) carries the same figure for a month.
    const trend = await a.get('/kpis/management/orga-trend?level=monat&to=2026-09-30');
    const sep = trend.member.find((m: any) => m.periodStart === '2026-09-01');
    const k = await a.kpi('2026-09-01', '2026-09-30');
    console.log(`  chart Sep 2026: Krankenquote ${sep?.gesamt?.krankenquote}, Fehlquote ${sep?.gesamt?.fehlquote} (cards ${k.krankenquote}, ${k.fehlquote})`);
    expect(close(sep.gesamt.krankenquote, k.krankenquote, 1e-6), 'chart = cards').toBe(true);
  });

  test('AC4/AC5 on screen — October 2026: Orga card = Management tile; every team row\'s Fehl % = Krank % + Urlaub %', {
    tag: ['@SuperAdmin', '@ProdAbsenceRateLongLeave', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const s = await openBoardOn(browser, 'therapeutenOrga', '2026-10-15', 2400, 1400);
    const page = s.page;
    const pct = (t: string | null) => (t == null ? null : Number(t.replace(/[^\d,-]/g, '').replace(',', '.')));
    const orgaK = await s.boards.valueUnder('Krankenquote');
    await page.getByText('Details', { exact: true }).first().click({ timeout: 15_000 });
    await expect.poll(() => page.locator('[data-testid^="working-hours-fehl-g"]').count(), { timeout: 180_000, message: 'team rows in Details' }).toBeGreaterThan(0);
    const keys = await page.locator('[data-testid^="working-hours-fehl-g"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')!.replace('working-hours-fehl-', '')));
    const bad: string[] = [];
    for (const key of keys) {
      const [k, u, f] = await Promise.all(['krank', 'urlaub', 'fehl'].map((c) => page.getByTestId(`working-hours-${c}-${key}`).first().innerText()));
      const [kn, un, fn] = [pct(k), pct(u), pct(f)];
      if (kn == null || un == null || fn == null || Number.isNaN(kn) || Number.isNaN(un) || Number.isNaN(fn)) continue;
      if (Math.abs(kn + un - fn) > 0.15) bad.push(`${key}: ${k} + ${u} ≠ ${f}`);
    }
    console.log(`  ${keys.length} team rows; Fehl % ≠ Krank % + Urlaub % on ${bad.length}`);
    for (const b of bad) console.log(`    ✘ ${b}`);
    expect(bad, 'AC5: team Fehl % = Krank % + Urlaub %').toEqual([]);

    await s.boards.openTab('Management');
    await expect(page.getByTestId('kpi-efficiency').first()).toBeVisible({ timeout: 120_000 });
    const mgmtK = await s.boards.valueUnder('Krankenquote');
    console.log(`  Krankenquote: Therapeuten-Orga card "${orgaK}", Management tile "${mgmtK}"`);
    expect(pct(mgmtK), 'AC4: both boards show the same Krankenquote').toBe(pct(orgaK));
    expect(s.blocked, 'no write was attempted').toEqual([]);
    await s.close();
  });
});
