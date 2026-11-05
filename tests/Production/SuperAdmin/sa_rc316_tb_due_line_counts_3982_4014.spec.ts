import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';
import {
  NOT_SHOWN_STATUSES, TbDueFirstVoApi, captureBoardResponses, countsAsReportsDueHint, flatten, isReportDue, isReportDuePreFix,
  isTBDue, isTBDuePreFix, openOldBoard, paintedV2Rows, type Row,
} from '../../../Pages/therapist/therapist.tb-due-first-vo.page';
import { UntreatedDaysPage } from '../../../Pages/therapist/therapist.untreated-days.page';
import { TherapistBoardV2Page } from '../../../Pages/therapist/therapist.board-v2.page';
import { VoLineCounts, VoFormDriver, fmt, byCode, editCount } from '../../../Pages/superadmin/sa.vo-line-counts.page';

/**
 * RC 3.16 on PRODUCTION — two tickets verified on staging first:
 *   #3982 no "TB fällig" prompt on a new patient's first, never-treated VO (staging: sa_tb_due_first_vo.spec.ts)
 *   #4014 each Heilmittel line keeps its own treatment count on the VO form (staging: sa_vo_line_counts_4014.spec.ts)
 *
 * STRICTLY READ-ONLY. API calls are GETs plus `/auth`. In the browser EVERY non-GET API request is answered
 * inside the browser (`route.fulfill`, never `abort`) — the VO form's saves with a fake 422, and in this
 * file even the compute-only POSTs the form makes (`VoFormDriver` in `strict` mode). The #4014 save BODY,
 * captured before it is answered, is the evidence: it is exactly what the server would have stored. A leak
 * guard re-reads every #4014 fixture's `updatedAt` after each test.
 *
 * NO PATIENT NAMES are logged: board rows are compared by VO number and counted; the old board's yellow
 * highlight (matched by patient name on staging) is not read here.
 *
 * Not driven here, and why: #3982 AC4 live (documenting a treatment is a write); #4014 AC4/AC5 through the
 * create form — instead the VOs production users created either side of the deploy are read (the natural
 * before/after: every VO created up to 19 Oct 14:31 carries the count on its one-time fees, every one from
 * 20 Oct 07:03 carries 1).
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const THERAPIST = { id: 138, name: 'Patric Schock' }; // the production board with the most first, never-treated VOs

async function login() {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (!r || r.status === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status).toBe(200);
    return (await r.json()) as { token: string; refresh_token: string };
  }
  throw new Error('no login');
}
/** A fresh browser signed in as the Super Admin; every non-GET API request is answered in the browser and recorded. */
async function guarded(browser: Browser, width = 1600, height = 1000) {
  const ctx = await browser.newContext({ viewport: { width, height }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || /\/(auth|token\/refresh)$/.test(new URL(r.url()).pathname)) return route.continue();
    blocked.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await login()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  return { ctx, page, blocked, close: async () => { await page.goto('about:blank').catch(() => {}); await ctx.close(); } };
}

// ═══════════════════════════════ #3982 ═══════════════════════════════

test.describe('RC 3.16 on production — #3982 no "TB fällig" on a first, never-treated VO (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let api: TbDueFirstVoApi;
  let rows: Row[];

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    api = new TbDueFirstVoApi(await playwright.request.newContext(), API);
    rows = await api.board(THERAPIST.id);
    console.log(`[#3982] ${THERAPIST.name} (${THERAPIST.id}): board payload ${rows.length} rows`);
  });

  test('deployed — every board row carries the new boolean, and the served bundle ships the exclusion in all three readers', {
    tag: ['@SuperAdmin', '@ProdTbDue3982', '@ReadOnly'],
  }, async () => {
    const types = [...new Set(rows.map((r) => typeof r.isFirstVoNeverTreated))];
    console.log(`  flag types ${JSON.stringify(types)}; true on ${rows.filter((r) => r.isFirstVoNeverTreated).length} of ${rows.length}`);
    expect(types).toEqual(['boolean']);
    const html = await (await fetch(`${APP}/`)).text();
    const entry = html.match(/\/_expo\/static\/js\/web\/entry-[a-f0-9]+\.js/)![0];
    const js = await (await fetch(`${APP}${entry}`)).text();
    const reportDue = /'Yes'===(\w)\.action&&!\w+\.includes\(\1\.followupStatus\)&&!\1\.isFirstVoNeverTreated/;
    const tbDue = /'Yes'===(\w)\.action&&null!=\1\.followupStatus[^}]{0,400}&&!\1\.isFirstVoNeverTreated/;
    const optimistic = /activityCount:\(\w+\.activityCount\?\?0\)\+\w+,isFirstVoNeverTreated:!1/;
    console.log(`  ${entry}: isReportDue ${reportDue.test(js)}, old-board isTBDue ${tbDue.test(js)}, offline reset ${optimistic.test(js)}`);
    expect(reportDue.test(js)).toBe(true);
    expect(tbDue.test(js)).toBe(true);
    expect(optimistic.test(js)).toBe(true);
  });

  test('the served flag IS #3961\'s definition — re-derived independently on every row', { tag: ['@SuperAdmin', '@ProdTbDue3982', '@ReadOnly', '@Slow'] }, async () => {
    test.setTimeout(1_200_000);
    const oracle = await api.oracle(rows);
    const mismatches = rows.filter((r) => oracle.get(r.id) !== r.isFirstVoNeverTreated);
    for (const r of mismatches.slice(0, 20)) console.log(`    ✘ ${r.number}: served ${r.isFirstVoNeverTreated}, derived ${oracle.get(r.id)} (${r.treatmentStatus}, ${r.activityCount} sessions)`);
    const t = rows.filter((r) => oracle.get(r.id)).length;
    console.log(`  ${rows.length} rows: derived ${t} first-VO-never-treated, served ${rows.filter((r) => r.isFirstVoNeverTreated).length}; mismatches ${mismatches.length}`);
    expect(t).toBeGreaterThan(0);
    expect(rows.length - t).toBeGreaterThan(0);
    expect(mismatches.map((r) => r.number)).toEqual([]);
  });

  test('AC1/AC2/AC3 on the payload — the prompt rule drops exactly the flagged rows, in every follow-up status; everything else keeps it', {
    tag: ['@SuperAdmin', '@ProdTbDue3982', '@ReadOnly'],
  }, async () => {
    const before = rows.filter(isReportDuePreFix);
    const after = rows.filter(isReportDue);
    const dropped = before.filter((r) => !after.includes(r));
    const statuses: Record<string, number> = {};
    for (const r of rows.filter((x) => x.isFirstVoNeverTreated)) statuses[r.followupStatus ?? '(none)'] = (statuses[r.followupStatus ?? '(none)'] ?? 0) + 1;
    console.log(`  prompt rule: pre-fix ${before.length} → now ${after.length}; dropped ${dropped.map((r) => `${r.number} (${r.followupStatus}, ${r.activityCount} sessions)`).join(', ')}`);
    console.log(`  follow-up status of flagged rows: ${JSON.stringify(statuses)}`);
    console.log(`  still prompting (AC3): ${after.map((r) => `${r.number} (${r.followupStatus}, ${r.activityCount} sessions)`).join(', ')}`);
    expect(dropped.length, 'the fix drops something on this board').toBeGreaterThan(0);
    expect(dropped.every((r) => r.isFirstVoNeverTreated === true), 'AC1: only first, never-treated VOs leave the prompt').toBe(true);
    expect(after.every((r) => r.isFirstVoNeverTreated === false), 'AC3: no flagged VO prompts').toBe(true);
    expect(after.length, 'AC3: other VOs keep their prompt').toBeGreaterThan(0);
    // AC2: the flag reads no follow-up status, so the prompt stays away in every status a flagged row has.
    for (const r of dropped) for (const s of ['order', 'ordered', 'in_transit', 'tracking', 'praxis_vo']) {
      expect(isReportDue({ ...r, followupStatus: s }), `${r.number} in ${s}`).toBe(false);
      expect(isTBDue({ ...r, followupStatus: s }), `${r.number} in ${s} (old board)`).toBe(false);
    }
  });

  test('AC1 on the T Board v2 — the Hinweise entry counts the payload\'s report-due rows, "Diese anzeigen" lists them with badge and edge, none flagged', {
    tag: ['@SuperAdmin', '@ProdTbDue3982', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const { page, blocked, close } = await guarded(browser);
    const seen = captureBoardResponses(page);
    const ud = new UntreatedDaysPage(page);
    const board = new TherapistBoardV2Page(page);
    await ud.open({ therapist: THERAPIST.name });
    const url = [...seen.keys()].find((u) => u.includes(`therapist=${THERAPIST.id}`) && !u.includes('shared=') && !u.includes('view='));
    // The board's own response when it was captured; otherwise the same endpoint read again (a capture race).
    const source = url ? flatten(seen.get(url)) : await api.board(THERAPIST.id);
    console.log(`  payload: ${url ? 'the board\'s own response' : 'the same endpoint, re-read'}`);
    const painted = source.filter((r) => !NOT_SHOWN_STATUSES.includes(r.treatmentStatus));
    const expected = painted.filter(countsAsReportsDueHint);
    const preFix = painted.filter((r) => !r.hasActivityDatedToday && isReportDuePreFix(r));
    // The headline's pool (served bundle: `entries.flatMap(e => e.closedOut ? [e.row, ...e.past] : [e.row])`)
    // takes a patient's past VOs only when nothing of theirs is still running; "Diese anzeigen" lists them all.
    const running = new Set(painted.filter((r) => r.kind === 'prescriptions').map((r) => r.patientId));
    const headlinePool = (rs: Row[]) => rs.filter((r) => r.kind === 'prescriptions' || !running.has(r.patientId));
    const expectedHeadline = headlinePool(expected);
    const preFixHeadline = headlinePool(preFix);
    await board.openHinweise();
    const headline = (await board.hinweiseHeadlines()).find((h) => /Therapieberichte? fällig/.test(h)) ?? '';
    const count = Number(headline.match(/^(\d+)/)?.[1] ?? 0);
    console.log(`  Hinweise "${headline}"; computed headline ${expectedHeadline.length} (${expectedHeadline.map((r) => r.number).join(', ')}), pre-fix ${preFixHeadline.length}; report-due VOs in all ${expected.length}`);
    expect(count, 'the headline counts the payload\'s report-due rows in its pool').toBe(expectedHeadline.length);
    expect(painted.filter((r) => r.isFirstVoNeverTreated && countsAsReportsDueHint(r)), 'AC1: no first, never-treated VO is report-due').toEqual([]);

    const head = await page.getByText(/^\d+ Therapieberichte? fällig$/).first().boundingBox();
    const buttons = page.getByRole('button', { name: 'Diese anzeigen', exact: true });
    const ys = await buttons.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2));
    const mid = head!.y + head!.height / 2;
    await buttons.nth(ys.reduce((best, y, i) => (Math.abs(y - mid) < Math.abs(ys[best] - mid) ? i : best), 0)).click({ timeout: 30_000 });
    await expect.poll(async () => (await paintedV2Rows(page)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(page.getByText(/^\d+ Therapieberichte? fällig$/)).toBeHidden({ timeout: 15_000 });
    await ud.expandGroup('Inaktive Patienten').catch(() => false);
    await page.waitForTimeout(5_000);
    const heading = await page.getByText(/^\d+ VOs · \d+ aktiv$/).first().innerText();
    const listed = await paintedV2Rows(page);
    console.log(`  "Diese anzeigen": board heading "${heading}"; painted ${listed.length}: ${listed.map((r) => `${r.vo}${r.badge ? '' : ' (no badge)'}${r.edge ? '' : ' (no edge)'}`).join(', ')}`);
    expect(Number(heading.match(/^(\d+)/)![1]), 'the filtered board holds exactly the report-due VOs').toBe(expected.length);
    expect(listed.filter((r) => !expected.some((e) => e.number === r.vo)).map((r) => r.vo), 'every painted row is a computed one').toEqual([]);
    for (const r of listed) { expect(r.badge, `${r.vo} badge`).toBe(true); expect(r.edge, `${r.vo} edge`).toBe(true); }
    const flagged = new Set(painted.filter((r) => r.isFirstVoNeverTreated).map((r) => r.number));
    expect(listed.filter((r) => flagged.has(r.vo)).map((r) => r.vo), 'AC1: no first, never-treated VO in the list').toEqual([]);
    if (expectedHeadline.length !== expected.length) console.log(`  OBSERVATION (not #3982): the headline says ${count}, the list it opens holds ${expected.length} — past VOs of patients with a running VO are listed but not counted`);
    expect(blocked, 'no write was attempted').toEqual([]);
    await close();
  });

  test('AC1 on the old board (/v1/therapist) — "TB fällig (n)" counts the computed VOs, fewer than the pre-fix rule', {
    tag: ['@SuperAdmin', '@ProdTbDue3982', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const { page, blocked, close } = await guarded(browser);
    const seen = captureBoardResponses(page);
    await openOldBoard(page, THERAPIST.name);
    await expect.poll(() => [...seen.keys()].some((u) => u.includes(`therapist=${THERAPIST.id}`) && !u.includes('shared=')), { timeout: 60_000 }).toBe(true);
    const url = [...seen.keys()].find((u) => u.includes(`therapist=${THERAPIST.id}`) && !u.includes('shared=') && !u.includes('view='))!;
    const bannerRows = flatten(seen.get(url)).filter((r) => r.section === 'active' && r.kind === 'prescriptions');
    const expected = bannerRows.filter(isTBDue);
    const preFix = bannerRows.filter(isTBDuePreFix);
    const banner = page.getByText(/TB fällig \(\d+\)/).first();
    await expect(banner).toBeVisible({ timeout: 60_000 });
    const n = Number((await banner.innerText()).match(/\((\d+)\)/)?.[1]);
    console.log(`  old banner "TB fällig (${n})"; computed ${expected.length} (${expected.map((r) => r.number).join(', ')}); pre-fix ${preFix.length}`);
    expect(n).toBe(expected.length);
    expect(preFix.length, 'the pre-fix banner would count more').toBeGreaterThanOrEqual(n);
    expect(blocked, 'no write was attempted').toEqual([]);
    await close();
  });
});


