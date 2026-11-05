import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';
import { FlowBoardsSessionStatePage, DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';

/**
 * RC 3.16 #3902 ("Keine Personio-Daten" instead of 0,0 % when a period has no Personio hours) and
 * #3900 (Krankenquote / Urlaubsquote / Fehlquote measured against the target hours WITHOUT long leave),
 * shipped together in commit `e539ae18657` on `release/3.16.0` ("Ref #3900 / Ref #3902").
 *
 * READ-ONLY: every request a GET; the boards are opened on a chosen period by seeding their own
 * sessionStorage filter state (#3761), never by writing anything.
 *
 * Periods used, each measured on staging:
 *   - November 2026: NO Personio hours (0 Personio minutes) but €203.96 treated revenue — #3902's case.
 *   - June 2024:     Personio hours, NO treatment minutes — #3902 AC2's "real 0".
 *   - Sep / Oct / May 2026: months with "Mutterschutz", "Elternzeit" and "Unbezahlter Urlaub" — #3900.
 *
 * #3900's oracle is independent of the code under test: the long-leave weekdays are counted from
 * `/absence-days` (type names, half days as 0.5) and the expected rate denominator is
 * Soll − those weekdays × the therapist's daily minutes.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const LONG_LEAVE = ['Mutterschutz', 'Elternzeit', 'Unbezahlter Urlaub'];
const NO_PERSONIO = { from: '2026-11-01', to: '2026-11-30', anchor: '2026-11-15', label: 'November 2026' };
const REAL_ZERO = { from: '2024-06-01', to: '2024-06-30', anchor: '2024-06-15', label: 'Juni 2024' };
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

/** Opens Flow Boards on `board` for the month around `anchor`, through the board's own session state. */
async function openBoardOn(page: Page, board: 'management' | 'therapeutenOrga', anchor: string) {
  const s = new FlowBoardsSessionStatePage(page);
  await s.seedSession();
  const slice = { ...DEFAULT_SLICE, level: 'monat', periodAnchor: anchor };
  await s.seedStorage({
    'flowBoards.selectedTab': JSON.stringify(board),
    'flowBoards.filtersByTab': JSON.stringify({ management: slice, therapeutenOrga: slice, adminPerformance: { ...DEFAULT_SLICE, periodAnchor: anchor } }),
  });
  await s.open();
  await expect(page.getByTestId('kpi-efficiency').first()).toBeVisible({ timeout: 180_000 });
  return s;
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

test.describe('#3902 — no Personio hours reads "Keine Personio-Daten", never 0,0 %', () => {
  test('API — a period without Personio hours has no efficiency and no €/hour, on every source; a period with them still has numbers', {
    tag: ['@SuperAdmin', '@NoPersonioData', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const nov = await a.kpi(NO_PERSONIO.from, NO_PERSONIO.to, '2026-10-01', '2026-10-31');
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
    expect(last.periodStart, 'the chart\'s last period is November').toBe(NO_PERSONIO.from);
    expect(last.gesamt.efficiency ?? null, 'chart: no point for November').toBeNull();
    expect(last.teams.filter((t: any) => t.efficiency != null), 'chart: no team point either').toEqual([]);

    const oct = await a.kpi('2026-10-01', '2026-10-31');
    console.log(`  control October 2026: personioMinutes ${oct.personioMinutes}, efficiency ${oct.efficiency}, revenuePerHour ${oct.revenuePerHour}`);
    expect(oct.personioMinutes).toBeGreaterThan(0);
    expect(oct.efficiency, 'control: with Personio hours there is a number').not.toBeNull();
    // AC3's other half: a current period WITH a number compared against one WITHOUT gets no arrow either.
    const octVsNov = await a.kpi('2026-10-01', '2026-10-31', NO_PERSONIO.from, NO_PERSONIO.to);
    console.log(`  October against November: efficiencyTrend ${octVsNov.efficiencyTrend}, revenuePerHourTrend ${octVsNov.revenuePerHourTrend}, treatedRevenueTrend ${octVsNov.treatedRevenueTrend}`);
    expect(octVsNov.efficiencyTrend ?? null, 'AC3: previous period without Personio hours → no arrow').toBeNull();
    expect(octVsNov.revenuePerHourTrend ?? null).toBeNull();
    expect(octVsNov.treatedRevenueTrend, 'control').not.toBeNull();
  });

  test('AC2 — a real 0 stays 0: Personio hours with no treatment time read 0, not "no data"', {
    tag: ['@SuperAdmin', '@NoPersonioData', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const jun = await a.kpi(REAL_ZERO.from, REAL_ZERO.to);
    console.log(`  ${REAL_ZERO.label}: personioMinutes ${jun.personioMinutes}, treatmentMinutes ${jun.treatmentMinutes}, efficiency ${jun.efficiency}, revenuePerHour ${jun.revenuePerHour}`);
    expect(jun.personioMinutes).toBeGreaterThan(0);
    expect(jun.treatmentMinutes).toBe(0);
    expect(jun.efficiency, 'Effizienz is a real 0').toBe(0);
    expect(jun.revenuePerHour, 'Umsatz / Stunde is a real 0').toBe(0);

    // The ticket's own week: KW 40 (28 Sep – 4 Oct 2026), groups Dana Blanton and Lea Schlaudraff.
    const rows = await a.workingHours('2026-09-28', '2026-10-04');
    for (const team of ['Dana Blanton', 'Lea Schlaudraff']) {
      const members = rows.filter((r) => r.teamName === team);
      const personio = members.reduce((s, r) => s + (r.personioMinutes ?? 0), 0);
      const treat = members.reduce((s, r) => s + (r.treatmentMinutes ?? 0), 0);
      console.log(`  KW 40 team ${team}: ${members.length} therapists, Personio ${personio} min, treatment ${treat} min → ${personio > 0 ? `${((treat / personio) * 100).toFixed(1)} %` : 'no data'}`);
      expect(personio, `${team} has Personio hours`).toBeGreaterThan(0);
      expect(treat, `${team} has no treatment time`).toBe(0);
      expect(members.some((r) => r.efficiency === 0), `${team}: a member row reads a real 0`).toBe(true);
    }
  });

  test('AC4 — the download: this account is not allowed to download, so the export cannot be checked', {
    tag: ['@SuperAdmin', '@NoPersonioData', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    const me = await a.get('/me');
    const r = await request.post(`${API}/kpis/management/export`, {
      headers: { ...a.H, 'Content-Type': 'application/json' },
      data: { from: NO_PERSONIO.from, to: NO_PERSONIO.to, level: 'monat' }, timeout: 120_000,
    });
    console.log(`  canDownloadManagementData ${me.canDownloadManagementData}; POST /kpis/management/export → ${r.status()}`);
    // Recorded as a gap, not a failure: the export is behind its own allowlist (ManagementExportVoter).
    test.skip(me.canDownloadManagementData !== true, 'sa.jhen is not on the Management download allowlist (403) — AC4 needs an allowlisted account');
  });

  test('Screen — November 2026 on both boards: the cards, both tables and the chart say "Keine Personio-Daten"; no arrow', {
    tag: ['@SuperAdmin', '@NoPersonioData', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await page.setViewportSize({ width: 1920, height: 1200 });
    const s = await openBoardOn(page, 'management', NO_PERSONIO.anchor);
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
  });

  test('Screen — the "Verlauf nach Gruppe" chart: hovering November reads "Keine Personio-Daten" (Management €/Stunde, Orga Effizienz)', {
    tag: ['@SuperAdmin', '@NoPersonioData', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await page.setViewportSize({ width: 1920, height: 1200 });
    /** Hovers across the right end of the chart under "Verlauf nach Gruppe" until a tooltip names November. */
    const hoverNovember = async (): Promise<string | null> => {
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
        const tip = now.find((t) => /^(Nov\.?|November)[^:]{0,10}: \S/.test(t)) ?? null;
        if (tip) return tip;
        const fresh = now.filter((t) => !before.has(t));
        if (fresh.length) console.log(`    hover at ${fx}: new text ${JSON.stringify(fresh.slice(0, 6))}`);
      }
      return null;
    };

    const s = await openBoardOn(page, 'management', NO_PERSONIO.anchor);
    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(KEINE, { timeout: 120_000 });
    await page.getByText('€/Stunde', { exact: true }).first().click({ timeout: 15_000 });
    await page.waitForTimeout(3_000);
    const mgmt = await hoverNovember();
    console.log(`  Management chart (€/Stunde), November tooltip: ${JSON.stringify(mgmt)}`);
    expect(mgmt, 'Management €/Stunde: the November hover label').toContain(KEINE);

    await s.boards.openTab('Therapeuten-Orga');
    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(KEINE, { timeout: 120_000 });
    await page.waitForTimeout(3_000);
    const orga = await hoverNovember();
    console.log(`  Therapeuten-Orga chart (Effizienz), November tooltip: ${JSON.stringify(orga)}`);
    expect(orga, 'Orga Effizienz: the November hover label').toContain(KEINE);
  });

  test('Screen AC2 — June 2024 (Personio hours, no treatment): the Effizienz card reads 0,0 %', {
    tag: ['@SuperAdmin', '@NoPersonioData', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    await openBoardOn(page, 'management', REAL_ZERO.anchor);
    await expect(page.getByTestId('kpi-efficiency').first()).toHaveText(/0,0\s?%/, { timeout: 120_000 });
    console.log(`  ${REAL_ZERO.label} Effizienz card: "${await cardText(page, 'kpi-efficiency')}"`);
  });
});

// ════════════════════════════════════ #3900 ════════════════════════════════════

test.describe('#3900 — absence rates are measured against the target hours without long leave', () => {
  const MONTHS: [string, string][] = [['2026-05-01', '2026-05-31'], ['2026-09-01', '2026-09-30'], ['2026-10-01', '2026-10-31']];

  test('AC1/AC2 — every therapist row: the rate denominator is Soll minus the long-leave weekdays, re-derived from /absence-days', {
    tag: ['@SuperAdmin', '@AbsenceRateLongLeave', '@ReadOnly'],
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
    tag: ['@SuperAdmin', '@AbsenceRateLongLeave', '@ReadOnly'],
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
    tag: ['@SuperAdmin', '@AbsenceRateLongLeave', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await page.setViewportSize({ width: 2400, height: 1400 });
    const s = await openBoardOn(page, 'therapeutenOrga', '2026-10-15');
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
  });
});
