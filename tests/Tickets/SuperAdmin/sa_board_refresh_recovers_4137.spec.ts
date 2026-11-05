import { test, expect, type Browser, type Page, type Route } from '../../fixtures/session';
import { seedRefreshToken, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4137 — a tap on the T Board's refresh button recovers without a restart and never ends silently.
 *
 * WEB half (the board at 1280 px is the same `TherapistBoardV2Screen` the tablet runs); the tablet emulator
 * runs are the PM's. READ-ONLY: nothing is written to the server. Every failure is produced in the browser
 * (`setOffline`, `page.route` answering 500 / aborting / holding the board read), and FRESH DATA is proven by
 * rewriting the board read's answer in the browser — one patient's name gets a per-tap marker — so a row that
 * paints the marker can only have come from the read this tap sent. ("Stand von vor 0 Min" alone proves
 * nothing: on a freshly loaded board it already reads 0 before the tap.)
 *
 * The board read is `GET /therapist-prescription-groups`; the button's accessible name is
 * "Aktualisieren um neue VOs zu sehen" and it reports its busy state as `aria-busy`.
 */

const THERAPIST = STAGING_CREDENTIALS.therapist; // Jhenqa Test (user 198)
const API = 'https://api.staging.therapios.de';
const BOARD_READ = /\/therapist-prescription-groups\?/;
const TOAST = 'Daten konnten nicht geladen werden.';
const OFFLINE = 'Keine Verbindung';
const PANEL = 'Laden fehlgeschlagen';

let realName = '';
const lastName = () => realName.split(' ').slice(-1)[0];

async function openBoard(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  const auth = await page.request.post(`${API}/auth`, { data: { username: THERAPIST.email, password: THERAPIST.password }, timeout: 60_000 });
  expect(auth.status()).toBe(200);
  await seedRefreshToken(page, (await auth.json()).refresh_token, { once: true });
  // Each board read with the time it STARTED (a read in flight when the browser goes offline can still land).
  const reads: { at: number; status: number | string }[] = [];
  const started = new Map<object, number>();
  page.on('request', (r) => { if (BOARD_READ.test(r.url())) started.set(r, Date.now()); });
  page.on('requestfinished', async (r) => { if (BOARD_READ.test(r.url())) reads.push({ at: started.get(r) ?? Date.now(), status: (await r.response())?.status() ?? '?' }); });
  page.on('requestfailed', (r) => { if (BOARD_READ.test(r.url())) reads.push({ at: started.get(r) ?? Date.now(), status: 'failed' }); });
  await page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
  await expect(refreshButton(page)).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Stand von vor \d+ Min/).first()).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(2_000);
  return { ctx, page, reads };
}
const refreshButton = (page: Page) => page.getByRole('button', { name: 'Aktualisieren um neue VOs zu sehen' });
const toast = (page: Page) => page.getByText(TOAST, { exact: true }).filter({ visible: true });

/** Answer the board read with the real answer, one patient renamed to `marker`. */
async function rewriteWith(page: Page, marker: string) {
  await page.unroute(BOARD_READ).catch(() => {});
  await page.route(BOARD_READ, async (route: Route) => {
    const res = await route.fetch();
    // The rows paint the patient's own first/last name, so the LAST NAME is replaced wherever it occurs.
    const body = (await res.text()).split(lastName()).join(marker);
    await route.fulfill({ response: res, body });
  });
}

/** Tap, and watch the button's busy state until it settles; returns when it went busy/idle and the toast time. */
async function tapAndWatch(page: Page, ms: number) {
  const t0 = Date.now();
  await refreshButton(page).click({ timeout: 10_000 });
  let busyAt = -1, idleAt = -1, toastAt = -1;
  while (Date.now() - t0 < ms) {
    const busy = (await refreshButton(page).getAttribute('aria-busy').catch(() => null)) === 'true';
    if (busy && busyAt < 0) busyAt = Date.now() - t0;
    if (!busy && busyAt >= 0 && idleAt < 0) idleAt = Date.now() - t0;
    if (toastAt < 0 && (await toast(page).count()) > 0) toastAt = Date.now() - t0;
    if (idleAt >= 0 && Date.now() - t0 > idleAt + 1_500) break;
    await page.waitForTimeout(100);
  }
  return { busyAt, idleAt, toastAt };
}

