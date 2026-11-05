import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — two Therapeuten-Orga board tickets, both verified on staging first:
 *   #4039 the "Verlauf nach Gruppe" chart zooms its axis for "Effizienz" (staging: sa_efficiency_axis_zoom_4039.spec.ts)
 *   #4073 the grouped risk list is ranked, closed, carries a status split and a VO-Status column (PR #4083)
 *
 * STRICTLY READ-ONLY. API calls are GETs plus the `/auth` login and the app's own `/token/refresh`. Every
 * browser context answers ANY other request to the API itself (418, never reaching production) and each UI
 * test fails if one was attempted. The board is opened on a chosen level/period by seeding its own
 * sessionStorage state (#3761); tiles, chart chips, group headers and a column header are clicked — all
 * client-side. #4073 row 7 (the download) is a POST and is NOT run here.
 *
 * NO PATIENT DATA: the risk payload carries real patient names; nothing here reads or logs them. Only group
 * headers (therapist, count, value, split), column headers and the VO-Status chips are read off the screen.
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const ALLOWED = /\/(auth|token\/refresh)$/;
const TARGET = 85;

async function login() {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (!r || r.status === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status, 'signs in').toBe(200);
    return (await r.json()) as { token: string; refresh_token: string };
  }
  throw new Error('no login');
}

const DEFAULT_SLICE = {
  periodMode: 'periode', level: 'woche', rangeStart: null, rangeEnd: null, therapistId: null, teamId: null,
  teamMode: 'all', patientType: 'all', location: 'all', selectedBucket: null, selectedTherapist: null,
};
type Trend = { periodStart: string; gesamt: { efficiency: number | null }; teams: { teamId: number | null; teamName: string | null; efficiency: number | null }[] }[];
type RiskRow = { tile: string; prescriptionId: number; therapistId: number; therapistName: string; therapistActive: boolean; revenue: number; voStatus: string | null };

/**
 * A fresh browser signed in as the Super Admin on Flow Boards › Therapeuten-Orga with `slice`. Every API
 * write is answered in the browser and recorded. Captures the board's own `orga-trend` and `orga/risks`.
 */
