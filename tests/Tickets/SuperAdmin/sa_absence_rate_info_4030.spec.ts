import { test, expect, type Page } from '../../fixtures/session';
import { FlowBoardsSessionStatePage, DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';

/**
 * RC 3.17 #4030 (PR #4053) — an info icon after "Krankenquote" and "Urlaubsquote" on the Therapeuten-Orga KPI cards
 * and the Management "Ausfallzeiten" tiles explains how an absence day is counted; it shows on a percentage and on
 * the dash placeholder; "Fehlquote" / "Fehlquote gesamt" get none.
 * READ-ONLY: the boards are opened on October 2026 by seeding their own sessionStorage state (#3761); the
 * Management board with one therapist (the full board can exceed the 30 s limit on staging), and both boards with
 * therapist 351 "FT4121P17B TherB", who has no target hours, for the dash.
 */

const NOTE = 'Ein Fehltag zählt Wochenstunden ÷ 5 (Mo–Fr). Bei weniger als 5 Arbeitstagen pro Woche fällt die Quote etwas zu niedrig aus.';
const ICONS = {
  therapeutenOrga: { 'Krankenquote': 'kpi-krankenquote-info', 'Urlaubsquote': 'kpi-urlaubsquote-info', none: 'Fehlquote' },
  management: { 'Krankenquote': 'mgmt-kpi-krankenquote-info', 'Urlaubsquote': 'mgmt-kpi-urlaubsquote-info', none: 'Fehlquote gesamt' },
} as const;

async function open(page: Page, board: 'management' | 'therapeutenOrga', therapistId: number | null) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const s = new FlowBoardsSessionStatePage(page);
  await s.seedSession();
  const slice = { ...DEFAULT_SLICE, level: 'monat', periodAnchor: '2026-10-15', therapistId };
  await s.seedStorage({
    'flowBoards.selectedTab': JSON.stringify(board),
    'flowBoards.filtersByTab': JSON.stringify({ management: slice, therapeutenOrga: slice, adminPerformance: { ...DEFAULT_SLICE, periodAnchor: '2026-10-15' } }),
  });
  await s.open();
  const first = ICONS[board].Krankenquote;
  for (let i = 0; i < 3; i++) {
    if (await page.getByTestId(first).first().isVisible().catch(() => false)) break;
    const retry = page.getByText('Erneut versuchen', { exact: true }).filter({ visible: true });
    if (await retry.count()) await retry.first().click().catch(() => {});
    await page.getByTestId(first).first().waitFor({ timeout: 120_000 }).catch(() => {});
  }
  await expect(page.getByTestId(first).first()).toBeVisible({ timeout: 60_000 });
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

test.describe('#4030 Krankenquote / Urlaubsquote tiles explain how an absence day is counted', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(420_000);

  for (const [board, therapistId, label] of [['therapeutenOrga', null, 'Therapeuten-Orga, all therapists'], ['management', 270, 'Management, Merve Elbasan']] as const) {
    test(`AC1 + AC2 + AC3 — ${label}: icon after both labels, the full note on hover, none on "${ICONS[board].none}"`, {
      tag: ['@SuperAdmin', '@AbsenceRateInfo4030', '@ReadOnly'],
    }, async ({ page }) => {
      await open(page, board, therapistId);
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
    });
  }

  for (const board of ['therapeutenOrga', 'management'] as const) {
    test(`AC3 — ${board}: with no target hours (therapist 351) the tiles show the dash and keep the icon and note`, {
      tag: ['@SuperAdmin', '@AbsenceRateInfo4030', '@ReadOnly'],
    }, async ({ page }) => {
      await open(page, board, 351);
      for (const name of ['Krankenquote', 'Urlaubsquote'] as const) {
        const t = await tile(page, ICONS[board][name], name);
        const h = await hover(page, ICONS[board][name]);
        console.log(`  ${board} "${name}" (no target hours): tile "${t.card}"; note inside ${h.inside}`);
        expect(t.card, 'the dash placeholder, not a percentage').not.toMatch(/\d+,\d+\s*%/);
        expect(h.inside).toBe(true);
      }
    });
  }
});