/**
 * Opens a VO's edit form. The staging helper waits for "Zur Korrektur speichern", which a VO whose checks
 * ALL pass does not show (it offers only "Speichern") — so this waits for the footer's "Speichern".
 */
async function openEditAny(f: VoFormDriver, form: '' | '/v1', id: number) {
  const page = (f as any).page as Page;
  f.saves = [];
  await page.goto(`${form}/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Speichern', { exact: true }).last().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(6_000);
}
/** Saves through whichever button the form offers; the save is answered in the browser and its body returned. */
async function saveAny(f: VoFormDriver): Promise<any> {
  const page = (f as any).page as Page;
  if (await page.getByText('Zur Korrektur speichern', { exact: true }).last().isVisible().catch(() => false)) return f.saveForFixing();
  const dismiss = async () => {
    for (const label of ['Ablehnen', 'Bestätigen']) {
      const b = page.getByText(label, { exact: true });
      if ((await b.count()) && (await b.last().isVisible().catch(() => false))) await b.last().click({ timeout: 5_000 }).catch(() => {});
    }
  };
  for (let i = 0; i < 5; i++) { await dismiss(); await page.waitForTimeout(1_000); }
  await page.getByText('Speichern', { exact: true }).last().click({ timeout: 30_000 });
  for (let i = 0; i < 30 && !f.saves.length; i++) {
    await page.waitForTimeout(1_000);
    await dismiss();
    if (await page.getByText('Speichern bestätigen', { exact: true }).count()) await page.getByText('Speichern', { exact: true }).last().click({ timeout: 5_000 }).catch(() => {});
    // A VO with open checks refuses a plain "Speichern" ("…nutzen Sie „Zur Korrektur speichern"") — use that path.
    if (i === 8 && !f.saves.length && (await page.getByText('Zur Korrektur speichern', { exact: true }).last().isVisible().catch(() => false))) {
      console.log(`    (plain save refused: ${(await page.evaluate(() => document.body.innerText)).split('\n').filter((l) => /Speichern nicht möglich|Prüfung/.test(l)).slice(0, 2).join(' | ')}) → "Zur Korrektur speichern"`);
      return f.saveForFixing();
    }
  }
  if (!f.saves.length) console.log(`    footer: ${(await page.evaluate(() => document.body.innerText)).split('\n').slice(-8).join(' | ')}`);
  expect(f.saves.length, 'the form sent its save (answered in the browser)').toBeGreaterThan(0);
  return f.saves[0].body;
}

// ═══════════════════════════════ #4014 ═══════════════════════════════

test.describe('RC 3.16 on production — #4014 each Heilmittel line keeps its own count (no write reaches production)', () => {
  test.describe.configure({ mode: 'serial' });
  let c: VoLineCounts;
  const WATCH = ['11336-1', '4192-19', '3310-13', '11147-1', '9062-3', '11338-1'];
  let before: Record<string, string> = {};
  const snapshot = async () => Object.fromEntries(await Promise.all(WATCH.map(async (n) => [n, `${(await c.vo(n)).updatedAt}`])));

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    c = new VoLineCounts(await playwright.request.newContext(), API);
    await c.loadCatalog();
    for (const n of WATCH) { const v = await c.vo(n); expect(v?.treatmentStatus, `${n} is an open VO`).toBe('Aktiv'); }
    before = await snapshot();
  });
  test.afterEach(async () => {
    const now = await snapshot();
    const moved = WATCH.filter((n) => now[n] !== before[n]);
    console.log(`[#4014] leak guard: fixtures changed ${JSON.stringify(moved)}`);
    expect(moved, 'no fixture was written').toEqual([]);
  });

  async function form(browser: Browser) {
    const ctx = await browser.newContext({ baseURL: APP, viewport: { width: 1440, height: 1000 }, storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    const f = new VoFormDriver(page, API, true);
    await f.block();
    await seedRefreshToken(page, (await login()).refresh_token, { once: true });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
    await page.waitForTimeout(3_000);
    return { page, f, close: async () => { await f.quiesce(); await ctx.close(); } };
  }
  async function editCase(browser: Browser, o: { vo: string; form: '' | '/v1'; why: string; change: (f: VoFormDriver) => Promise<void>; newCount?: number; want: Record<string, number> }) {
    const s = await c.stored(o.vo);
    const { f, close } = await form(browser);
    try {
      await openEditAny(f, o.form, s.id);
      const opened = await f.countValue(o.form).catch(() => 'BV/no input');
      await o.change(f);
      const sent = c.linesOf(await saveAny(f));
      console.log(`[#4014] ${o.form ? 'v1 ' : ''}${o.vo} (${o.why}): stored ${fmt(s.lines)}; field opened "${opened}" → sent ${fmt(sent)}; other writes answered in the browser: ${f.others.length}`);
      expect(byCode(sent), `${o.vo}: lines sent`).toEqual(o.want);
      const stored = byCode(s.lines);
      for (const l of sent.filter((x) => !x.isNew)) expect(l.count, `${o.vo} ${l.code} by the shipped rule`).toBe(editCount(l.kind, stored[l.code], o.newCount ?? 0, o.newCount !== undefined, s.blanko));
      return { opened, sent };
    } finally { await close(); }
  }

  test('AC1 — a save that does not change "Verordnete Behandlungen" keeps every line as stored (current and v1 form)', { tag: ['@SuperAdmin', '@ProdLineCounts4014', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(900_000);
    await editCase(browser, { vo: '11336-1', form: '', why: 'issue date only', change: (f) => f.dateYesterday(), want: { KG: 6, 'HBH-PT': 6, 'AB-P': 1 } });
    // A VO created before the fix, its one-time fee still carrying the count: a save must not move it either way.
    await editCase(browser, { vo: '4192-19', form: '', why: 'issue date only, AB-E stored at 10 before the fix', change: (f) => f.dateYesterday(), want: { 'PFB-E': 10, 'HBH-E': 10, 'AB-E': 10 } });
    await editCase(browser, { vo: '3310-13', form: '/v1', why: 'v1, Frequenz Max only', change: (f) => f.setFreqMax('/v1', 4), want: { KG: 10, 'HBH-PT': 10, 'AB-P': 1 } });
  });

  test('AC2 — a changed count moves treatment and per-session fee lines only; one-time fees keep theirs', { tag: ['@SuperAdmin', '@ProdLineCounts4014', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(900_000);
    await editCase(browser, { vo: '11336-1', form: '', why: 'count 6 → 4', newCount: 4, change: (f) => f.setCount('', 4), want: { KG: 4, 'HBH-PT': 4, 'AB-P': 1 } });
    await editCase(browser, { vo: '11147-1', form: '', why: 'Logopädie count 11 → 12; L-ED (one-time, stored 11 before the fix) keeps 11', newCount: 12, change: (f) => f.setCount('', 12), want: { 'L-E45H': 12, 'L-ED': 11 } });
    await editCase(browser, { vo: '3310-13', form: '/v1', why: 'v1, count 10 → 8', newCount: 8, change: (f) => f.setCount('/v1', 8), want: { KG: 8, 'HBH-PT': 8, 'AB-P': 1 } });
  });

  test('AC3 — a Blanko VO shows "BV", has no count input, and a save changes no line (current and v1 form)', { tag: ['@SuperAdmin', '@ProdLineCounts4014', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(900_000);
    const s = await c.stored('9062-3');
    expect(s.blanko).toBe(true);
    for (const fm of ['', '/v1'] as const) {
      const { page, f, close } = await form(browser);
      try {
        await openEditAny(f, fm, s.id);
        if (!fm) {
          expect(await page.getByTestId('vo-field-prescribedTreatments').innerText()).toContain('BV');
          expect(await page.getByLabel('Verordnete Behandlungen').count()).toBe(0);
        } else {
          expect(await page.evaluate(() => document.body.innerText)).toMatch(/Verordnete Behandlungen \*\s*\n\s*BV\s*\n/);
          expect(await page.locator('input[placeholder="0"]:visible').count()).toBe(0);
        }
        await f.setFreqMax(fm, 4);
        const sent = c.linesOf(await saveAny(f));
        console.log(`[#4014] ${fm ? 'v1 ' : ''}9062-3 Blanko (Frequenz changed): stored ${fmt(s.lines)} → sent ${fmt(sent)}`);
        expect(byCode(sent)).toEqual(byCode(s.lines));
      } finally { await close(); }
    }
  });

  test('AC6 — a Heilmittel added on edit gets the create count by its kind; existing lines keep theirs', { tag: ['@SuperAdmin', '@ProdLineCounts4014', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(900_000);
    await editCase(browser, { vo: '11338-1', form: '', why: 'AB-P (one-time fee) and MT (treatment) added', change: (f) => f.addCodes(['AB-P', 'MT']), want: { KG: 6, 'HBH-PT': 6, 'AB-P': 1, MT: 6 } });
  });

  test('AC4/AC5 from the record — every VO created after the deploy holds 1 on its one-time fees and AEB; Blanko lines 0; the day before they carried the count', {
    tag: ['@SuperAdmin', '@ProdLineCounts4014', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const tot = (await c.get('/prescriptions?itemsPerPage=1')).totalItems as number;
    const last = Math.ceil(tot / 100);
    const vos: any[] = [];
    for (let p = last - 5; p <= last; p++) vos.push(...((await c.get(`/prescriptions?itemsPerPage=100&page=${p}`)).member ?? []));
    // Creation time from each VO's own `prescription_created` entry.
    const created = new Map<number, string>();
    for (const v of vos) {
      const l = (await c.get(`/prescription_logs?prescription=${v.id}&itemsPerPage=50`)).member ?? [];
      const e = l.find((x: any) => x.type === 'prescription_created');
      if (e) created.set(v.id, e.createdAt);
    }
    const KEEP_ONE = new Set(['one_time_fee', 'passiv']);
    const classify = (v: any) => {
      const lines = (v.prescribedTreatments ?? []).map((x: any) => ({ code: x.treatment.code, kind: x.treatment.kind, n: Number(x.numberOfTreatments) }));
      const count = Math.max(0, ...lines.filter((l: any) => !KEEP_ONE.has(l.kind)).map((l: any) => l.n));
      const fees = lines.filter((l: any) => KEEP_ONE.has(l.kind));
      return { lines, count, fees };
    };
    const DEPLOY = '2026-10-20T00:00:00';
    const after = vos.filter((v) => !v.imported && (created.get(v.id) ?? '') >= DEPLOY);
    const before = vos.filter((v) => !v.imported && (created.get(v.id) ?? '') < DEPLOY && (created.get(v.id) ?? '') >= '2026-10-19T00:00:00');
    const wrongAfter: string[] = []; let feeLinesAfter = 0; let blankoAfter = 0;
    for (const v of after) {
      const { lines, count, fees } = classify(v);
      if (v.blankoVO) { blankoAfter++; if (lines.some((l: any) => l.n !== 0)) wrongAfter.push(`${v.prescriptionId} Blanko ${lines.map((l: any) => `${l.code}:${l.n}`).join(',')}`); continue; }
      for (const f of fees) { feeLinesAfter++; if (f.n !== 1) wrongAfter.push(`${v.prescriptionId} ${f.code}(${f.kind}):${f.n} (count ${count})`); }
      for (const l of lines.filter((x: any) => !KEEP_ONE.has(x.kind))) if (l.n !== count) wrongAfter.push(`${v.prescriptionId} ${l.code}:${l.n} ≠ count ${count}`);
    }
    const feeBefore = before.flatMap((v) => (v.blankoVO ? [] : classify(v).fees.map((f: any) => ({ v: v.prescriptionId, ...f, count: classify(v).count }))));
    const carried = feeBefore.filter((f) => f.n === f.count && f.count > 1);
    const firstAfter = [...after].sort((a, b) => (created.get(a.id)! < created.get(b.id)! ? -1 : 1))[0];
    const lastBefore = [...before].sort((a, b) => (created.get(a.id)! < created.get(b.id)! ? -1 : 1)).at(-1);
    console.log(`[#4014] 19 Oct (before the deploy): ${before.length} VOs, ${feeBefore.length} one-time/AEB lines, ${carried.length} carrying the treatment count; last created ${lastBefore?.prescriptionId} at ${created.get(lastBefore?.id)}`);
    console.log(`[#4014] from 20 Oct (after): ${after.length} VOs (${blankoAfter} Blanko), ${feeLinesAfter} one-time/AEB lines; first created ${firstAfter?.prescriptionId} at ${created.get(firstAfter?.id)}; wrong ${wrongAfter.length}`);
    for (const w of wrongAfter) console.log(`    ✘ ${w}`);
    expect(feeLinesAfter, 'AC4 has instances after the deploy').toBeGreaterThan(0);
    expect(wrongAfter, 'AC4/AC5: every VO created after the deploy follows the rule').toEqual([]);
    expect(carried.length, 'the day before, created VOs carried the count on their fees (the bug the record shows)').toBeGreaterThan(0);
  });
});