async function orgaBoard(browser: Browser, slice: Record<string, unknown> = {}, width = 1920) {
  const ctx = await browser.newContext({ viewport: { width, height: 1200 }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || ALLOWED.test(new URL(r.url()).pathname)) return route.continue();
    blocked.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  const cap: { trend: Trend | null; trendUrl: string; risks: { tiles: Record<string, number>; rows: RiskRow[] } | null } = { trend: null, trendUrl: '', risks: null };
  page.on('response', async (r) => {
    const path = r.url().split('?')[0];
    if (r.status() !== 200) return;
    try {
      if (path.endsWith('/kpis/management/orga-trend')) { const b = await r.json(); cap.trend = (b.member ?? b) as Trend; cap.trendUrl = decodeURIComponent(r.url().split('.de')[1]); }
      if (path.endsWith('/kpis/orga/risks')) { const b = await r.json(); cap.risks = b.member?.[0] ?? b; }
    } catch { /* body gone */ }
  });
  const full = { ...DEFAULT_SLICE, ...slice };
  await page.addInitScript((s: Record<string, string>) => { try { for (const [k, v] of Object.entries(s)) sessionStorage.setItem(k, v); } catch { /* noop */ } }, {
    'flowBoards.selectedTab': JSON.stringify('therapeutenOrga'),
    'flowBoards.filtersByTab': JSON.stringify({ management: full, therapeutenOrga: full, adminPerformance: full }),
  });
  await seedRefreshToken(page, (await login()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  await page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
  await page.getByText('Offene Risiken', { exact: true }).first().waitFor({ timeout: 240_000 });
  return { ctx, page, blocked, cap };
}
/** Presses a section's "Erneut versuchen" until `ready()` holds — the slow KPI reads answer 504 cold. */
async function until(page: Page, ready: () => boolean | Promise<boolean>, timeout = 480_000) {
  await expect.poll(async () => {
    if (await ready()) return true;
    const retry = page.getByText('Erneut versuchen', { exact: true }).filter({ visible: true });
    if (await retry.count()) await retry.first().click({ timeout: 10_000 }).catch(() => {});
    return false;
  }, { timeout, intervals: [10_000] }).toBe(true);
}

// ═══════════════════════════════ #4039 ═══════════════════════════════

const round5 = (x: number) => Math.floor(x / 5 + 0.5) * 5;
function expectedRange(values: (number | null | undefined)[]): [number, number] | null {
  const v = values.filter((x): x is number => x != null);
  if (!v.length) return null;
  const lo = Math.min(Math.max(0, round5(Math.min(...v) - 5)), TARGET);
  const hi = Math.max(round5(Math.max(...v) + 5), TARGET, Math.max(...v));
  return [lo, hi];
}
const seriesOf = (t: Trend, line: string) => t.map((p) => {
  if (line === 'Gesamt') return p.gesamt.efficiency;
  if (line === 'Ohne TO-Team') return p.teams.find((x) => x.teamId === null)?.efficiency ?? null;
  return p.teams.find((x) => `Team ${x.teamName}` === line)?.efficiency ?? null;
});
async function readAxis(page: Page) {
  return page.evaluate(() => {
    const h = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Verlauf nach Gruppe');
    if (!h) return null;
    const hy = h.getBoundingClientRect().y;
    const svg = [...document.querySelectorAll('svg')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 400 && r.height > 150 && r.y > hy; })
      .sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y)[0];
    if (!svg) return null;
    const sr = svg.getBoundingClientRect();
    const texts = [...svg.querySelectorAll('text')].map((t) => { const r = t.getBoundingClientRect(); return { s: (t.textContent || '').trim(), x: r.x, y: r.y + r.height / 2 }; });
    const paths = [...svg.querySelectorAll('path')].map((p) => ({ d: p.getAttribute('d') || '', dash: !!p.getAttribute('stroke-dasharray'), r: p.getBoundingClientRect() }));
    const plotX = Math.min(...paths.filter((p) => p.r.height < 2 && p.r.width > sr.width * 0.5).map((p) => p.r.x));
    const left = texts.filter((t) => t.x < plotX && /\d/.test(t.s));
    const horizontal = paths.filter((p) => /^M[\d.]+ [\d.]+L[\d.]+ [\d.]+$/.test(p.d) && p.r.height < 2 && p.r.width > sr.width * 0.5);
    const grid = horizontal.filter((p) => !p.dash).map((p) => p.r.y + p.r.height / 2);
    const target = horizontal.filter((p) => p.dash).map((p) => p.r.y + p.r.height / 2);
    return { labels: left.map((t) => t.s), ticks: left.map((t) => ({ ...t, y: Math.round(t.y) })), grid, target };
  });
}
function axisRange(a: NonNullable<Awaited<ReturnType<typeof readAxis>>>) {
  const pts = a.ticks.map((t) => ({ v: Number(t.s.replace(/[^\d,.-]/g, '').replace(',', '.')), y: t.y })).filter((p) => Number.isFinite(p.v));
  if (pts.length < 2 || !a.grid.length) return null;
  const n = pts.length, sx = pts.reduce((s, p) => s + p.y, 0), sy = pts.reduce((s, p) => s + p.v, 0);
  const sxx = pts.reduce((s, p) => s + p.y * p.y, 0), sxy = pts.reduce((s, p) => s + p.y * p.v, 0);
  const k = (n * sxy - sx * sy) / (n * sxx - sx * sx), b = (sy - k * sx) / n;
  const at = (y: number) => Math.round((k * y + b) * 2) / 2;
  return { lo: at(Math.max(...a.grid)), hi: at(Math.min(...a.grid)), target: a.target.map(at) };
}
async function chartControl(page: Page, text: string) {
  const pt = await page.evaluate((t) => {
    const h = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Verlauf nach Gruppe')!;
    const hy = h.getBoundingClientRect().y;
    const svg = [...document.querySelectorAll('svg')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 400 && r.height > 150 && r.y > hy; })
      .sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y)[0];
    const bottom = svg ? svg.getBoundingClientRect().bottom + 200 : hy + 800;
    const el = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === t
      && (e as HTMLElement).offsetParent && e.getBoundingClientRect().y > hy && e.getBoundingClientRect().y < bottom);
    if (!el) return null;
    const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];
  }, text);
  expect(pt, `the chart control "${text}"`).not.toBeNull();
  await page.mouse.click(pt![0], pt![1]);
  await page.waitForTimeout(1_500);
}
async function checkLine(page: Page, trend: Trend, line: string, label: string) {
  const values = seriesOf(trend, line);
  const want = expectedRange(values);
  const drawn = values.filter((v): v is number => v != null);
  if (!want) { console.log(`    ${label} · ${line}: no value in any period — skipped (AC4 case)`); return; }
  const near = (r: { lo: number; hi: number } | null) => !!r && Math.abs(r.lo - want[0]) <= 1 && Math.abs(r.hi - want[1]) <= 1;
  await expect.poll(async () => { const a = await readAxis(page); const r = a && axisRange(a); return near(r) ? want : r && [r.lo, r.hi]; },
    { timeout: 60_000, message: `${label} ${line}: axis` }).toEqual(want);
  const a = (await readAxis(page))!; const r = axisRange(a)!;
  console.log(`    ${label} · ${line}: values ${Math.min(...drawn)} … ${Math.max(...drawn)} (${values.length - drawn.length} empty) → expected ${want.join('–')} · painted ${r.lo}–${r.hi} [${a.labels.join(', ')}] · target ${r.target.join(',') || '—'}`);
  expect(r.target.some((t) => Math.abs(t - TARGET) <= 1), `${line}: the dashed 85 % line is drawn`).toBe(true);
  expect(r.hi, `${line}: no point above the axis`).toBeGreaterThanOrEqual(Math.max(...drawn));
  expect(a.labels.every((l) => /^\d+,\d %$/.test(l)), `${line}: labels keep the "65,0 %" format`).toBe(true);
}
async function openChart(browser: Browser, slice: Record<string, unknown>) {
  const b = await orgaBoard(browser, slice);
  const heading = b.page.getByText('Verlauf nach Gruppe', { exact: true }).first();
  await heading.waitFor({ timeout: 240_000 });
  await heading.scrollIntoViewIfNeeded();
  await until(b.page, () => !!b.cap.trend);
  await b.page.waitForTimeout(3_000);
  return b;
}

