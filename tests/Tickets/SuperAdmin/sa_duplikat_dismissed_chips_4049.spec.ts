import { test, expect, type Page } from '../../fixtures/session';
import { FlowBoardsPage } from '../../../Pages/superadmin/sa.flow-boards.page';
import { DuplikatProcessPage, DUPLIKAT, type DuplikatRow, type DuplikatStatus } from '../../../Pages/superadmin/sa.duplikat-process.page';

/**
 * RC 3.17 #4049 (PR #4079) — the Ärzte-Management Duplikat list gains three chips, "Original liegt vor",
 * "Nicht möglich" and "Verloren"; "Alle Status" keeps today's population (the three open statuses + Abgerechnet).
 *
 * The oracle is the board's own endpoint, `GET /kpis/duplikat/worklist`, which now serves all seven statuses;
 * every chip's painted rows are compared with the served rows of that status (and with `entity=` for the
 * Gesellschaft picker). The Therapeuten-Orga lists are read to show they did not change.
 *
 * WRITES (AC3/AC4): one VO is moved through the row's own status dropdown on screen — from its dismissal to
 * "Anfordern" and back — so it ends where it started; each pick writes one Duplikat history entry.
 * The fixture is a QA record already in a dismissed status (99828-1 or another QA VO, read live).
 */

const OPEN_PLUS_BILLED: DuplikatStatus[] = [DUPLIKAT.ANFORDERN, DUPLIKAT.ERHALTEN, DUPLIKAT.VERSENDET, DUPLIKAT.ABGERECHNET];
const NEW_CHIPS: DuplikatStatus[] = [DUPLIKAT.ORIGINAL_LIEGT_VOR, DUPLIKAT.NICHT_MOEGLICH, DUPLIKAT.VERLOREN];
const CHIP_ORDER = ['Alle Status', 'Anfordern', 'Erhalten', 'Versendet', 'Abgerechnet', 'Original liegt vor', 'Nicht möglich', 'Verloren'];
const EMPTY = 'Keine VOs entsprechen den gewählten Filtern.';

const sorted = (a: number[]) => [...a].sort((x, y) => x - y);

async function openBoard(page: Page) {
  const boards = new FlowBoardsPage(page);
  await boards.open();
  await boards.openTab('Ärzte-Management');
  await expect(page.getByTestId(DuplikatProcessPage.UI.worklist)).toBeVisible({ timeout: 120_000 });
  await expect.poll(async () => (await page.locator('[data-testid^="duplikat-row-"]').count()), { timeout: 120_000 }).toBeGreaterThan(0);
  return boards;
}

async function chip(page: Page, label: string) {
  const id = label === 'Alle Status' ? DuplikatProcessPage.UI.chipAll : DuplikatProcessPage.UI.chip(label as DuplikatStatus);
  await page.getByTestId(id).click({ timeout: 15_000 });
  await page.waitForTimeout(1_000);
}

/** Painted rows once they stop changing. */
async function painted(page: Page, d: DuplikatProcessPage): Promise<number[]> {
  let last = ''; let same = 0;
  for (let i = 0; i < 40 && same < 2; i++) {
    const now = JSON.stringify(sorted(await d.paintedRowIds()));
    same = now === last ? same + 1 : 0; last = now;
    await page.waitForTimeout(500);
  }
  return JSON.parse(last);
}

