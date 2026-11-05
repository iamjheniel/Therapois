import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { FlowBoardsSessionStatePage, DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';
import { ToRiskGroupingPage, TILES } from '../../../Pages/superadmin/sa.to-risk-grouping.page';
import { DuplikatProcessPage, DUPLIKAT } from '../../../Pages/superadmin/sa.duplikat-process.page';

/**
 * RC 3.17 #4104 (the Therapeuten-Orga risk list) and #4105 (its "Verlauf nach Gruppe" trend chart) must show
 * their data within 10 s on a FIRST load — a level / period / filter selection nobody read in the last
 * 5 minutes, or the first read after a save — and never end in "Daten konnten nicht geladen werden."
 * because the read was slow.
 *
 * A "first load" is made by choosing a window nobody reads: a random month / week / day between 2024 and
 * 2026 with a random patient type (and sometimes a team), different on every run. Measured two ways:
 *  - SERVER-ish: `GET /kpis/orga/risks` and `GET /kpis/management/orga-trend` called ONE AT A TIME through
 *    the API (the ticket's own method), duration = wall clock of the request;
 *  - ON SCREEN: the board opened on such a selection (the selection is handed to sessionStorage before a
 *    reload, #3761), every `/kpis/*` read it makes timed from the browser, and the risk tiles + chart
 *    checked painted with no error banner. The board fires ~8 reads at once, so this is the realistic case.
 * The ticket allows about 1 s for the network (Manila), so a read passes at ≤ 11 s.
 *
 * The one write: "Duplikat anfordern" on VO 5739-3 (the #3507 fixture, "Original liegt vor") for AC1 row 3,
 * put back to "Original liegt vor" afterwards (the product's own way out; its log grows).
 */

const LIMIT_MS = 11_000; // 10 s + the ticket's ~1 s network allowance
const BANNER = 'Daten konnten nicht geladen werden.';
const DUP_VO = '5739-3'; // #3507 fixture, "Original liegt vor" (3114-4 went Verloren)
type Level = 'monat' | 'woche' | 'tag';

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
/** A random day between 2024-01-01 and 2026-09-30. */
function randomDay(): Date {
  const a = Date.UTC(2024, 0, 1), b = Date.UTC(2026, 8, 30);
  return new Date(a + Math.floor(Math.random() * ((b - a) / 86_400_000)) * 86_400_000);
}
/** The window the board asks for at a level, anchored on `d` (from/to as the board sends them). */
function windowOf(level: Level, d: Date) {
  if (level === 'tag') return { from: iso(d), to: iso(d) };
  if (level === 'monat') {
    const f = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return { from: iso(f), to: iso(t) };
  }
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  const f = new Date(d.getTime() - dow * 86_400_000);
  return { from: iso(f), to: iso(new Date(f.getTime() + 6 * 86_400_000)) };
}
const PATIENT_TYPES = ['all', 'gkv', 'pkv'] as const;
const pick = <T,>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];

type Read = { path: string; status: number; ms: number };