// ═══════════════════════════════ #4073 ═══════════════════════════════

const RISK_LINE_ORDER = ['fertigNichtAbgerechnet', 'laeuftAb', 'ibFehlt'];
const KIND: Record<string, 'completed' | 'cancelled' | 'expired'> = { 'Fertig Behandelt': 'completed', Abgebrochen: 'cancelled', Abgelaufen: 'expired' };
type Group = { id: number; name: string; count: number; revenue: number; split: Record<string, number>; vos: Map<number, string | null> };
/** The board's grouping, ported from riskGroups.ts on release/3.16.0 (mergeRowsByVo + groupRowsByTherapist). */
function oracleGroups(rows: RiskRow[], tile: string | null): Group[] {
  const visible = rows.filter((r) => r.tile !== 'duplikatOffen' && r.tile !== 'duplikatVerloren' && (!tile || r.tile === tile));
  const byVo = new Map<number, RiskRow[]>();
  for (const r of visible) byVo.set(r.prescriptionId, [...(byVo.get(r.prescriptionId) ?? []), r]);
  const idx = (t: string) => { const i = RISK_LINE_ORDER.indexOf(t); return i === -1 ? 3 : i; };
  const groups = new Map<number, Group>();
  for (const risks of byVo.values()) {
    const r = [...risks].sort((a, b) => idx(a.tile) - idx(b.tile))[0];
    const g = groups.get(r.therapistId) ?? { id: r.therapistId, name: r.therapistName + (r.therapistActive ? '' : ' (Inaktiv)'), count: 0, revenue: 0, split: { completed: 0, cancelled: 0, expired: 0 }, vos: new Map() };
    g.count++; g.revenue += r.revenue ?? 0;
    const k = KIND[r.voStatus ?? '']; if (k) g.split[k]++;
    g.vos.set(r.prescriptionId, r.voStatus);
    groups.set(r.therapistId, g);
  }
  return [...groups.values()].map((g) => ({ ...g, revenue: Math.round(g.revenue * 100) / 100 }))
    .sort((a, b) => b.count - a.count || b.revenue - a.revenue || a.name.localeCompare(b.name, 'de') || a.id - b.id);
}
/** The painted group headers, in screen order — therapist id, name, subtotal, split, and their styles. */
async function paintedHeaders(page: Page) {
  return page.evaluate(() => {
    const bg = (el: Element | null): string => {
      for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c; }
      return 'rgb(255, 255, 255)';
    };
    return [...document.querySelectorAll('[data-testid^="risk-group-toggle-"]')].filter((e) => (e as HTMLElement).offsetParent).map((t) => {
      const id = Number(t.getAttribute('data-testid')!.replace('risk-group-toggle-', ''));
      const sub = document.querySelector(`[data-testid="risk-group-subtotal-${id}"]`)!;
      const summary = document.querySelector(`[data-testid="risk-group-summary-${id}"]`);
      // The name is the leaf text inside the toggle left of the summary.
      const nameEl = [...t.querySelectorAll('*')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() && !summary?.contains(e) && !/^[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFF}]+$/u.test((e.textContent || '').trim()));
      const split: Record<string, { text: string; color: string } | null> = {};
      for (const k of ['completed', 'cancelled', 'expired']) {
        const s = document.querySelector(`[data-testid="risk-group-split-${k}-${id}"]`);
        split[k] = s ? { text: (s.textContent || '').trim(), color: getComputedStyle(s).color } : null;
      }
      const cs = getComputedStyle(sub); const ns = nameEl ? getComputedStyle(nameEl) : null;
      return {
        id, name: (nameEl?.textContent || '').trim(), subtotal: (sub.textContent || '').trim(), summary: (summary?.textContent || '').trim(),
        subColor: cs.color, subFont: `${cs.fontFamily}|${cs.fontWeight}`, nameColor: ns?.color ?? '', nameFont: ns ? `${ns.fontFamily}|${ns.fontWeight}` : '',
        headerBg: bg(t), expanded: t.getAttribute('aria-expanded'), split,
      };
    });
  });
}
const rgb = (s: string) => (s.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
function contrast(a: string, b: string) {
  const lum = (c: number[]) => { const [r, g, bl] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
const CHIP = {
  completed: { text: 'rgb(22, 101, 52)', bg: 'rgb(220, 252, 231)' },
  cancelled: { text: 'rgb(194, 65, 12)', bg: 'rgb(255, 247, 237)' },
  expired: { text: 'rgb(153, 27, 27)', bg: 'rgb(254, 226, 226)' },
  other: { text: 'rgb(75, 85, 99)', bg: 'rgb(243, 244, 246)' },
} as const;
const fmtEuro = (n: number) => `${n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Checks the painted headers against the oracle for one view (no tile / the Fertig tile). */
function compareHeaders(label: string, painted: Awaited<ReturnType<typeof paintedHeaders>>, want: Group[]) {
  console.log(`  ${label}: ${painted.length} groups painted, ${want.length} expected; first five: ${painted.slice(0, 5).map((p) => `${p.name} ${p.summary}`).join(' | ')}`);
  expect(painted.map((p) => p.id), `${label} row 1: groups ranked by count, then value, then name`).toEqual(want.map((g) => g.id));
  const wrong: string[] = [];
  for (const [i, p] of painted.entries()) {
    const g = want[i];
    const m = p.subtotal.replace(/ /g, ' ').match(/^([\d.]+)\s+VOs?\s+·\s+([\d.]+,\d{2})\s*€$/);
    if (!m || Number(m[1].replace(/\./g, '')) !== g.count || m[2] !== fmtEuro(g.revenue)) wrong.push(`${g.name}: subtotal "${p.subtotal}" vs ${g.count} / ${fmtEuro(g.revenue)}`);
    if (p.name !== g.name) wrong.push(`${g.id}: name "${p.name}" vs "${g.name}"`);
    for (const [k, word] of [['completed', 'Fertig'], ['cancelled', 'Abgebrochen'], ['expired', 'Abgelaufen']] as const) {
      const want = g.split[k]; const got = p.split[k];
      if (!want && got) wrong.push(`${g.name}: ${k} shown with no VOs`);
      if (want && got?.text !== `${word} ${want.toLocaleString('de-DE')}`) wrong.push(`${g.name}: ${k} "${got?.text}" vs ${want}`);
      if (got && got.color !== CHIP[k].text) wrong.push(`${g.name}: ${k} colour ${got.color}`);
      if (got && contrast(got.color, p.headerBg) < 4.5) wrong.push(`${g.name}: ${k} contrast ${contrast(got.color, p.headerBg).toFixed(2)}`);
    }
    if (p.subColor !== p.nameColor) wrong.push(`${g.name}: subtotal colour ${p.subColor} ≠ name ${p.nameColor}`);
    if (!/Bold|[6-9]00/.test(p.subFont)) wrong.push(`${g.name}: subtotal not bold (${p.subFont})`);
    if (contrast(p.subColor, p.headerBg) < 4.5) wrong.push(`${g.name}: subtotal contrast ${contrast(p.subColor, p.headerBg).toFixed(2)}`);
    if (p.expanded === 'true') wrong.push(`${g.name}: open on first show`);
  }
  const ties = want.filter((g, i) => i > 0 && want[i - 1].count === g.count).length;
  const nameTies = want.filter((g, i) => i > 0 && want[i - 1].count === g.count && want[i - 1].revenue === g.revenue).length;
  const noSplit = want.filter((g) => !g.split.completed && !g.split.cancelled && !g.split.expired).length;
  console.log(`    equal-count neighbours ${ties} (ordered by value), equal count+value ${nameTies} (ordered by name); groups with no split ${noSplit}; first header: "${painted[0]?.summary}" colour ${painted[0]?.subColor} font ${painted[0]?.subFont} on ${painted[0]?.headerBg} (contrast ${painted[0] ? contrast(painted[0].subColor, painted[0].headerBg).toFixed(2) : '-'})`);
  for (const w of wrong.slice(0, 20)) console.log(`    ✘ ${w}`);
  expect(wrong, `${label}: rows 2/3/4 on every header`).toEqual([]);
}

const GROUPED_HEADERS = ['Patient:in', 'VO #', 'VO-Status', 'Ausst. Datum', 'HM', 'Status/Frist', 'Beh. Status', 'Empfohlene Aktion', 'Wert', 'Thema', 'Stufe'];
/** The column headers of the grouped table, left to right (header row = the row holding "VO-Status"). */
async function columnHeaders(page: Page) {
  return page.evaluate(() => {
    const leaves = [...document.querySelectorAll('[data-testid="risk-worklist-table"] *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent)
      .map((e) => { const r = e.getBoundingClientRect(); return { t: (e.textContent || '').trim(), x: r.x, y: Math.round(r.y + r.height / 2) }; });
    const anchor = leaves.find((l) => l.t === 'VO-Status');
    if (!anchor) return [];
    return leaves.filter((l) => Math.abs(l.y - anchor.y) <= 6 && /[A-Za-zÄÖÜäöü#]/.test(l.t)).sort((a, b) => a.x - b.x).map((l) => l.t);
  });
}

test.describe('RC 3.16 on production — #4039 axis zoom and #4073 risk ranking (read-only)', () => {
  test.describe.configure({ mode: 'serial' });

  test('deployment — production serves 3.16.0 and the bundle carries #4073\'s texts', {
    tag: ['@SuperAdmin', '@ProdOrga4039_4073', '@ReadOnly'],
  }, async () => {
    const status = await (await fetch(`${API}/status`)).json();
    console.log(`  /status ${JSON.stringify(status)}`);
    expect(status.version).toBe('3.16.0');
    const html = await (await fetch(`${APP}/`)).text();
    const entry = html.match(/\/_expo\/static\/js\/web\/entry-[a-f0-9]+\.js/)![0];
    const js = await (await fetch(`${APP}${entry}`)).text();
    for (const s of ['riskGroupFertig:"Fertig {{count}}"', 'riskGroupAbgebrochen:"Abgebrochen {{count}}"', 'riskGroupAbgelaufen:"Abgelaufen {{count}}"', 'riskVoStatus:"VO-Status"'])
      expect(js, `bundle ${entry} carries ${s}`).toContain(s);
  });

  // ─────────────────────────── #4039 ───────────────────────────

  test('#4039 AC2 — the ported rule reproduces every row of the ticket\'s table', { tag: ['@SuperAdmin', '@ProdOrga4039_4073', '@ReadOnly'] }, async () => {
    const table: [number, number, number, number][] = [
      [78, 90, 75, 95], [76, 88, 70, 95], [77.5, 92.5, 75, 100], [88, 97, 85, 100],
      [96, 98, 85, 105], [92, 104, 85, 110], [60, 72, 55, 85], [2, 10, 0, 85],
    ];
    for (const [lo, hi, a, b] of table) expect(expectedRange([lo, hi]), `${lo} … ${hi}`).toEqual([a, b]);
    expect(expectedRange([null, null])).toBeNull();
  });

  test('#4039 AC1/AC3/AC5 — Monat (current month): every line under the chart gets its own zoomed range; the other metrics keep their axis', {
    tag: ['@SuperAdmin', '@ProdOrga4039_4073', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(1_200_000);
    const today = new Date().toISOString().slice(0, 10);
    const { ctx, page, blocked, cap } = await openChart(browser, { level: 'monat', periodAnchor: today });
    const t = cap.trend!;
    console.log(`  ${cap.trendUrl} → ${t[0].periodStart} … ${t.at(-1)!.periodStart}`);
    const lines = ['Gesamt', ...t[0].teams.filter((x) => x.teamId !== null).map((x) => `Team ${x.teamName}`), 'Ohne TO-Team'];
    for (const line of lines) {
      await chartControl(page, line);
      await checkLine(page, t, line, 'Monat');
    }
    await chartControl(page, 'Gesamt');
    for (const m of ['Behandlungszeit', 'Personio-Stunden', 'Differenz', 'Krankenquote', 'Fehlquote']) {
      await chartControl(page, m);
      await expect.poll(async () => (await readAxis(page))?.labels.join('|') ?? '', { timeout: 60_000 }).toMatch(/^-?\d/);
      const a = (await readAxis(page))!;
      console.log(`    AC5 ${m}: labels ${a.labels.join(', ')}; dashed lines ${a.target.length}`);
      if (m !== 'Differenz') expect(a.labels[0], `${m}: the axis starts at zero, as before`).toMatch(/^0(h 0m|,0 %)$/);
      expect(a.target.length, `${m}: no target line`).toBe(0);
    }
    await chartControl(page, 'Effizienz');
    await checkLine(page, t, 'Gesamt', 'back to Effizienz');
    expect(blocked, 'no write was attempted').toEqual([]);
    await ctx.close();
  });

  for (const c of [
    { name: 'Monat to März 2026', slice: { level: 'monat', periodAnchor: '2026-03-15' } },
    { name: 'Woche (current week)', slice: { level: 'woche', periodAnchor: new Date().toISOString().slice(0, 10) } },
    { name: 'Tag (yesterday)', slice: { level: 'tag', periodAnchor: new Date(Date.now() - 864e5).toISOString().slice(0, 10) } },
  ]) {
    test(`#4039 AC3 — ${c.name}: Gesamt zoomed`, { tag: ['@SuperAdmin', '@ProdOrga4039_4073', '@ReadOnly'] }, async ({ browser }) => {
      test.setTimeout(900_000);
      const { ctx, page, blocked, cap } = await openChart(browser, c.slice);
      console.log(`  ${cap.trendUrl}`);
      await checkLine(page, cap.trend!, 'Gesamt', c.name);
      expect(blocked).toEqual([]);
      await ctx.close();
    });
  }

  // ─────────────────────────── #4073 ───────────────────────────

  test('#4073 rows 1–6 — ranked closed groups, dark bold count, coloured split, column order, one VO-Status chip per VO', {
    tag: ['@SuperAdmin', '@ProdOrga4039_4073', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(1_200_000);
    const { ctx, page, blocked, cap } = await orgaBoard(browser);
    const toggles = page.locator('[data-testid^="risk-group-toggle-"]');
    await until(page, async () => !!cap.risks && (await toggles.count()) > 0);
    await page.waitForTimeout(3_000);
    const rows = cap.risks!.rows;

    // Rows 1–4 with no tile selected.
    const want = oracleGroups(rows, null);
    compareHeaders('no tile', await paintedHeaders(page), want);
    expect(await page.locator('[data-testid^="risk-vo-row-"]').count(), 'row 4: every group closed').toBe(0);

    // Rows 5/6: open a mid-size group with a split and read its columns and chips (never a patient cell).
    const g = want.find((x) => x.count <= 20 && x.count >= 4 && Object.values(x.split).filter(Boolean).length >= 2)
      ?? want.find((x) => x.count <= 20 && Object.values(x.split).some(Boolean))!;
    await page.getByTestId(`risk-group-toggle-${g.id}`).click({ timeout: 30_000 });
    await expect.poll(() => page.locator('[data-testid^="risk-vo-row-"]').count(), { timeout: 60_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(1_500);
    const cols = await columnHeaders(page);
    console.log(`  opened ${g.name} (${g.count} VOs, split ${JSON.stringify(g.split)}); columns: ${cols.join(' | ')}`);
    expect(cols, 'row 5: column order').toEqual(GROUPED_HEADERS);
    const chips = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="risk-vo-status-"]')].filter((e) => (e as HTMLElement).offsetParent).map((c) => {
      const txt = [...c.querySelectorAll('*')].find((e) => e.childElementCount === 0) ?? c;
      return { id: Number(c.getAttribute('data-testid')!.replace('risk-vo-status-', '')), label: (c.textContent || '').trim(), bg: getComputedStyle(c).backgroundColor, color: getComputedStyle(txt).color };
    }));
    const counts: Record<string, number> = {};
    const wrong: string[] = [];
    for (const ch of chips) {
      const status = g.vos.get(ch.id);
      if (status === undefined) { wrong.push(`chip for VO ${ch.id} not in this group`); continue; }
      const kind = KIND[status ?? ''] ?? 'other';
      counts[ch.label] = (counts[ch.label] ?? 0) + 1;
      if (ch.color !== CHIP[kind].text || ch.bg !== CHIP[kind].bg) wrong.push(`VO ${ch.id} ${status}: ${ch.color} on ${ch.bg}`);
      if (contrast(ch.color, ch.bg) < 4.5) wrong.push(`VO ${ch.id}: contrast ${contrast(ch.color, ch.bg).toFixed(2)}`);
      if (kind !== 'other' && ch.label !== status) wrong.push(`VO ${ch.id}: label "${ch.label}" vs ${status}`);
    }
    console.log(`  chips: ${chips.length} for ${g.count} VOs — ${JSON.stringify(counts)}`);
    expect(chips.length, 'row 6: one chip per VO').toBe(g.count);
    expect(new Set(chips.map((c) => c.id)).size, 'row 6: once per VO, not per risk line').toBe(chips.length);
    for (const [k, word] of [['completed', 'Fertig Behandelt'], ['cancelled', 'Abgebrochen'], ['expired', 'Abgelaufen']] as const)
      expect(counts[word] ?? 0, `row 3 = row 6: ${word} chips equal the header's number`).toBe(g.split[k]);
    expect(wrong).toEqual([]);

    // Row 1: sorting by Wert reorders rows inside the group, never the groups.
    const before = (await paintedHeaders(page)).map((p) => p.id);
    await page.locator('[data-testid="risk-worklist-table"]').getByText('Wert', { exact: true }).first().click({ timeout: 20_000 });
    await page.waitForTimeout(1_500);
    expect((await paintedHeaders(page)).map((p) => p.id), 'row 1: a Wert sort leaves the group order').toEqual(before);
    await page.screenshot({ path: test.info().outputPath('orga-risks-open.png') });

    // Rows 1–4 again with the "Fertig > 30 T, nicht abger." tile selected.
    await page.getByText('Fertig > 30 T, nicht abger.', { exact: true }).first().click({ timeout: 30_000 });
    const wantF = oracleGroups(rows, 'fertigNichtAbgerechnet');
    await expect.poll(async () => (await paintedHeaders(page)).length, { timeout: 60_000 }).toBe(wantF.length);
    await page.waitForTimeout(1_500);
    compareHeaders('Fertig tile', await paintedHeaders(page), wantF);
    // The group opened above keeps its explicit open choice across a tile switch (by design: the
    // Duplikat tiles restore the list "exactly as it was"), so the only rows painted are ITS VOs.
    const openIds = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="risk-vo-row-"]')].map((e) => Number(e.getAttribute('data-testid')!.replace('risk-vo-row-', ''))));
    console.log(`  under the tile: ${openIds.length} rows painted, all from the group opened before (${g.name}): ${openIds.every((id) => g.vos.has(id))}`);
    expect(openIds.filter((id) => !g.vos.has(id)), 'row 4: every group the user did not open stays closed under the tile').toEqual([]);

    expect(blocked, 'no write was attempted (row 7, the download, is not run on production)').toEqual([]);
    await ctx.close();
  });
});
