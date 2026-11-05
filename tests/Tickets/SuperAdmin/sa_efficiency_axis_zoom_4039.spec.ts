import { test, expect, type Page } from '../../fixtures/session';
import { FlowBoardsSessionStatePage, DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';

/**
 * RC 3.16 #4039 — on the Therapeuten-Orga board the "Verlauf nach Gruppe" chart zooms its vertical axis
 * for "Effizienz": bottom = lowest − 5 and top = highest + 5, each rounded to the nearest 5 (halfway up),
 * always including the 85 % target line, never below 0 %; the other five metrics keep their axis.
 *
 * READ-ONLY. The board is opened on a chosen level / period / filter by seeding its own sessionStorage
 * state (#3761). The oracle is the chart's OWN `orga-trend` response, captured as it loads; the rule is
 * ported below (and checked against every row of AC2's table first). The painted axis is read from the
 * SVG: a straight-line fit of tick label value against pixel y, evaluated at the top and bottom
 * gridlines — the top tick label can be missing (PM: 0–105 % labelled only up to 100 %), the gridlines
 * cannot.
 */

const TARGET = 85;
const round5 = (x: number) => Math.floor(x / 5 + 0.5) * 5; // halfway rounds up
function expectedRange(values: (number | null | undefined)[]): [number, number] | null {
  const v = values.filter((x): x is number => x != null);
  if (!v.length) return null;
  const lo = Math.min(Math.max(0, round5(Math.min(...v) - 5)), TARGET);
  const hi = Math.max(round5(Math.max(...v) + 5), TARGET, Math.max(...v));
  return [lo, hi];
}

type Trend = { periodStart: string; gesamt: { efficiency: number | null }; teams: { teamId: number | null; teamName: string | null; efficiency: number | null }[] }[];
const seriesOf = (t: Trend, line: string) => t.map((p) => {
  if (line === 'Gesamt') return p.gesamt.efficiency;
  if (line === 'Ohne TO-Team') return p.teams.find((x) => x.teamId === null)?.efficiency ?? null;
  return p.teams.find((x) => `Team ${x.teamName}` === line)?.efficiency ?? null;
});

/** The chart under "Verlauf nach Gruppe": tick labels, gridline extent, the dashed target line. */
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
    // Value-axis labels sit LEFT of where the gridlines start; the month labels under the plot share the
    // left third of the chart and carry digits too ("Apr. 25"), so position — not content — tells them apart.
    const plotX = Math.min(...paths.filter((p) => p.r.height < 2 && p.r.width > sr.width * 0.5).map((p) => p.r.x));
    const left = texts.filter((t) => t.x < plotX && /\d/.test(t.s));
    (window as any).__dbg = paths.filter((p) => p.r.height < 2 && p.r.width > 50).map((p) => `${p.dash ? 'D' : '-'} ${p.d.slice(0, 50)} @${Math.round(p.r.x)},${Math.round(p.r.y)} w${Math.round(p.r.width)}`);
    const horizontal = paths.filter((p) => /^M[\d.]+ [\d.]+L[\d.]+ [\d.]+$/.test(p.d) && p.r.height < 2 && p.r.width > sr.width * 0.5);
    const grid = horizontal.filter((p) => !p.dash).map((p) => p.r.y + p.r.height / 2);
    const target = horizontal.filter((p) => p.dash).map((p) => p.r.y + p.r.height / 2);
    const right = texts.filter((t) => t.x > sr.x + sr.width * 0.8).map((t) => t.s);
    return { labels: left.map((t) => t.s), ticks: left.map((t) => ({ ...t, y: Math.round(t.y) })), grid, target, right, dbg: (window as any).__dbg as string[] };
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

/** Opens the Orga board with `slice` and returns the chart's own trend response. */
async function openOrga(page: Page, slice: Record<string, unknown>) {
  await page.setViewportSize({ width: 1920, height: 1200 });
  let trend: Trend | null = null; const urls: string[] = [];
  page.on('response', async (r) => {
    if (!r.url().includes('/kpis/management/orga-trend') || r.status() !== 200) return;
    urls.push(decodeURIComponent(r.url().split('.de')[1]));
    try { const b = await r.json(); trend = (b.member ?? b) as Trend; } catch { /* body gone */ }
  });
  const s = new FlowBoardsSessionStatePage(page);
  await s.seedSession();
  const full = { ...DEFAULT_SLICE, ...slice };
  await s.seedStorage({ 'flowBoards.selectedTab': JSON.stringify('therapeutenOrga'), 'flowBoards.filtersByTab': JSON.stringify({ management: full, therapeutenOrga: full, adminPerformance: full }) });
  await s.open();
  const heading = page.getByText('Verlauf nach Gruppe', { exact: true }).first();
  await heading.waitFor({ timeout: 240_000 });
  await heading.scrollIntoViewIfNeeded();
  // The trend computes for > 30 s uncached and the load balancer answers 504; the section then offers
  // "Erneut versuchen" — press it until the chart draws.
  await expect.poll(async () => {
    if (trend) return true;
    const retry = page.getByText('Erneut versuchen', { exact: true }).filter({ visible: true });
    if (await retry.count()) await retry.first().click({ timeout: 10_000 }).catch(() => {});
    return false;
  }, { timeout: 420_000, intervals: [15_000] }).toBe(true);
  await page.waitForTimeout(3_000);
  return { trend: () => trend!, urls };
}
/**
 * Clicks a control of the chart itself (a metric chip above it or a line chip below it). The same words
 * appear elsewhere on the board ("Effizienz" / "Behandlungszeit" in the Übersicht table), so the leaf is
 * taken from the band between the chart's heading and 200 px under the chart.
 */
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
const selectLine = chartControl;
async function checkLine(page: Page, trend: Trend, line: string, label: string) {
  const values = seriesOf(trend, line);
  const want = expectedRange(values);
  const drawn = values.filter((v): v is number => v != null);
  // Pixel → value carries ~0.5 units of rounding when the ticks are 25 or 30 points apart, so the axis
  // ends are compared to within 1 unit (the rule only ever produces multiples of 5).
  const near = (r: { lo: number; hi: number } | null) => !!r && !!want && Math.abs(r.lo - want[0]) <= 1 && Math.abs(r.hi - want[1]) <= 1;
  await expect.poll(async () => { const a = await readAxis(page); const r = a && axisRange(a); return near(r) ? want : r && [r.lo, r.hi]; },
    { timeout: 60_000, message: `${label} ${line}: axis` }).toEqual(want);
  const a = (await readAxis(page))!; const r = axisRange(a)!;
  console.log(`    ${label} · ${line}: values ${drawn.length ? `${Math.min(...drawn)} … ${Math.max(...drawn)}` : 'none'} (${values.length - drawn.length} empty) → expected ${want?.join('–')} · painted ${r.lo}–${r.hi} [${a.labels.join(', ')}] · target line at ${r.target.join(',') || '—'}`);
  expect(r.target.some((t) => Math.abs(t - TARGET) <= 1), `${line}: the dashed 85 % line is drawn`).toBe(true);
  expect(r.hi, `${line}: no point above the axis`).toBeGreaterThanOrEqual(Math.max(...drawn));
  expect(a.labels.every((l) => /^\d+,\d %$/.test(l)), `${line}: labels keep the "65,0 %" format`).toBe(true);
}

test.describe('#4039 the Effizienz trend chart zooms to the period', () => {
  test('AC2 — the ported rule reproduces every row of the ticket\'s table', { tag: ['@SuperAdmin', '@EfficiencyAxis4039', '@ReadOnly'] }, async () => {
    const table: [number, number, number, number][] = [
      [78, 90, 75, 95], [76, 88, 70, 95], [77.5, 92.5, 75, 100], [88, 97, 85, 100],
      [96, 98, 85, 105], [92, 104, 85, 110], [60, 72, 55, 85], [2, 10, 0, 85],
    ];
    for (const [lo, hi, a, b] of table) expect(expectedRange([lo, hi]), `${lo} … ${hi}`).toEqual([a, b]);
    expect(expectedRange([null, null]), 'no point → no zoom').toBeNull();
  });

  test('AC1/AC2/AC3 — März 2026 (Monat): every line under the chart gets its own range; AC4 empty periods ignored; AC5 other metrics unchanged', {
    tag: ['@SuperAdmin', '@EfficiencyAxis4039', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(900_000);
    const { trend, urls } = await openOrga(page, { level: 'monat', periodAnchor: '2026-03-15' });
    const t = trend();
    console.log(`  ${urls.at(-1)} → ${t[0].periodStart} … ${t.at(-1)!.periodStart}`);
    const lines = ['Gesamt', ...t[0].teams.filter((x) => x.teamId !== null).map((x) => `Team ${x.teamName}`), 'Ohne TO-Team'];
    for (const line of lines) {
      await selectLine(page, line);
      await checkLine(page, t, line, 'März 2026');
    }
    // AC4: "Ohne TO-Team" has empty periods; they are left out of the range (it would reach 0 otherwise).
    const ohne = seriesOf(t, 'Ohne TO-Team');
    expect(ohne.filter((v) => v == null).length, 'AC4 fixture: "Ohne TO-Team" has periods without Personio data').toBeGreaterThan(0);
    expect(expectedRange(ohne)![0], 'AC4: the empty periods do not pull the bottom to 0').toBeGreaterThan(0);
    // AC2 row-6 type: a line above 100 %.
    expect(lines.some((l) => seriesOf(t, l).some((v) => (v ?? 0) > 100)), 'a line above 100 % is in the window').toBe(true);

    // AC5: the other five metrics keep their axis (start at zero, no target line); back to Effizienz re-zooms.
    await selectLine(page, 'Gesamt');
    for (const m of ['Behandlungszeit', 'Personio-Stunden', 'Differenz', 'Krankenquote', 'Fehlquote']) {
      await chartControl(page, m);
      await expect.poll(async () => (await readAxis(page))?.labels.join('|') ?? '', { timeout: 60_000 }).toMatch(/^0(h 0m|,0 %)\|/);
      const a = (await readAxis(page))!;
      console.log(`    AC5 ${m}: labels ${a.labels.join(', ')}; dashed lines ${a.target.length}`);
      expect(a.labels[0], `${m}: the axis starts at zero, as before`).toMatch(/^0(h 0m|,0 %)$/);
      expect(a.target.length, `${m}: no target line`).toBe(0);
    }
    await chartControl(page, 'Effizienz');
    await checkLine(page, t, 'Gesamt', 'back to Effizienz');
  });

  for (const c of [
    { name: 'Oktober 2026 (Monat) — the floor at 0 % and the top raised to 85 %', slice: { level: 'monat', periodAnchor: '2026-10-15' } },
    { name: 'Woche to KW 11 2026, therapist filter Andreas Rosky', slice: { level: 'woche', periodAnchor: '2026-03-12', therapistId: 7 } },
    { name: 'Tag to 14.03.2026, therapist filter Andreas Rosky', slice: { level: 'tag', periodAnchor: '2026-03-14', therapistId: 7 } },
  ]) {
    test(`AC3 — ${c.name}`, { tag: ['@SuperAdmin', '@EfficiencyAxis4039', '@ReadOnly'] }, async ({ page }) => {
      test.setTimeout(900_000);
      const { trend, urls } = await openOrga(page, c.slice);
      console.log(`  ${urls.at(-1)}`);
      if ('therapistId' in c.slice) expect(urls.at(-1), 'the chart\'s own request is filtered').toContain(`therapist=${(c.slice as any).therapistId}`);
      await checkLine(page, trend(), 'Gesamt', c.name.split(' —')[0].split(',')[0]);
    });
  }

  test('AC4 — a filter with no Personio hours in all 12 periods: no zoom, the chart draws as before', { tag: ['@SuperAdmin', '@EfficiencyAxis4039', '@ReadOnly'] }, async ({ page }) => {
    test.setTimeout(900_000);
    const { trend, urls } = await openOrga(page, { level: 'monat', periodAnchor: '2026-03-15', therapistId: 91 });
    const t = trend();
    const values = seriesOf(t, 'Gesamt');
    console.log(`  ${urls.at(-1)}: ${values.filter((v) => v != null).length} of ${values.length} periods with a value`);
    test.skip(values.some((v) => v != null), 'therapist 91 has Personio hours in this window now');
    const a = await readAxis(page);
    console.log(`  axis labels ${JSON.stringify(a?.labels)}, dashed ${a?.target.length}`);
    expect(a?.labels.filter((l) => /%/.test(l)) ?? [], 'no zoomed axis is drawn').toEqual([]);
  });
});
