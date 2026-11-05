import { test, expect, type Page, type Browser } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';
import { prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4030 (PR #4053); staging: sa_absence_rate_info_4030.spec.ts.
 * An info icon after "Krankenquote" and "Urlaubsquote" (Therapeuten-Orga cards, Management "Ausfallzeiten" tiles)
 * explains how an absence day is counted; it shows on a percentage and on the dash; "Fehlquote" gets none.
 * STRICTLY READ-ONLY: the boards are opened on October 2026 by seeding their sessionStorage state (#3761), in a
 * context that answers every non-read API request itself. Therapists are picked live from the working-hours
 * payload: one with target hours for the Management board, one with none for the dash. No personal data logged.
 */

const NOTE = 'Ein Fehltag zählt Wochenstunden ÷ 5 (Mo–Fr). Bei weniger als 5 Arbeitstagen pro Woche fällt die Quote etwas zu niedrig aus.';
const ICONS = {
  therapeutenOrga: { 'Krankenquote': 'kpi-krankenquote-info', 'Urlaubsquote': 'kpi-urlaubsquote-info', none: 'Fehlquote' },
  management: { 'Krankenquote': 'mgmt-kpi-krankenquote-info', 'Urlaubsquote': 'mgmt-kpi-urlaubsquote-info', none: 'Fehlquote gesamt' },
} as const;

let rq: APIRequestContext; let tok = '';
let WITH_HOURS: number | null = null; let NO_HOURS: number | null = null;

async function open(browser: Browser, board: 'management' | 'therapeutenOrga', therapistId: number | null) {
  const s = await signedInReadOnly(browser, rq, { width: 1440, height: 900 });
  const slice = { ...DEFAULT_SLICE, level: 'monat', periodAnchor: '2026-10-15', therapistId };
  await s.page.addInitScript((seed: Record<string, string>) => { try { for (const [k, v] of Object.entries(seed)) sessionStorage.setItem(k, v); } catch { /* */ } }, {
    'flowBoards.selectedTab': JSON.stringify(board),
    'flowBoards.filtersByTab': JSON.stringify({ management: slice, therapeutenOrga: slice, adminPerformance: { ...DEFAULT_SLICE, periodAnchor: '2026-10-15' } }),
  });
  await s.page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
  const page = s.page;
  const first = ICONS[board].Krankenquote;
  for (let i = 0; i < 3; i++) {
    if (await page.getByTestId(first).first().isVisible().catch(() => false)) break;
    const retry = page.getByText('Erneut versuchen', { exact: true }).filter({ visible: true });
    if (await retry.count()) await retry.first().click().catch(() => {});
    await page.getByTestId(first).first().waitFor({ timeout: 120_000 }).catch(() => {});
  }
  await expect(page.getByTestId(first).first()).toBeVisible({ timeout: 60_000 });
  return s;
}

/** Label, icon and value of a tile, read from the icon's surroundings. */
async function tile(page: Page, testId: string, label: string) {
  const icon = page.getByTestId(testId).first();
  await icon.scrollIntoViewIfNeeded();
  return icon.evaluate((el, lbl) => {
    const ir = el.getBoundingClientRect();
    const leaves = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length);
    const lab = leaves.filter((e) => (e.textContent || '').trim() === lbl).map((e) => e.getBoundingClientRect())
      .sort((a, b) => Math.hypot(a.right - ir.left, a.y - ir.y) - Math.hypot(b.right - ir.left, b.y - ir.y))[0];
    // The tile's value: the leaf right under the label (same column), a percentage or the dash.
    // The label beside THIS icon: same line, ending just left of it ("Krankenquote" also appears elsewhere).
    const labLeaf = leaves.find((e) => {
      if ((e.textContent || '').trim() !== lbl) return false;
      const r = e.getBoundingClientRect();
      return Math.abs((r.y + r.height / 2) - (ir.y + ir.height / 2)) < 10 && ir.left - r.right >= -2 && ir.left - r.right < 20;
    });
    const lr = labLeaf?.getBoundingClientRect();
    const value = lr ? leaves.map((e) => ({ t: (e.textContent || '').trim(), r: e.getBoundingClientRect() }))
      .filter((x) => x.t && x.r.y > lr.bottom - 2 && x.r.y < lr.bottom + 70 && x.r.x < lr.right + 40 && x.r.right > lr.x - 10)
      .sort((a, b) => a.r.y - b.r.y)[0]?.t : null;
    const card = { innerText: value ?? '' } as { innerText: string };
    return { gap: lab ? Math.round(ir.left - lab.right) : null, sameRow: lab ? Math.abs((lab.y + lab.height / 2) - (ir.y + ir.height / 2)) < 10 : false, size: `${Math.round(ir.width)}×${Math.round(ir.height)}`, card: (card?.innerText || '').replace(/\s+/g, ' ').trim() };
  }, label);
}

/** Hover the icon and read the note box: its text and whether it lies inside the window. */
async function hover(page: Page, testId: string) {
  // The board keeps laying out while its sections load: re-measure and re-hover until the note shows.
  const note = page.getByText(NOTE, { exact: true }).filter({ visible: true }).first();
  for (let i = 0; i < 5 && !(await note.isVisible().catch(() => false)); i++) {
    await page.getByTestId(testId).first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(1_500);
    const box = (await page.getByTestId(testId).first().boundingBox())!;
    await page.mouse.move(5, 5);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await note.waitFor({ timeout: 4_000 }).catch(() => {});
  }
  await expect(note, `${testId}: the note on hover`).toBeVisible({ timeout: 5_000 });
  const r = (await note.boundingBox())!;
  const vw = page.viewportSize()!;
  const cut = await note.evaluate((e) => (e as HTMLElement).scrollWidth > (e as HTMLElement).clientWidth + 1 || (e as HTMLElement).scrollHeight > (e as HTMLElement).clientHeight + 1);
  await page.mouse.move(5, 5);
  await expect(note).toBeHidden({ timeout: 10_000 });
  return { inside: r.x >= 0 && r.y >= 0 && r.x + r.width <= vw.width && r.y + r.height <= vw.height, cut, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
}

test.describe('PRODUCTION #4030 Krankenquote / Urlaubsquote tiles explain how an absence day is counted', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(420_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const wh = await prodGet(rq, tok, '/kpis/management/working-hours?from=2026-10-01&to=2026-10-31', 'application/json');
    const flat = ((Array.isArray(wh) ? wh : wh.member) ?? []).flatMap((r: any) => r.rows ?? r.therapists ?? [r]);
    WITH_HOURS = flat.find((r: any) => (r.sollMinutes ?? 0) > 0 && (r.personioMinutes ?? 0) > 0)?.therapistId ?? null;
    NO_HOURS = flat.find((r: any) => !(r.sollMinutes > 0))?.therapistId ?? null;
    console.log(`  therapists: with target hours ${WITH_HOURS}, without ${NO_HOURS} (of ${flat.length})`);
  });
  test.afterAll(async () => { await rq?.dispose(); });

  for (const [board, pick, label] of [['therapeutenOrga', 'all', 'Therapeuten-Orga, all therapists'], ['management', 'with', 'Management, one therapist with target hours']] as const) {
    test(`AC1 + AC2 + AC3 — ${label}: icon after both labels, the full note on hover, none on "${ICONS[board].none}"`, {
      tag: ['@SuperAdmin', '@AbsenceRateInfo4030', '@ReadOnly'],
    }, async ({ browser }) => {
      const { ctx, page, unexpected } = await open(browser, board, pick === 'all' ? null : WITH_HOURS);
      try {
      for (const name of ['Krankenquote', 'Urlaubsquote'] as const) {
        const t = await tile(page, ICONS[board][name], name);
        const h = await hover(page, ICONS[board][name]);
        console.log(`  ${board} "${name}": icon ${t.size}, ${t.gap} px after the label, same row ${t.sameRow}; tile "${t.card}"; note at ${JSON.stringify(h.rect)}, inside ${h.inside}, cut ${h.cut}`);
        expect(t.sameRow, 'the icon sits on the label line').toBe(true);
        expect(t.gap!, 'directly after the label').toBeGreaterThanOrEqual(0);
        expect(t.gap!).toBeLessThan(20);
        expect(h.inside, 'the whole note is on screen').toBe(true);
        expect(h.cut).toBe(false);
      }
      const infos = await page.evaluate(() => [...document.querySelectorAll('[data-testid$="-info"]')].filter((e) => (e as HTMLElement).getClientRects().length).map((e) => e.getAttribute('data-testid')));
      console.log(`  ${board}: info icons on the page: ${JSON.stringify(infos)}`);
      expect(infos.filter((x) => /quote|fehl/i.test(x!)).sort(), 'only the two rate icons').toEqual([ICONS[board].Krankenquote, ICONS[board].Urlaubsquote].sort());
      expect(unexpected(), 'no write left the browser').toEqual([]);
      } finally { await ctx.close(); }
    });
  }

  for (const board of ['therapeutenOrga', 'management'] as const) {
    test(`AC3 — ${board}: with no target hours the tiles show the dash and keep the icon and note`, {
      tag: ['@SuperAdmin', '@AbsenceRateInfo4030', '@ReadOnly'],
    }, async ({ browser }) => {
      test.skip(!NO_HOURS, 'no therapist without target hours in October on production');
      const { ctx, page, unexpected } = await open(browser, board, NO_HOURS);
      try {
      for (const name of ['Krankenquote', 'Urlaubsquote'] as const) {
        const t = await tile(page, ICONS[board][name], name);
        const h = await hover(page, ICONS[board][name]);
        console.log(`  ${board} "${name}" (no target hours): tile "${t.card}"; note inside ${h.inside}`);
        expect(t.card, 'the dash placeholder, not a percentage').not.toMatch(/\d+,\d+\s*%/);
        expect(h.inside).toBe(true);
      }
      expect(unexpected(), 'no write left the browser').toEqual([]);
      } finally { await ctx.close(); }
    });
  }
});
