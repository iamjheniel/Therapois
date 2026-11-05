import { test, expect, type Page } from '../../fixtures/session';
import { ToRiskGroupingPage, TILES, type RiskRow } from '../../../Pages/superadmin/sa.to-risk-grouping.page';
import { DuplikatProcessPage, DUPLIKAT, STATUS_BACKGROUND } from '../../../Pages/superadmin/sa.duplikat-process.page';

/**
 * RC 3.16 #4050 — rows of the Therapeuten-Orga tile "Fertig > 30 T, nicht abger." show the VO's Duplikat
 * status as a read-only pill under "Sofort in Abrechnung geben", and the "Duplikat anfordern" link follows
 * the status (shown for none / Original liegt vor / Nicht möglich, hidden for the rest).
 *
 * The oracle is the board's own `/kpis/orga/risks` payload, whose rows carry `duplikatStatus`. One live VO
 * per status is read on screen through the row's test ids (`risk-vo-row-<id>`, `risk-line-<id>-<n>`,
 * `risk-duplikat-pill-<id>`, `risk-duplikat-request-<id>`).
 *
 * AC1–AC3 are read-only. AC4 WRITES through the board itself on the PM's #3827/#3503 fixture VO 3114-4
 * ("Original liegt vor"): "Duplikat anfordern" → Anfordern, the Duplikat list's dropdown → Versendet, then
 * back to "Original liegt vor" — the product's own way out — so the VO ends as it started (its log grows).
 */

type Want = { pill: boolean; link: boolean };
const RULE: Record<string, Want> = {
  none: { pill: false, link: true },
  Anfordern: { pill: true, link: false },
  Erhalten: { pill: true, link: false },
  Versendet: { pill: true, link: false },
  'Original liegt vor': { pill: true, link: true },
  'Nicht möglich': { pill: true, link: true },
  Verloren: { pill: true, link: false },
  Abgerechnet: { pill: true, link: false },
};
const AC4_VO = '3114-4';

type Row = RiskRow & { duplikatStatus?: string | null; voStatus?: string };

/** Searches the risk table for one VO, opens its therapist's group and reads its "Empfohlene Aktion". */
async function readRow(page: Page, row: Row) {
  const search = page.getByTestId('risk-worklist-search');
  await search.fill('');
  await search.fill(row.voNumber);
  const vo = page.getByTestId(`risk-vo-row-${row.prescriptionId}`);
  await expect.poll(async () => {
    if (await vo.isVisible().catch(() => false)) return true;
    const toggle = page.getByTestId(`risk-group-toggle-${row.therapistId}`);
    if (await toggle.isVisible().catch(() => false)) await toggle.click({ timeout: 10_000 }).catch(() => {});
    return false;
  }, { timeout: 120_000, intervals: [3_000], message: `${row.voNumber}: its row` }).toBe(true);
  return vo.evaluate((el, id) => {
    const pill = el.querySelector(`[data-testid="risk-duplikat-pill-${id}"]`) as HTMLElement | null;
    const link = el.querySelector(`[data-testid="risk-duplikat-request-${id}"]`) as HTMLElement | null;
    const lineOf = (n: Element | null) => n?.closest('[data-testid^="risk-line-"]') ?? null;
    const lines = [...el.querySelectorAll('[data-testid^="risk-line-"]')].map((l) => ({
      id: l.getAttribute('data-testid'), text: (l as HTMLElement).innerText.replace(/\s+/g, ' '),
      pills: l.querySelectorAll('[data-testid^="risk-duplikat-pill-"]').length,
    }));
    const s = pill ? getComputedStyle(pill) : null;
    return {
      pill: pill ? (pill.innerText || pill.textContent || '').trim() : null,
      background: s?.backgroundColor ?? null, color: pill ? getComputedStyle(pill.querySelector('*') ?? pill).color : null,
      cursor: s?.cursor ?? null, role: pill?.getAttribute('role') ?? null,
      link: !!link && link.offsetParent !== null, linkText: link?.innerText.trim() ?? null,
      pillLine: (lineOf(pill) as HTMLElement | null)?.innerText.replace(/\s+/g, ' ') ?? null,
      lines,
    };
  }, row.prescriptionId);
}

async function openTile(page: Page, p: ToRiskGroupingPage) {
  await page.setViewportSize({ width: 1920, height: 1200 });
  await p.openBoard('Therapeuten-Orga');
  await p.waitForRiskTable({ expectGroups: true });
  await page.getByTestId(`risk-tile-${TILES.fertig.key}`).click({ timeout: 30_000 });
  await p.waitForRiskTable({ expectGroups: true });
}

