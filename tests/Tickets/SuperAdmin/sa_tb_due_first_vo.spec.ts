import { test, expect } from '../../fixtures/session';
import {
  API_BASE,
  MOVING_FOLLOWUP,
  NOT_SHOWN_STATUSES,
  TbDueFirstVoApi,
  captureBoardResponses,
  countsAsReportsDueHint,
  flatten,
  isReportDue,
  isReportDuePreFix,
  isTBDue,
  isTBDuePreFix,
  isTbDueRow,
  oldBoardHighlightedNames,
  openOldBoard,
  paintedV2Rows,
  showsBadge,
  type Row,
} from '../../../Pages/therapist/therapist.tb-due-first-vo.page';
import { UntreatedDaysPage } from '../../../Pages/therapist/therapist.untreated-days.page';
import { TherapistBoardV2Page } from '../../../Pages/therapist/therapist.board-v2.page';
import { mintUiSession, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3982 (PR #4021) — no "TB fällig" prompt on a new patient's first VO that was never treated.
 *
 * Read-only except ONE test (`@Mutating`, AC4): it documents a treatment on the untreated first VO
 * 117003-1 through `POST /activities/bulk` and deletes it again (`DELETE /activities/{id}` → 204),
 * the same round trip #3961 AC5 uses. Everything else is GETs, navigation, search and the Hinweise
 * entry's own client-side "Diese anzeigen" filter.
 *
 * The board under test is the PM's: therapist **Inga Zander** (user 238), which holds the ticket's
 * fixtures 103457-1 / 103458-1, the PM's 117002-1 / 117003-1, and the controls 8464-2, 8466-2,
 * 9353-1, 9276-1 and 115400-2. Every fixture's state is read from the payload, never assumed —
 * 103458-1 and 117002-1 were both treated during the PM's run, so they are no longer AC1 cases but
 * AC4 ones.
 */

const THERAPIST = 'Inga Zander';

/** AC1: the ticket's own VO, and the PM's untouched one. Each must still be a first VO, never treated. */
const AC1_FIXTURES = ['103457-1', '117003-1'];
/** AC3: controls that must keep their prompt, each for a different row of AC3's table. */
const AC3_CONTROLS: [string, string][] = [
  ['8464-2', 'has a previous VO in the follow-up chain (8464-1)'],
  ['8466-2', 'has a previous VO, itself an imported one (8466-1)'],
  ['115400-2', 'the patient has an earlier, UNLINKED, treated VO (115400-1)'],
  ['9353-1', 'a first VO with documented treatments (3)'],
  ['9276-1', 'a first VO with documented treatments (4)'],
];
/** AC4 already on record: first VOs the PM treated once during their run (12 Oct). */
const AC4_ON_RECORD = ['103458-1', '117002-1'];
/** AC4's live round trip — the PM left it untouched. */
const AC4_FIXTURE = '117003-1';

const byNumber = (rows: Row[], n: string) => rows.find((r) => r.number === n);

test.describe('#3982 no "TB fällig" prompt on a new patient\'s first, never-treated VO', () => {
  test.describe.configure({ mode: 'serial' });

  let api: TbDueFirstVoApi;
  let therapistId: number;
  let rows: Row[];

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000); // must be inside beforeAll — a describe-level timeout does not reach it
    api = new TbDueFirstVoApi(await playwright.request.newContext());
    therapistId = await api.userId(THERAPIST);
    rows = await api.board(therapistId);
    console.log(`[#3982] ${THERAPIST} = user ${therapistId}; board payload ${rows.length} rows`);
  });

  test('DEPLOYED — every board row carries the new boolean, and all three app readers ship the exclusion', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async ({ request }) => {
    const types = new Set(rows.map((r) => typeof r.isFirstVoNeverTreated));
    console.log(`[#3982] flag types ${JSON.stringify([...types])}; true on ${rows.filter((r) => r.isFirstVoNeverTreated).length} of ${rows.length}`);
    // A new transient field in `therapist-board:read`: its presence on every row is the API probe.
    expect([...types], 'isFirstVoNeverTreated is a boolean on EVERY row').toEqual(['boolean']);
    expect(rows.some((r) => r.isFirstVoNeverTreated === true), 'some row is flagged').toBe(true);
    expect(rows.some((r) => r.isFirstVoNeverTreated === false), 'some row is not').toBe(true);

    // The app half is frontend-only, so `/status` cannot answer for it (#3705) — read the served bundle.
    // Property names survive minification; the three function bodies are matched with their variables.
    const index = await (await request.get('https://staging.therapios.de/')).text();
    const entry = index.match(/src="(\/_expo\/static\/js\/web\/entry-[^"]+\.js)"/)?.[1];
    expect(entry, 'entry bundle').toBeTruthy();
    const js = await (await request.get(`https://staging.therapios.de${entry}`, { timeout: 120_000 })).text();
    const reportDue = /'Yes'===(\w)\.action&&!\w+\.includes\(\1\.followupStatus\)&&!\1\.isFirstVoNeverTreated/;
    const tbDue = /'Yes'===(\w)\.action&&null!=\1\.followupStatus[^}]{0,400}&&!\1\.isFirstVoNeverTreated/;
    const optimistic = /activityCount:\(\w+\.activityCount\?\?0\)\+\w+,isFirstVoNeverTreated:!1/;
    console.log(`[#3982] ${entry}: isReportDue ${reportDue.test(js)}, old-board isTBDue ${tbDue.test(js)}, offline optimistic reset ${optimistic.test(js)}`);
    expect(reportDue.test(js), 'T Board isReportDue (badge, rail, Hinweise) carries the exclusion').toBe(true);
    expect(tbDue.test(js), 'old board isTBDue (banner + highlight) carries the exclusion').toBe(true);
    expect(optimistic.test(js), 'a treatment saved on the board clears the flag in the cache (AC4 without refresh)').toBe(true);
    expect((await request.get(`${API_BASE}/status`)).ok()).toBe(true);
  });

  test('the served flag IS #3961\'s definition — ported from the DQL and compared on every row', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    const oracle = await api.oracle(rows);
    const mismatches = rows.filter((r) => oracle.get(r.id) !== r.isFirstVoNeverTreated);
    for (const r of mismatches) {
      console.log(`[#3982]   MISMATCH ${r.number} served=${r.isFirstVoNeverTreated} ported=${oracle.get(r.id)} (${r.treatmentStatus}, ${r.activityCount} sessions)`);
    }
    const t = rows.filter((r) => oracle.get(r.id)).length;
    console.log(`[#3982] ${rows.length} rows: ported first-VO-never-treated ${t}, served ${rows.filter((r) => r.isFirstVoNeverTreated).length}, mismatches ${mismatches.length}`);
    // Anti-vacuity: both outcomes must occur, and the discriminating kind (switch on, follow-up in motion).
    expect(t).toBeGreaterThan(0);
    expect(rows.length - t).toBeGreaterThan(0);
    expect(mismatches.map((r) => r.number)).toEqual([]);
  });

  test('AC1 + AC3 on the payload — fixtures carry the state the ACs need; the prompt rule drops exactly the flagged rows', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async () => {
    for (const n of AC1_FIXTURES) {
      const r = byNumber(rows, n);
      expect(r, `${n} on the board`).toBeTruthy();
      console.log(`[#3982]   AC1 ${n}: ${r!.treatmentStatus}, action ${r!.action}, follow-up ${r!.followupStatus}, ${r!.activityCount} sessions, flag ${r!.isFirstVoNeverTreated}`);
      // The pre-fix rule fires on it — otherwise its absence of a prompt proves nothing.
      expect(isReportDuePreFix(r!), `${n} would have prompted before the fix`).toBe(true);
      expect(isTBDuePreFix(r!), `${n} would have been in the old banner`).toBe(true);
      expect(r!.isFirstVoNeverTreated, `${n} is a first VO, never treated`).toBe(true);
      expect(isReportDue(r!), `${n}: no badge / edge / Hinweise entry`).toBe(false);
      expect(isTBDue(r!), `${n}: not in the old banner, not highlighted`).toBe(false);
    }
    for (const [n, why] of AC3_CONTROLS) {
      const r = byNumber(rows, n);
      expect(r, `${n} on the board`).toBeTruthy();
      console.log(`[#3982]   AC3 ${n} (${why}): action ${r!.action}, follow-up ${r!.followupStatus}, ${r!.activityCount} sessions, flag ${r!.isFirstVoNeverTreated}`);
      expect(r!.isFirstVoNeverTreated, `${n} is not a first never-treated VO`).toBe(false);
      expect(isReportDue(r!), `${n} keeps its prompt`).toBe(true);
    }
    // The whole board: exactly the flagged rows leave the prompt, nothing else moves.
    const before = rows.filter(isReportDuePreFix);
    const after = rows.filter(isReportDue);
    const dropped = before.filter((r) => !after.includes(r));
    console.log(`[#3982] prompt rule: pre-fix ${before.length} -> now ${after.length}; dropped ${dropped.map((r) => r.number).join(', ')}`);
    expect(dropped.length, 'the fix must drop something on this board').toBeGreaterThan(0);
    expect(dropped.every((r) => r.isFirstVoNeverTreated === true)).toBe(true);
    expect(after.every((r) => r.isFirstVoNeverTreated === false)).toBe(true);
  });

  test('AC2 — the flag does not depend on the follow-up status, so the prompt stays away in all five', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async () => {
    // The definition (VO chain + the patient's earlier VOs + documented treatments) reads no follow-up
    // status — so the flag is the same whatever the status, and the predicate is what AC2 is about.
    const flaggedStatuses: Record<string, number> = {};
    for (const r of rows.filter((x) => x.isFirstVoNeverTreated)) {
      const k = r.followupStatus ?? '(none)';
      flaggedStatuses[k] = (flaggedStatuses[k] ?? 0) + 1;
    }
    console.log('[#3982] follow-up status of flagged rows:', JSON.stringify(flaggedStatuses));
    expect(Object.keys(flaggedStatuses).length, 'flagged rows span several follow-up statuses').toBeGreaterThan(2);

    const fixture = byNumber(rows, AC1_FIXTURES[0])!;
    for (const s of MOVING_FOLLOWUP) {
      const flagged = { ...fixture, followupStatus: s };
      expect(isReportDuePreFix(flagged), `${s}: showed before`).toBe(true);
      expect(isReportDue(flagged), `${s}: T Board shows nothing`).toBe(false);
      expect(isTBDue(flagged), `${s}: old board shows nothing`).toBe(false);
      // AC3's last row, unchanged: a non-flagged VO in a moving status still prompts.
      expect(isReportDue({ ...flagged, isFirstVoNeverTreated: false }), `${s}: an ordinary VO still prompts`).toBe(true);
    }
    // AC3 row 4, unchanged: the settled statuses never prompt, flag or no flag.
    for (const s of [undefined, 'no_follow_up', 'received', 'deceased', 'paused_by_doctor']) {
      expect(isReportDue({ action: 'Yes', followupStatus: s, isFirstVoNeverTreated: false }), `${s}`).toBe(false);
    }
  });

  test('AC4 on record — the PM\'s first VOs that got a treatment are prompted again', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async () => {
    for (const n of AC4_ON_RECORD) {
      const r = byNumber(rows, n);
      expect(r, `${n} on the board`).toBeTruthy();
      console.log(`[#3982]   ${n}: ${r!.activityCount} session(s), follow-up ${r!.followupStatus}, flag ${r!.isFirstVoNeverTreated}`);
      expect(r!.activityCount, `${n} has been treated`).toBeGreaterThan(0);
      expect(r!.isFirstVoNeverTreated).toBe(false);
      expect(isReportDue(r!), `${n} prompts again`).toBe(true);
    }
  });

  test('AC4 live — a documented treatment brings the prompt back; deleting it takes it away again', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@Mutating'],
  }, async () => {
    test.setTimeout(300_000);
    const vo = await api.voByNumber(AC4_FIXTURE);
    test.skip(!vo, `${AC4_FIXTURE} is gone`);
    const existing = (await api.get(`/activities?itemsPerPage=50&prescription=${vo.id}`)).member ?? [];
    test.skip(existing.length > 0, `${AC4_FIXTURE} already has a documented session — no longer the AC4 starting state`);
    const start = byNumber(await api.board(therapistId), AC4_FIXTURE)!;
    expect(start.isFirstVoNeverTreated, 'before: first VO, never treated').toBe(true);
    expect(isReportDue(start), 'before: no prompt').toBe(false);

    let created: number | undefined;
    try {
      // The Doku modal's shape; `type: notes` matters — a row without it is not a documented treatment.
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
      const r = await api.post('/activities/bulk', [{
        prescription: `/prescriptions/${vo.id}`, therapist: `/users/${therapistId}`,
        date: day, treatmentType: 'done', type: 'notes', notes: 'QA #3982 AC4 Testbehandlung',
      }]);
      expect(r.status(), await r.text()).toBe(200);
      created = (await r.json())[0].id;
      const after = byNumber(await api.board(therapistId), AC4_FIXTURE)!;
      console.log(`[#3982] documented activity ${created}: flag ${after.isFirstVoNeverTreated}, sessions ${after.activityCount}, follow-up ${after.followupStatus}`);
      expect(after.isFirstVoNeverTreated, 'AC4: once treated it is no first never-treated VO').toBe(false);
      expect(isReportDue(after), 'AC4: the prompt is back (badge)').toBe(true);
      expect(isTBDue(after), 'AC4: and in the old board\'s rule').toBe(true);
    } finally {
      if (created) expect((await api.delete(`/activities/${created}`)).status(), 'treatment removed').toBe(204);
    }
    const restored = byNumber(await api.board(therapistId), AC4_FIXTURE)!;
    expect(restored.isFirstVoNeverTreated, 'restored: flagged again').toBe(true);
    expect(isReportDue(restored), 'restored: no prompt').toBe(false);
  });

  test('AC1 on the T Board — the Hinweise entry, its filter, the badge and the edge agree with the payload', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await mintUiSession(page, STAGING_CREDENTIALS.superadmin);
    const seen = captureBoardResponses(page);
    const ud = new UntreatedDaysPage(page);
    const board = new TherapistBoardV2Page(page);
    await ud.open({ therapist: THERAPIST });
    const url = [...seen.keys()].find((u) => u.includes(`therapist=${therapistId}`) && !u.includes('shared=') && !u.includes('view='));
    expect(url, 'the board\'s own payload').toBeTruthy();
    const painted = flatten(seen.get(url!)).filter((r) => !NOT_SHOWN_STATUSES.includes(r.treatmentStatus));

    const expected = painted.filter(countsAsReportsDueHint);
    const preFix = painted.filter((r) => !r.hasActivityDatedToday && isReportDuePreFix(r));
    await board.openHinweise();
    const headline = (await board.hinweiseHeadlines()).find((h) => /Therapieberichte? fällig/.test(h)) ?? '';
    const count = Number(headline.match(/^(\d+)/)?.[1] ?? 0);
    console.log(`[#3982] Hinweise: ${JSON.stringify(headline)}; computed ${expected.length} (${expected.map((r) => r.number).join(', ')}); pre-fix rule ${preFix.length}`);
    expect(count, 'the entry counts exactly the payload\'s report-due rows').toBe(expected.length);
    expect(preFix.length, 'the pre-fix rule would count more — the number moved').toBeGreaterThan(count);

    // Pick the "Diese anzeigen" on the SAME LINE as this headline. Not by headline index: the
    // 14+-days headline wraps over two lines and drops out of `hinweiseHeadlines()`, so an index
    // taken from there clicks the NEXT section's button (the expiry hint) — how this test first failed.
    const head = await page.getByText(/^\d+ Therapieberichte? fällig$/).first().boundingBox();
    const buttons = page.getByRole('button', { name: 'Diese anzeigen', exact: true });
    const ys = await buttons.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2));
    const mid = head!.y + head!.height / 2;
    const index = ys.reduce((best, y, i) => (Math.abs(y - mid) < Math.abs(ys[best] - mid) ? i : best), 0);
    await buttons.nth(index).click({ timeout: 30_000 });
    await expect.poll(async () => (await paintedV2Rows(page)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    // The board's own heading counts the filtered VOs ("11 VOs · 5 aktiv").
    await expect(page.getByText(new RegExp(`^${count} VOs · \\d+ aktiv$`)).first()).toBeVisible({ timeout: 30_000 });
    // The Hinweise panel stays open after "Diese anzeigen" and swallows the next click — close it,
    // then open the inactive section, which ships collapsed (the filter's rows live in both).
    await page.keyboard.press('Escape');
    await expect(page.getByText(/^\d+ Therapieberichte? fällig$/)).toBeHidden({ timeout: 15_000 });
    if ((await paintedV2Rows(page)).length < count) await ud.expandGroup('Inaktive Patienten');
    await expect.poll(async () => (await paintedV2Rows(page)).length, { timeout: 60_000 }).toBe(count);
    const listed = await paintedV2Rows(page);
    console.log('[#3982] filter lists:', JSON.stringify(listed));
    expect(listed.map((r) => r.vo).sort()).toEqual(expected.map((r) => r.number).sort());
    for (const r of listed) {
      expect(r.badge, `${r.vo} carries "TB fällig"`).toBe(true);
      expect(r.edge, `${r.vo} carries the yellow edge`).toBe(true);
    }
    for (const n of AC1_FIXTURES) expect(listed.some((r) => r.vo === n), `${n} is not in the filter`).toBe(false);
  });

  test('AC1 on the T Board — searched one by one, the fixtures show no badge and no edge; the controls do', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await mintUiSession(page, STAGING_CREDENTIALS.superadmin);
    const ud = new UntreatedDaysPage(page);
    const board = new TherapistBoardV2Page(page);
    await ud.open({ therapist: THERAPIST });
    const cases = [...AC1_FIXTURES, ...AC3_CONTROLS.map(([n]) => n), ...AC4_ON_RECORD];
    for (const n of cases) {
      const r = byNumber(rows, n)!;
      await board.search(n);
      const find = async () => (await paintedV2Rows(page)).find((x) => x.vo === n);
      let row = await expect.poll(find, { timeout: 20_000 }).toBeTruthy().then(find, () => undefined);
      if (!row) {
        await ud.expandGroup('Inaktive Patienten');
        row = await expect.poll(find, { timeout: 30_000 }).toBeTruthy().then(find, () => undefined);
      }
      const wantBadge = showsBadge(r);
      const wantEdge = !r.hasActivityDatedToday && isReportDue(r);
      console.log(`[#3982]   ${n.padEnd(9)} ${r.section}/${r.kind} painted=${Boolean(row)} badge ${row?.badge} (want ${wantBadge}), edge ${row?.edge} (want ${wantEdge})`);
      expect(row, `${n} is painted after the search`).toBeTruthy();
      expect(row!.badge, `${n} badge`).toBe(wantBadge);
      expect(row!.edge, `${n} edge`).toBe(wantEdge);
      await board.clearSearch();
    }
  });

  test('AC1 on the old board (/v1/therapist) — the banner count, its list and the yellow highlight', {
    tag: ['@SuperAdmin', '@TbDueFirstVo', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await mintUiSession(page, STAGING_CREDENTIALS.superadmin);
    await page.setViewportSize({ width: 1600, height: 1000 });
    const seen = captureBoardResponses(page);
    await openOldBoard(page, THERAPIST);
    await expect.poll(() => [...seen.keys()].some((u) => u.includes(`therapist=${therapistId}`) && !u.includes('shared=')), { timeout: 60_000 }).toBe(true);
    const url = [...seen.keys()].find((u) => u.includes(`therapist=${therapistId}`) && !u.includes('shared=') && !u.includes('view='))!;
    const old = flatten(seen.get(url));
    // The banner counts `active` groups' `prescriptions` only.
    const bannerRows = old.filter((r) => r.section === 'active' && r.kind === 'prescriptions');
    const expected = bannerRows.filter(isTBDue);
    const preFix = bannerRows.filter(isTBDuePreFix);

    const banner = page.getByText(/TB fällig \(\d+\)/).first();
    await expect(banner).toBeVisible({ timeout: 60_000 });
    const n = Number((await banner.innerText()).match(/\((\d+)\)/)?.[1]);
    console.log(`[#3982] old banner "TB fällig (${n})"; computed ${expected.length} (${expected.map((r) => r.number).join(', ')}); pre-fix ${preFix.length} (${preFix.map((r) => r.number).join(', ')})`);
    expect(n).toBe(expected.length);
    expect(preFix.length, 'the pre-fix banner would count more on this board').toBeGreaterThan(n);

    // Highlight: no highlighted patient may be one whose only reason was a flagged VO.
    const highlighted = await oldBoardHighlightedNames(page, [...new Set(old.map((r) => r.patientName.trim()))]);
    const dueNames = new Set(old.filter(isTbDueRow).map((r) => r.patientName.trim()));
    const flaggedOnly = [...new Set(old.filter((r) => r.isFirstVoNeverTreated && isTbDueRow({ ...r, isFirstVoNeverTreated: false })).map((r) => r.patientName.trim()))]
      .filter((name) => !dueNames.has(name));
    console.log(`[#3982] highlighted ${JSON.stringify(highlighted)}; patients now un-highlighted by the fix ${JSON.stringify(flaggedOnly)}`);
    expect(highlighted.length, 'at least one control row is highlighted').toBeGreaterThan(0);
    for (const name of highlighted) expect(dueNames.has(name), `${name} is highlighted for a reason the rule gives`).toBe(true);
    for (const name of flaggedOnly) expect(highlighted, `${name} must not be highlighted`).not.toContain(name);

    // The banner's own list (opens on "Überprüfen") names exactly the computed VOs.
    const before = new Set(((await page.locator('#root').innerText()).match(/\b\d{3,6}-\d{1,3}\b/g) ?? []));
    await page.getByText(/TB fällig \(\d+\)/).first().locator('xpath=following::*[normalize-space(text())="Überprüfen"][1]').click({ timeout: 30_000 });
    await page.waitForTimeout(3000);
    const after = (await page.locator('body').innerText()).match(/\b\d{3,6}-\d{1,3}\b/g) ?? [];
    const listed = [...new Set(after)].filter((x) => !before.has(x) || expected.some((r) => r.number === x));
    console.log('[#3982] banner list:', JSON.stringify(listed));
    expect(listed.sort()).toEqual(expected.map((r) => r.number).sort());
  });
});