test.describe('#4049 the Ärzte-Management Duplikat list shows dismissed and lost VOs on their own chips', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(400_000);

  test('AC1 + AC2 + AC6 — eight chips in order; every chip lists exactly its served VOs; dropdown vs read-only pill', {
    tag: ['@SuperAdmin', '@DuplikatChips4049', '@ReadOnly'],
  }, async ({ page }) => {
    const d = new DuplikatProcessPage(page);
    await d.connect();
    const served = await d.worklist();
    const by = (s: DuplikatStatus[]) => served.filter((r) => s.includes(r.duplikatStatus as DuplikatStatus)).map((r) => r.prescriptionId);
    const counts: Record<string, number> = {};
    served.forEach((r) => { counts[r.duplikatStatus ?? 'none'] = (counts[r.duplikatStatus ?? 'none'] ?? 0) + 1; });
    console.log(`  served ${served.length} rows: ${JSON.stringify(counts)}`);
    for (const s of NEW_CHIPS) expect(by([s]).length, `the endpoint now serves "${s}" rows`).toBeGreaterThan(0);

    await openBoard(page);
    const chips = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="duplikat-chip-"]')]
      .map((e) => ({ t: (e as HTMLElement).innerText.trim(), x: e.getBoundingClientRect().x })).sort((a, b) => a.x - b.x).map((c) => c.t));
    console.log(`  chips: ${chips.join(' · ')}`);
    expect(chips).toEqual(CHIP_ORDER);

    const press: string[] = [];
    page.on('request', (r) => { if (r.method() === 'POST' && /duplikat-status/.test(r.url())) press.push(r.url()); });

    for (const label of CHIP_ORDER) {
      await chip(page, label);
      const want = sorted(label === 'Alle Status' ? by(OPEN_PLUS_BILLED) : by([label as DuplikatStatus]));
      const got = await painted(page, d);
      console.log(`  "${label}": painted ${got.length}, served ${want.length}`);
      expect(got, `"${label}" lists exactly its VOs`).toEqual(want);
      if (label === 'Alle Status') {
        expect(got.filter((id) => by(NEW_CHIPS).includes(id)), '"Alle Status" holds no dismissed or lost VO').toEqual([]);
      }
      if (NEW_CHIPS.includes(label as DuplikatStatus) || label === DUPLIKAT.ABGERECHNET) {
        const cells = await Promise.all(got.slice(0, 6).map((id) => d.statusCellBackground(id)));
        const pills = cells.filter((c) => !c.interactive).length;
        console.log(`    status cells (first ${cells.length}): ${cells.map((c) => `${c.status}${c.interactive ? '▾' : '(pill)'}`).join(', ')}`);
        if (label === DUPLIKAT.VERLOREN || label === DUPLIKAT.ABGERECHNET) {
          expect(pills, `"${label}": a read-only pill`).toBe(cells.length);
          // AC6: pressing the pill changes nothing.
          await page.getByTestId(DuplikatProcessPage.UI.pill(got[0])).click({ force: true, timeout: 10_000 });
          await page.waitForTimeout(2_000);
        } else {
          expect(pills, `"${label}": the status dropdown`).toBe(0);
        }
      }
    }
    expect(press, 'AC6: no status request from a pill').toEqual([]);
  });

  test('AC3 + AC4 — picked in the row dropdown: a dismissal goes back to "Anfordern" and returns to "Alle Status"; picked again it leaves it', {
    tag: ['@SuperAdmin', '@DuplikatChips4049', '@Mutating'],
  }, async ({ page }) => {
    const d = new DuplikatProcessPage(page);
    await d.connect();
    const served = await d.worklist();
    // A QA record, preferably the PM's 99828-1, already at a dismissal.
    const pool = served.filter((r) => r.duplikatStatus === DUPLIKAT.ORIGINAL_LIEGT_VOR || r.duplikatStatus === DUPLIKAT.NICHT_MOEGLICH);
    const fx = pool.find((r) => r.voNumber === '99828-1') ?? pool.find((r) => /^(99|10|11|ZZ)/.test(r.voNumber));
    expect(fx, 'a QA VO at a dismissal').toBeTruthy();
    const start = fx!.duplikatStatus as DuplikatStatus;
    const logs0 = await d.logCount(fx!.prescriptionId);
    console.log(`  fixture ${fx!.voNumber} (${fx!.prescriptionId}) at "${start}", ${logs0} history entries`);

    await openBoard(page);
    const pick = async (from: string, to: string) => {
      const row = page.getByTestId(DuplikatProcessPage.UI.row(fx!.prescriptionId));
      await expect(row).toBeVisible({ timeout: 30_000 });
      await row.getByText(from, { exact: true }).last().click({ timeout: 15_000 });
      const req = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/prescriptions/${fx!.prescriptionId}/duplikat-status`), { timeout: 30_000 });
      await page.getByText(to, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
      const res = await req;
      console.log(`    "${from}" → "${to}": ${res.status()} ${res.request().postData()}`);
      expect(res.status()).toBe(200);
      await page.waitForTimeout(2_000);
    };
    const on = async (label: string) => { await chip(page, label); return (await painted(page, d)).includes(fx!.prescriptionId); };

    try {
      await chip(page, start);
      // AC3: from the dismissal chip to "Anfordern".
      await pick(start, DUPLIKAT.ANFORDERN);
      expect(await on(start), 'left its dismissal chip').toBe(false);
      expect(await on(DUPLIKAT.ANFORDERN), 'shows on "Anfordern"').toBe(true);
      expect(await on('Alle Status'), 'back in "Alle Status"').toBe(true);
      // AC4: picked in "Alle Status" back to the dismissal.
      await pick(DUPLIKAT.ANFORDERN, start);
      expect(await on('Alle Status'), 'left "Alle Status"').toBe(false);
      expect(await on(start), 'shows on its dismissal chip again').toBe(true);
    } finally {
      const now = await d.duplikatStatusOf(fx!.prescriptionId);
      if (now !== start) { await d.setStatusOk(fx!.prescriptionId, start); }
      console.log(`  fixture back at "${await d.duplikatStatusOf(fx!.prescriptionId)}"; history ${logs0} → ${await d.logCount(fx!.prescriptionId)}`);
    }
    expect(await d.duplikatStatusOf(fx!.prescriptionId)).toBe(start);
  });

  test('AC5 — search, region and the header Gesellschaft narrow the new chips; a chip with no match says so; history kept', {
    tag: ['@SuperAdmin', '@DuplikatChips4049', '@ReadOnly'],
  }, async ({ page }) => {
    const d = new DuplikatProcessPage(page);
    await d.connect();
    const served = await d.worklist();
    const boards = await openBoard(page);
    const search = page.getByTestId('duplikat-worklist-search');

    // Search on each new chip: a VO number of that chip narrows to it; then a nonsense term empties the chip.
    for (const s of NEW_CHIPS) {
      const rows = served.filter((r) => r.duplikatStatus === s);
      await chip(page, s);
      await search.fill(rows[0].voNumber);
      await page.waitForTimeout(1_500);
      const got = await painted(page, d);
      const want = sorted(rows.filter((r) => r.voNumber.includes(rows[0].voNumber)).map((r) => r.prescriptionId));
      console.log(`  "${s}" search ${rows[0].voNumber}: ${got.join(',')}`);
      expect(got).toEqual(want);
      // history link kept
      await expect(page.getByTestId(DuplikatProcessPage.UI.historyToggle(rows[0].prescriptionId))).toBeVisible();
      await search.fill('zzz-kein-treffer-4049');
      await expect(page.getByText(EMPTY, { exact: true }).first(), `"${s}": empty message`).toBeVisible({ timeout: 15_000 });
      await search.fill('');
      await page.waitForTimeout(1_000);
    }

    // Region: the region with the most rows on "Original liegt vor".
    const olv = served.filter((r) => r.duplikatStatus === DUPLIKAT.ORIGINAL_LIEGT_VOR && r.region);
    const region = [...new Set(olv.map((r) => r.region!))].sort((a, b) => olv.filter((r) => r.region === b).length - olv.filter((r) => r.region === a).length)[0];
    await chip(page, DUPLIKAT.ORIGINAL_LIEGT_VOR);
    await page.getByText('Alle Regionen', { exact: true }).filter({ visible: true }).first().click({ timeout: 15_000 });
    await page.getByText(region, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    await page.waitForTimeout(2_000);
    for (const s of NEW_CHIPS) {
      await chip(page, s);
      const got = await painted(page, d);
      const want = sorted(served.filter((r) => r.duplikatStatus === s && r.region === region).map((r) => r.prescriptionId));
      const empty = await page.getByText(EMPTY, { exact: true }).filter({ visible: true }).count();
      console.log(`  region "${region}" on "${s}": painted ${got.length}, served ${want.length}${want.length ? '' : `, empty message ${empty}`}`);
      expect(got).toEqual(want);
      if (!want.length) expect(empty).toBeGreaterThan(0);
    }
    await page.getByText(region, { exact: true }).filter({ visible: true }).first().click({ timeout: 15_000 });
    await page.getByText('Alle Regionen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });

    // Header Gesellschaft: the board's own request carries entity=<id>; each new chip equals that answer.
    const entityRead = page.waitForRequest((r) => /\/kpis\/duplikat\/worklist\?.*entity=(\d+)/.test(r.url()), { timeout: 60_000 });
    await boards.selectGesellschaft('Curano Berlin-Brandenburg GmbH');
    const entityId = Number((await entityRead).url().match(/entity=(\d+)/)![1]);
    const scoped = await d.worklist(entityId);
    await page.waitForTimeout(3_000);
    for (const s of NEW_CHIPS) {
      await chip(page, s);
      const got = await painted(page, d);
      const want = sorted(scoped.filter((r) => r.duplikatStatus === s).map((r) => r.prescriptionId));
      console.log(`  Gesellschaft ${entityId} on "${s}": painted ${got.join(',') || '-'}; served ${want.join(',') || '-'}`);
      expect(got).toEqual(want);
    }
    expect(scoped.length, 'the Gesellschaft narrows the list').toBeLessThan(served.length);
  });

  test('Out of scope — the Therapeuten-Orga lists are unchanged: open list = "Alle Status", Verloren tile = the chip', {
    tag: ['@SuperAdmin', '@DuplikatChips4049', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const d = new DuplikatProcessPage(page);
    await d.connect();
    const served = await d.worklist();
    const orga = await d.orgaRisks();
    const open = orga.rows.filter((r: DuplikatRow) => r.tile === 'duplikatOffen').map((r) => r.prescriptionId);
    const lost = orga.rows.filter((r: DuplikatRow) => r.tile === 'duplikatVerloren').map((r) => r.prescriptionId);
    const dismissed = served.filter((r) => r.duplikatStatus === DUPLIKAT.ORIGINAL_LIEGT_VOR || r.duplikatStatus === DUPLIKAT.NICHT_MOEGLICH).map((r) => r.prescriptionId);
    console.log(`  Orga: duplikatOffen ${open.length} rows, duplikatVerloren ${lost.length}; Ärzte "Alle Status" ${served.filter((r) => OPEN_PLUS_BILLED.includes(r.duplikatStatus as DuplikatStatus)).length}, Verloren ${served.filter((r) => r.duplikatStatus === DUPLIKAT.VERLOREN).length}`);
    expect(open.filter((id) => dismissed.includes(id)), 'no dismissed VO on the Orga list').toEqual([]);
    expect(lost.every((id) => served.find((r) => r.prescriptionId === id)?.duplikatStatus === DUPLIKAT.VERLOREN), 'the Orga Verloren tile holds only Verloren VOs').toBe(true);
  });
});