test.describe('#4050 the risk table shows a VO\'s Duplikat status', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1/AC2 — every status on the tile: the pill, its colour, and the "Duplikat anfordern" link as the table says; across the three topics', {
    tag: ['@SuperAdmin', '@RiskDuplikatPill4050', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(900_000);
    const p = new ToRiskGroupingPage(page.request, page);
    const rows = (await p.risks()).rows.filter((r) => r.tile === TILES.fertig.key) as Row[];
    // One VO per status, and for "none" and "Nicht möglich" one per topic (Fertig Behandelt / Abgebrochen / Abgelaufen).
    const picks: Row[] = [];
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.duplikatStatus ?? 'none'] = (counts[r.duplikatStatus ?? 'none'] ?? 0) + 1;
    console.log(`  tile rows ${rows.length}: ${JSON.stringify(counts)}`);
    for (const st of Object.keys(RULE)) {
      const mine = rows.filter((r) => (r.duplikatStatus ?? 'none') === st && r.therapistId);
      const topics = st === 'none' || st === 'Nicht möglich' ? ['Fertig Behandelt', 'Abgebrochen', 'Abgelaufen'] : [undefined];
      for (const t of topics) { const r = mine.find((x) => !t || x.voStatus === t); if (r) picks.push(r); }
    }
    expect(picks.length, 'at least six statuses have a live VO').toBeGreaterThanOrEqual(6);

    await openTile(page, p);
    const requests: string[] = [];
    page.on('request', (q) => { if (q.method() !== 'GET' && /duplikat-status/.test(q.url())) requests.push(q.url()); });
    const seen = new Set<string>();
    for (const r of picks) {
      const st = r.duplikatStatus ?? 'none';
      const got = await readRow(page, r);
      seen.add(st);
      console.log(`    ${r.voNumber} (${r.voStatus}) status ${st}: pill ${JSON.stringify(got.pill)} bg ${got.background} text ${got.color} · link ${got.link} · pill line "${got.pillLine?.slice(0, 80)}"`);
      const want = RULE[st];
      expect(!!got.pill, `${r.voNumber}: pill present for "${st}"`).toBe(want.pill);
      if (want.pill) {
        expect(got.pill, `${r.voNumber}: the pill names the status`).toBe(st);
        expect(got.pillLine, `${r.voNumber}: under "Sofort in Abrechnung geben"`).toContain('Sofort in Abrechnung geben');
        if (st !== DUPLIKAT.VERLOREN) expect(got.background, `${r.voNumber}: the Duplikat list's colour for "${st}"`).toBe(STATUS_BACKGROUND[st as keyof typeof STATUS_BACKGROUND]);
        // Read-only: clicking the pill sends nothing.
        await page.getByTestId(`risk-duplikat-pill-${r.prescriptionId}`).click({ timeout: 10_000 });
        await page.waitForTimeout(1_000);
      }
      expect(got.link, `${r.voNumber}: "Duplikat anfordern" for "${st}"`).toBe(want.link);
      if (want.link) expect(got.linkText).toBe('Duplikat anfordern');
    }
    console.log(`  statuses seen on screen: ${[...seen].join(', ')} (Versendet has no live VO → driven in AC4)`);
    expect(requests, 'a pill click sends nothing (read-only)').toEqual([]);
  });

  test('AC3 — a VO with several risk lines carries the pill only on its "Sofort in Abrechnung geben" line', {
    tag: ['@SuperAdmin', '@RiskDuplikatPill4050', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(900_000);
    const p = new ToRiskGroupingPage(page.request, page);
    const all = (await p.risks()).rows as Row[];
    const fertig = all.filter((r) => r.tile === TILES.fertig.key && r.duplikatStatus);
    const multi = fertig.find((r) => all.some((x) => x.prescriptionId === r.prescriptionId && x.tile !== TILES.fertig.key && x.tile !== 'duplikatOffen'));
    test.skip(!multi, 'no VO with a Duplikat status also carries another risk line');
    console.log(`  ${multi!.voNumber}: tiles ${all.filter((x) => x.prescriptionId === multi!.prescriptionId).map((x) => x.tile).join(', ')}, status ${multi!.duplikatStatus}`);
    await page.setViewportSize({ width: 1920, height: 1200 });
    await p.openBoard('Therapeuten-Orga');
    await p.waitForRiskTable({ expectGroups: true }); // no tile selected: every risk line of a VO shows
    const got = await readRow(page, multi!);
    for (const l of got.lines) console.log(`    ${l.id}: pills ${l.pills} · ${l.text.slice(0, 120)}`);
    expect(got.lines.length, 'the VO shows more than one line').toBeGreaterThan(1);
    const withPill = got.lines.filter((l) => l.pills > 0);
    expect(withPill.length, 'exactly one line carries the pill').toBe(1);
    expect(withPill[0].text, '…the "Sofort in Abrechnung geben" line').toContain('Sofort in Abrechnung geben');
    for (const l of got.lines.filter((x) => x.pills === 0)) expect(l.text, 'the other lines have no "Sofort in Abrechnung geben"').not.toContain('Sofort in Abrechnung geben');
  });

  test('AC4 (writes) — "Duplikat anfordern" and a status change in the Duplikat list show on the row without leaving the page', {
    tag: ['@SuperAdmin', '@RiskDuplikatPill4050', '@Mutating'],
  }, async ({ page }) => {
    test.setTimeout(1_200_000);
    const p = new ToRiskGroupingPage(page.request, page);
    const d = new DuplikatProcessPage(page);
    await d.connect();
    const row = (await p.risks()).rows.find((r) => r.voNumber === AC4_VO && r.tile === TILES.fertig.key) as Row | undefined;
    test.skip(!row, `${AC4_VO} is not on the tile`);
    const start = await d.duplikatStatusOf(row!.prescriptionId);
    expect(start, `${AC4_VO} starts at "Original liegt vor"`).toBe(DUPLIKAT.ORIGINAL_LIEGT_VOR);
    const posts: string[] = []; const navs: string[] = [];
    page.on('response', async (r) => { if (/duplikat-status/.test(r.url()) && r.request().method() === 'POST') posts.push(`${r.status()} ${r.request().postData()}`); });
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs.push(f.url()); });
    const waitRow = async (pill: string, link: boolean, what: string) => {
      await expect.poll(async () => { const g = await readRow(page, row!); return `${g.pill}|${g.link}`; }, { timeout: 180_000, intervals: [5_000], message: what }).toBe(`${pill}|${link}`);
    };
    /** In the Duplikat list (tile "Duplikat offen"), opens the VO's status dropdown and picks `status`. */
    const setInList = async (status: string) => {
      await page.getByTestId('risk-tile-duplikatOffen').click({ timeout: 30_000 });
      const r = page.getByTestId(`duplikat-row-${row!.prescriptionId}`);
      await r.waitFor({ timeout: 180_000 });
      const current = r.getByText(/^(Anfordern|Erhalten|Versendet)$/).filter({ visible: true }).first();
      await current.click({ timeout: 30_000 });
      await page.getByText(status, { exact: true }).filter({ visible: true }).last().click({ timeout: 30_000 });
      await expect.poll(() => d.duplikatStatusOf(row!.prescriptionId), { timeout: 60_000, message: `saved as ${status}` }).toBe(status);
      await page.getByTestId(`risk-tile-${TILES.fertig.key}`).click({ timeout: 30_000 });
    };
    try {
      await openTile(page, p);
      const url = page.url(); navs.length = 0;
      let g = await readRow(page, row!);
      console.log(`  start: pill ${g.pill}, link ${g.link}`);
      expect([g.pill, g.link]).toEqual([DUPLIKAT.ORIGINAL_LIEGT_VOR, true]);

      await page.getByTestId(`risk-duplikat-request-${row!.prescriptionId}`).click({ timeout: 30_000 });
      await waitRow(DUPLIKAT.ANFORDERN, false, 'after "Duplikat anfordern": pill Anfordern, link gone');
      console.log(`  after "Duplikat anfordern": ${posts.at(-1)}; URL unchanged ${page.url() === url}; navigations ${navs.length}`);

      await setInList(DUPLIKAT.VERSENDET);
      await waitRow(DUPLIKAT.VERSENDET, false, 'after the list set Versendet: pill Versendet, no link');
      g = await readRow(page, row!);
      console.log(`  after the Duplikat list → Versendet: ${posts.at(-1)}; pill ${g.pill} bg ${g.background}, link ${g.link}`);
      expect(g.background).toBe(STATUS_BACKGROUND.Versendet);

      await setInList(DUPLIKAT.ORIGINAL_LIEGT_VOR);
      await waitRow(DUPLIKAT.ORIGINAL_LIEGT_VOR, true, 'after the list set "Original liegt vor": pill and link back');
      console.log(`  after the Duplikat list → Original liegt vor: ${posts.at(-1)}; navigations ${navs.length}`);
      expect(page.url(), 'never left the page').toBe(url);
      expect(navs, 'no navigation').toEqual([]);
      expect(posts.every((x) => x.startsWith('200')), `every write 200: ${posts}`).toBe(true);
    } finally {
      if ((await d.duplikatStatusOf(row!.prescriptionId)) !== DUPLIKAT.ORIGINAL_LIEGT_VOR) {
        await d.dismiss(row!.prescriptionId, DUPLIKAT.ORIGINAL_LIEGT_VOR);
        console.log(`  cleanup: ${AC4_VO} → Original liegt vor`);
      }
    }
  });
});