test.describe('#4104/#4105 Therapeuten-Orga first loads within 10 s', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let token = '';
  let teams: number[] = [];

  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    const r = await api.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 });
    token = (await r.json()).token;
    const t = await api.get(`${API_BASE}/kpis/teams?pagination=false`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: 60_000 });
    const body = await t.json();
    teams = ((Array.isArray(body) ? body : body.member) ?? []).map((x: any) => Number(x.id ?? x.teamId)).filter(Number.isFinite);
    const st = await (await api.get(`${API_BASE}/status`)).json();
    console.log(`  staging ${st.version}; teams ${teams.join(', ')}`);
  });
  test.afterAll(async () => { await api?.dispose(); });

  const timed = async (path: string): Promise<Read> => {
    const t0 = Date.now();
    const r = await api.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: 60_000 });
    await r.body();
    return { path, status: r.status(), ms: Date.now() - t0 };
  };

  test('#4104 AC1 / #4105 AC1 — API, one read at a time: risk list and trend on never-read selections at Monat, Woche and Tag', {
    tag: ['@SuperAdmin', '@OrgaFirstLoad4104', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(1_200_000);
    const all: (Read & { kind: string; level: Level })[] = [];
    for (const level of ['monat', 'woche', 'tag'] as Level[]) {
      for (let i = 0; i < 3; i++) {
        const w = windowOf(level, randomDay());
        const pt = pick(PATIENT_TYPES);
        const team = i === 2 && teams.length ? `&team=${pick(teams)}` : '';
        const f = `${pt === 'all' ? '' : `&patientType=${pt}`}${team}`;
        const trend = await timed(`/kpis/management/orga-trend?pagination=false&level=${level}&to=${w.to}${f}`);
        const risks = await timed(`/kpis/orga/risks?pagination=false&from=${w.from}&to=${w.to}${f}`);
        for (const [kind, r] of [['trend', trend], ['risks', risks]] as const) {
          all.push({ ...r, kind, level });
          console.log(`  ${level.padEnd(5)} ${kind.padEnd(6)} ${r.status} ${(r.ms / 1000).toFixed(2)} s  ${r.path}`);
        }
        // Repeat the trend at once: it must come from the saved copy, which proves the first read was cold.
        const again = await timed(trend.path);
        console.log(`        trend repeat ${(again.ms / 1000).toFixed(2)} s`);
      }
    }
    for (const r of all) {
      expect.soft(r.status, `${r.level} ${r.kind} answered`).toBe(200);
      expect.soft(r.ms, `${r.level} ${r.kind} ${r.path} within 10 s (+1 s network)`).toBeLessThanOrEqual(LIMIT_MS);
    }
    const max = (k: string, l: Level) => Math.max(...all.filter((r) => r.kind === k && r.level === l).map((r) => r.ms)) / 1000;
    console.log(`  max: trend Monat ${max('trend', 'monat')} / Woche ${max('trend', 'woche')} / Tag ${max('trend', 'tag')} s; risks Monat ${max('risks', 'monat')} / Woche ${max('risks', 'woche')} / Tag ${max('risks', 'tag')} s`);
  });

  /** Opens the Orga board, with a hook to hand it a new selection before each reload. */
  async function openBoard(page: Page) {
    await page.setViewportSize({ width: 1920, height: 1200 });
    const reads: Read[] = [];
    page.on('requestfinished', async (q) => {
      if (!/\/kpis\//.test(q.url()) || q.method() !== 'GET') return;
      const res = await q.response().catch(() => null);
      reads.push({ path: decodeURIComponent(q.url().replace(/^https:\/\/[^/]+/, '')), status: res?.status() ?? 0, ms: Math.round(q.timing().responseEnd) });
    });
    page.on('requestfailed', (q) => { if (/\/kpis\//.test(q.url())) reads.push({ path: decodeURIComponent(q.url().replace(/^https:\/\/[^/]+/, '')), status: 0, ms: -1 }); });
    // A selection written to localStorage `qa4104.next` is moved into sessionStorage before the app boots.
    await page.addInitScript(() => {
      try {
        const n = localStorage.getItem('qa4104.next');
        if (n) { const s = JSON.parse(n); for (const k of Object.keys(s)) sessionStorage.setItem(k, s[k]); localStorage.removeItem('qa4104.next'); }
      } catch { /* noop */ }
    });
    const s = new FlowBoardsSessionStatePage(page);
    await s.seedSession();
    return { s, reads };
  }
  const handOver = (page: Page, slice: Record<string, unknown>) => page.evaluate((sl) => {
    const full = JSON.stringify({ management: sl, therapeutenOrga: sl, adminPerformance: sl });
    localStorage.setItem('qa4104.next', JSON.stringify({ 'flowBoards.selectedTab': JSON.stringify('therapeutenOrga'), 'flowBoards.filtersByTab': full }));
  }, slice);

  /** Waits until the five tiles carry numbers, the risk list or its empty state shows, and the chart drew. */
  async function waitPainted(page: Page, t0: number) {
    let risksAt = 0, chartAt = 0;
    await expect.poll(async () => {
      const st = await page.evaluate((banner) => {
        const txt = document.body.innerText;
        const tile = document.querySelector('[data-testid="risk-tile-fertigNichtAbgerechnet"]') as HTMLElement | null;
        const tileNum = !!tile && /\d/.test(tile.innerText);
        const list = !!document.querySelector('[data-testid="risk-group"], [data-testid^="risk-group-"]') || /Keine (Risiken|Ergebnisse|Einträge)/.test(txt);
        const h = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Verlauf nach Gruppe');
        const hy = h?.getBoundingClientRect().y ?? 1e9;
        const chart = [...document.querySelectorAll('svg')].some((e) => { const r = e.getBoundingClientRect(); return r.width > 400 && r.height > 150 && r.y > hy && e.querySelectorAll('path').length > 5; });
        return { tileNum, list, chart, banner: txt.includes(banner) };
      }, BANNER);
      if (st.tileNum && st.list && !risksAt) risksAt = Date.now() - t0;
      if (st.chart && !chartAt) chartAt = Date.now() - t0;
      if (st.banner) return 'banner';
      return risksAt && chartAt ? 'painted' : 'loading';
    }, { timeout: 90_000, intervals: [250] }).not.toBe('loading');
    const banner = await page.getByText(BANNER).filter({ visible: true }).count();
    return { risksAt, chartAt, banner };
  }

  test('#4104 AC1 rows 1/2, AC2 / #4105 AC1, AC2 — on screen: first open and reloads onto never-read selections at every level', {
    tag: ['@SuperAdmin', '@OrgaFirstLoad4104', '@ReadOnly', '@Slow'],
  }, async ({ browser }) => {
    test.setTimeout(1_500_000);
    const failures: string[] = [];
    // One fresh browser per level (a tab reloaded ~8 times lands on the login form — a harness limit of the
    // single-use refresh token, not this ticket), three loads each: the first OPEN, then two reloads.
    for (const level of ['monat', 'woche', 'tag'] as Level[]) {
      const cases = [0, 1, 2].map((i) => ({ level, d: randomDay(), pt: pick(PATIENT_TYPES), teamId: i === 2 && teams.length ? pick(teams) : null }));
      const slice = (c: typeof cases[0]) => ({ ...DEFAULT_SLICE, level: c.level, periodAnchor: iso(c.d), patientType: c.pt, teamId: c.teamId });
      const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] } });
      const page = await ctx.newPage();
      try {
        const { s, reads } = await openBoard(page);
        // A fresh context's first deep link can land blank — sign in on the Admin Board first.
        await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
        await expect(page.getByText('Admin Board').first()).toBeVisible({ timeout: 120_000 });
        for (let i = 0; i < cases.length; i++) {
          const c = cases[i];
          await handOver(page, slice(c));
          reads.length = 0;
          const t0 = Date.now();
          if (i === 0) await s.open(); else await s.reload();
          const p = await waitPainted(page, t0);
          await page.waitForTimeout(1_000);
          const risk = reads.filter((r) => r.path.startsWith('/kpis/orga/risks?'));
          const trend = reads.filter((r) => r.path.startsWith('/kpis/management/orga-trend?'));
          const label = `${i === 0 ? 'open  ' : 'reload'} ${c.level} ${iso(c.d)} ${c.pt}${c.teamId ? ` team ${c.teamId}` : ''}`;
          console.log(`  ${label}: risks ${risk.map((r) => `${r.status} ${(r.ms / 1000).toFixed(2)}s`).join(', ')} · trend ${trend.map((r) => `${r.status} ${(r.ms / 1000).toFixed(2)}s`).join(', ')} · painted risks ${(p.risksAt / 1000).toFixed(1)}s chart ${(p.chartAt / 1000).toFixed(1)}s (incl. page start) · banner ${p.banner}`);
          console.log(`      ${trend[0]?.path ?? '(no trend read)'} | ${risk[0]?.path ?? '(no risk read)'}`);
          for (const r of reads.filter((x) => x.ms > 5_000)) console.log(`      slow: ${(r.ms / 1000).toFixed(2)}s ${r.path}`);
          if (p.banner) failures.push(`${label}: banner "${BANNER}"`);
          for (const r of [...risk, ...trend]) {
            if (r.status !== 200) failures.push(`${label}: ${r.status} ${r.path}`);
            else if (r.ms > LIMIT_MS) failures.push(`${label}: ${(r.ms / 1000).toFixed(2)} s ${r.path}`);
          }
          expect(risk.length, `${label}: the risk list was read (not a saved copy in the browser)`).toBeGreaterThan(0);
          expect(trend.length, `${label}: the trend was read`).toBeGreaterThan(0);
        }
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
      await new Promise((z) => setTimeout(z, 15_000)); // /auth is throttled at 5/min per username (#3462)
    }
    expect(failures, 'every first load within 10 s (+1 s network), no banner').toEqual([]);
  });

  test('#4104 AC1 row 3 (writes) — after "Duplikat anfordern" the tiles and list are back within 10 s with the pill "Anfordern"', {
    tag: ['@SuperAdmin', '@OrgaFirstLoad4104', '@Mutating'],
  }, async ({ page }) => {
    test.setTimeout(900_000);
    const p = new ToRiskGroupingPage(page.request, page);
    const d = new DuplikatProcessPage(page);
    await d.connect();
    const row = (await p.risks()).rows.find((r) => r.voNumber === DUP_VO && r.tile === TILES.fertig.key);
    test.skip(!row, `${DUP_VO} is not on the tile`);
    const start = await d.duplikatStatusOf(row!.prescriptionId);
    test.skip(start !== DUPLIKAT.ORIGINAL_LIEGT_VOR, `${DUP_VO} is "${start}", which offers no "Duplikat anfordern"`);
    const reads: Read[] = [];
    page.on('requestfinished', async (q) => {
      if (!/\/kpis\/orga\/risks\?|duplikat-status/.test(q.url())) return;
      const res = await q.response().catch(() => null);
      reads.push({ path: `${q.method()} ${decodeURIComponent(q.url().replace(/^https:\/\/[^/]+/, ''))}`, status: res?.status() ?? 0, ms: Math.round(q.timing().responseEnd) });
    });
    try {
      await page.setViewportSize({ width: 1920, height: 1200 });
      await p.openBoard('Therapeuten-Orga');
      await p.waitForRiskTable({ expectGroups: true });
      await page.getByTestId(`risk-tile-${TILES.fertig.key}`).click({ timeout: 30_000 });
      await p.waitForRiskTable({ expectGroups: true });
      const search = page.getByTestId('risk-worklist-search');
      await search.fill(DUP_VO);
      const vo = page.getByTestId(`risk-vo-row-${row!.prescriptionId}`);
      await expect.poll(async () => {
        if (await vo.isVisible().catch(() => false)) return true;
        const toggle = page.getByTestId(`risk-group-toggle-${row!.therapistId}`);
        if (await toggle.isVisible().catch(() => false)) await toggle.click({ timeout: 10_000 }).catch(() => {});
        return false;
      }, { timeout: 120_000, intervals: [3_000] }).toBe(true);
      const dupTile = async () => (await page.getByTestId('risk-tile-duplikatOffen').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const tileBefore = await dupTile();
      reads.length = 0;
      const t0 = Date.now();
      await page.getByTestId(`risk-duplikat-request-${row!.prescriptionId}`).click({ timeout: 30_000 });
      let pillAt = 0;
      await expect.poll(async () => {
        const pill = page.getByTestId(`risk-duplikat-pill-${row!.prescriptionId}`);
        const txt = (await pill.isVisible().catch(() => false)) ? (await pill.innerText()).trim() : '';
        if (txt === DUPLIKAT.ANFORDERN && !pillAt) pillAt = Date.now() - t0;
        return txt;
      }, { timeout: 60_000, intervals: [200], message: 'the row shows the pill "Anfordern"' }).toBe(DUPLIKAT.ANFORDERN);
      await page.waitForTimeout(2_000);
      const banner = await page.getByText(BANNER).filter({ visible: true }).count();
      for (const r of reads) console.log(`  ${r.status} ${(r.ms / 1000).toFixed(2)}s ${r.path}`);
      console.log(`  tile "Duplikat offen" ${tileBefore} → ${await dupTile()}; pill "Anfordern" ${(pillAt / 1000).toFixed(1)} s after the click; banner ${banner}`);
      expect(pillAt, 'the pill within 10 s (+1 s network)').toBeLessThanOrEqual(LIMIT_MS);
      expect(banner).toBe(0);
      const reload = reads.filter((r) => r.path.startsWith('GET /kpis/orga/risks?'));
      expect(reload.length, 'the risk list was read again after the save').toBeGreaterThan(0);
      for (const r of reload) { expect(r.status).toBe(200); expect(r.ms).toBeLessThanOrEqual(LIMIT_MS); }
      expect(await d.duplikatStatusOf(row!.prescriptionId)).toBe(DUPLIKAT.ANFORDERN);
    } finally {
      const now = await d.duplikatStatusOf(row!.prescriptionId);
      if (now !== start) { await d.dismiss(row!.prescriptionId, DUPLIKAT.ORIGINAL_LIEGT_VOR); console.log(`  cleanup: ${DUP_VO} ${now} → Original liegt vor`); }
    }
  });
});