test.describe('#4137 T Board refresh recovers without a restart and reports a failed refresh (web)', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ request }) => {
    const a = await (await request.post(`${API}/auth`, { data: { username: THERAPIST.email, password: THERAPIST.password } })).json();
    const groups = await (await request.get(`${API}/therapist-prescription-groups?pagination=false&therapist=198`, { headers: { Authorization: `Bearer ${a.token}`, Accept: 'application/ld+json' }, timeout: 90_000 })).json();
    realName = (groups.member ?? groups)[0].active[0].patientName;
    console.log(`  marker patient: "${realName}"`);
  });

  test('AC1 + AC2 — on a working connection a tap sends the board read, is busy until it lands, and paints the fresh rows', {
    tag: ['@SuperAdmin', '@BoardRefresh4137', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page, reads } = await openBoard(browser);
    await rewriteWith(page, 'QA4137Frisch1');
    const before = reads.length;
    const w = await tapAndWatch(page, 60_000);
    console.log(`  tap: busy ${w.busyAt} ms → idle ${w.idleAt} ms, toast ${w.toastAt}, board reads ${JSON.stringify(reads.slice(before))}`);
    // At least one board read, all answered 200 (the "Geteilte VOs" read uses the same endpoint).
    expect(reads.slice(before).length).toBeGreaterThanOrEqual(1);
    expect(reads.slice(before).every((r) => r.status === 200)).toBe(true);
    expect(w.busyAt).toBeGreaterThanOrEqual(0);
    expect(w.toastAt, 'no failure toast').toBe(-1);
    await expect(page.getByText('QA4137Frisch1').first(), 'the fresh rows are painted').toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/Stand von vor 0 Min/).first()).toBeVisible();
    await ctx.close();
  });

  test('AC3 offline row + AC4 + AC1 row 1 — offline: toast at once, notice stays, nothing reaches the server, rows stay; back online the first tap loads fresh rows', {
    tag: ['@SuperAdmin', '@BoardRefresh4137', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page, reads } = await openBoard(browser);
    await ctx.setOffline(true);
    await expect(page.getByText(OFFLINE).first(), 'the standing offline notice').toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(3_000); // let any read started before going offline settle
    const before = reads.length;
    const tapAt = Date.now();
    const w = await tapAndWatch(page, 15_000);
    console.log(`  offline tap: busy ${w.busyAt}, idle ${w.idleAt}, toast at ${w.toastAt} ms, board reads ${reads.length - before}`);
    expect(w.toastAt, 'the failure toast').toBeGreaterThanOrEqual(0);
    expect(w.toastAt).toBeLessThan(3_000);
    // A browser that is offline fails the read itself; nothing may reach the server.
    const answered = reads.filter((r) => r.at >= tapAt && r.status !== 'failed');
    console.log(`  offline: ${reads.length - before} board read attempt(s) failed in the browser, ${answered.length} answered`);
    expect(answered, 'nothing reaches the server').toEqual([]);
    await expect(page.getByText(OFFLINE).first(), 'the notice stays').toBeVisible();
    await expect(page.getByText(realName).first(), 'the last loaded rows stay').toBeVisible();
    await expect(page.getByText(PANEL)).toHaveCount(0);

    await rewriteWith(page, 'QA4137Frisch2');
    await ctx.setOffline(false);
    // The notice clearing is not an AC; it is logged (seen stuck on 19 Oct 2026, see the CLAUDE.md row).
    const tOn = Date.now();
    const cleared = await expect(page.getByText(OFFLINE)).toHaveCount(0, { timeout: 30_000 }).then(() => true, () => false);
    console.log(`  offline notice after reconnecting: ${cleared ? `gone after ${((Date.now() - tOn) / 1000).toFixed(1)} s` : 'STILL SHOWN after 30 s'}`);
    await page.waitForTimeout(10_000);
    const b2 = reads.length;
    const w2 = await tapAndWatch(page, 60_000);
    console.log(`  first tap after reconnecting: busy ${w2.busyAt} → idle ${w2.idleAt}, toast ${w2.toastAt}, board reads ${JSON.stringify(reads.slice(b2))}`);
    expect(w2.toastAt).toBe(-1);
    await expect(page.getByText('QA4137Frisch2').first(), 'fresh rows after reconnecting, no restart').toBeVisible({ timeout: 15_000 });
    await ctx.close();
  });

  test('AC3 server rows + AC1 row 2 — a 500 and a refused connection end busy together with the "Laden fehlgeschlagen" panel, no toast; the next tap recovers', {
    tag: ['@SuperAdmin', '@BoardRefresh4137', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { ctx, page } = await openBoard(browser);
    for (const [kind, handler] of [
      ['500', (r: Route) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"title":"QA4137 simulated"}' })],
      ['refused', (r: Route) => r.abort('connectionrefused')],
    ] as const) {
      await page.unroute(BOARD_READ).catch(() => {});
      await page.route(BOARD_READ, handler);
      const w = await tapAndWatch(page, 60_000);
      const panelVisible = await page.getByText(PANEL).first().isVisible();
      console.log(`  ${kind}: busy ${w.busyAt} → idle ${w.idleAt} ms, toast ${w.toastAt}, panel ${panelVisible}`);
      await expect(page.getByText(PANEL).first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Die VOs konnten nicht geladen werden.').first()).toBeVisible();
      await expect(page.getByText('Erneut versuchen').first()).toBeVisible();
      expect(w.toastAt, `${kind}: no toast`).toBe(-1);
      await page.screenshot({ path: test.info().outputPath(`panel-${kind}.png`) });
      // The earlier refresh did not complete; with the cause gone the next tap loads fresh rows.
      await rewriteWith(page, `QA4137Frisch${kind}`);
      await refreshButton(page).click({ timeout: 10_000 }).catch(() => page.getByText('Erneut versuchen').first().click({ timeout: 10_000 }));
      await expect(page.getByText(`QA4137Frisch${kind}`).first(), `${kind}: recovered`).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText(PANEL)).toHaveCount(0);
    }
    await ctx.close();
  });

  test('AC2 + AC4 — a slow board read (9 s) ends busy together with the toast while the old rows stay; a second tap loads fresh rows', {
    tag: ['@SuperAdmin', '@BoardRefresh4137', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const { ctx, page } = await openBoard(browser);
    await page.route(BOARD_READ, async (r) => { await new Promise((z) => setTimeout(z, 9_000)); await r.continue().catch(() => {}); });
    const w = await tapAndWatch(page, 30_000);
    console.log(`  slow read: busy ${w.busyAt} → idle ${w.idleAt} ms, toast at ${w.toastAt} ms`);
    expect(w.toastAt, 'the toast').toBeGreaterThanOrEqual(0);
    expect(Math.abs(w.idleAt - w.toastAt), 'busy ends together with the toast').toBeLessThan(1_000);
    await expect(page.getByText(realName).first(), 'the last loaded rows stay').toBeVisible();
    await expect(page.getByText(PANEL)).toHaveCount(0);
    await page.waitForTimeout(8_000); // the late read lands
    await rewriteWith(page, 'QA4137Frisch3');
    const w2 = await tapAndWatch(page, 60_000);
    console.log(`  second tap: busy ${w2.busyAt} → idle ${w2.idleAt}, toast ${w2.toastAt}`);
    await expect(page.getByText('QA4137Frisch3').first(), 'the second tap loads fresh rows').toBeVisible({ timeout: 15_000 });
    await ctx.close();
  });
});
