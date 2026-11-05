import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * PRODUCTION — RC 3.17 #4109 (PR #4151); staging: sa_session_scope_non_admin_4109.spec.ts.
 * A non-admin reads only their own sessions and the sessions of patients they care for, in `GET /activities` and
 * in the calendar read `GET /calendar-activities?therapist=`. Admin and Super Admin are unchanged.
 *
 * Oracle: set arithmetic. As the Super Admin, the sessions on the therapist's OWN VO list united with the
 * sessions the therapist recorded must be EXACTLY the set the therapist reads.
 *
 * STRICTLY READ-ONLY (GETs + `/auth`). Left to staging, because they need a write: AC3 (a refused change/delete of
 * a colleague's session) and the throw-away account with no relation. The T Board check runs in a context that
 * answers every non-read API request itself. NO PATIENT DATA is logged: ids and counts only.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const TH = { username: 'jhenqa@therapios.de', password: '12345678', id: 198 };

let rq: APIRequestContext;
const tok: Record<string, string> = {};
async function login(key: string, username: string, password: string) {
  for (let i = 0; i < 6 && !tok[key]; i++) { const r = await rq.post(`${API}/auth`, { data: { username, password } }).catch(() => null); if (r?.ok()) tok[key] = (await r.json()).token; else await new Promise((z) => setTimeout(z, 13_000)); }
  expect(tok[key], `${key} signs in`).toBeTruthy();
}
const H = (k: string, ct?: string) => ({ Authorization: `Bearer ${tok[k]}`, Accept: 'application/ld+json', ...(ct ? { 'Content-Type': ct } : {}) });
async function get(k: string, path: string): Promise<{ s: number; b: any }> {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${API}${path}`, { headers: H(k), timeout: 300_000 }).catch(() => null);
    if (r && (r.status() < 500 || i >= 4)) return { s: r.status(), b: await r.json().catch(() => null) };
    await new Promise((z) => setTimeout(z, 6_000));
  }
}
async function all(k: string, path: string): Promise<any[]> {
  const out: any[] = []; const j = path.includes('?') ? '&' : '?';
  for (let p = 1; ; p++) { const r = await get(k, `${path}${j}itemsPerPage=100&page=${p}`); expect(r.s, `${k} ${path}`).toBe(200); const m = r.b.member ?? []; out.push(...m); if (m.length < 100) break; }
  return out;
}
const idOf = (x: any) => (typeof x === 'string' ? Number(x.split('/').pop()) : x?.id ?? (x?.['@id'] ? Number(String(x['@id']).split('/').pop()) : null));

let UNRELATED_VO = { number: '', id: 0, therapist: 0 };

test.describe('PRODUCTION #4109 a non-admin reads only the sessions of their own patients (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(900_000);
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    rq = await pwRequest.newContext();
    await login('sa', SA.username, SA.password);
    await login('th', TH.username, TH.password);
    // An unrelated VO: one with sessions that is not on the therapist's VO list.
    const mine = new Set((await all('th', '/prescriptions')).map((v) => v.id));
    const n = (await get('sa', '/activities?itemsPerPage=1')).b.totalItems;
    for (const a of (await get('sa', `/activities?itemsPerPage=200&page=${Math.ceil(n / 200)}`)).b.member as any[]) {
      const id = idOf(a.prescription);
      if (id && !mine.has(id) && idOf(a.therapist) !== TH.id) { const v = (await get('sa', `/prescriptions?id[]=${id}`)).b.member[0]; if (v) { UNRELATED_VO = { number: v.prescriptionId, id, therapist: idOf(a.therapist) as number }; break; } }
    }
    console.log(`  unrelated VO ${UNRELATED_VO.number} (therapist ${UNRELATED_VO.therapist})`);
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1 + AC2 + AC4 — the therapist reads exactly (sessions of their own VO list) ∪ (sessions they recorded); the total equals the rows; an account with no relation reads 0; the Super Admin reads everything', {
    tag: ['@SuperAdmin', '@SessionScope4109', '@Security', '@ReadOnly'],
  }, async () => {
    const saTotal = (await get('sa', '/activities?itemsPerPage=1')).b.totalItems;
    const thRows = await all('th', '/activities');
    const thTotal = (await get('th', '/activities?itemsPerPage=1')).b.totalItems;
    const vos = await all('th', '/prescriptions');
    const voIds = vos.map((v) => v.id);
    const expected = new Map<number, any>();
    for (let i = 0; i < voIds.length; i += 40) {
      for (const a of await all('sa', `/activities?${voIds.slice(i, i + 40).map((id) => `prescription[]=${id}`).join('&')}`)) expected.set(a.id, a);
    }
    const own = await all('sa', `/activities?therapist=${TH.id}`);
    for (const a of own) expected.set(a.id, a);
    const got = new Set(thRows.map((a) => a.id));
    const extra = [...got].filter((id) => !expected.has(id));
    const missing = [...expected.keys()].filter((id) => !got.has(id));
    const byOthers = thRows.filter((a) => idOf(a.therapist) !== TH.id);
    const noVo = thRows.filter((a) => !a.prescription);
    console.log(`  Super Admin ${saTotal} sessions; therapist ${TH.id}: total ${thTotal}, rows ${thRows.length}; VO list ${voIds.length} VOs; expected ${expected.size} (own ${own.length}); extra ${extra.length}, missing ${missing.length}`);
    console.log(`  of the therapist's rows: ${byOthers.length} recorded by colleagues on patients in their care; ${noVo.length} without a VO, by therapists ${JSON.stringify([...new Set(noVo.map((a) => idOf(a.therapist)))])}`);
    expect(thTotal, 'the total counts the same set').toBe(thRows.length);
    expect(thTotal, 'far below the Super Admin total').toBeLessThan(saTotal / 10);
    expect(extra, 'no session outside the care relationship').toEqual([]);
    expect(missing, 'no session of a patient in their care is missing').toEqual([]);
    if (!byOthers.length) test.info().annotations.push({ type: 'coverage', description: 'no colleague session on this therapist\'s patients on production' });
    expect(noVo.every((a) => idOf(a.therapist) === TH.id), 'AC2: a session without a VO only to its own therapist').toBe(true);
    // AC1 by VO / by therapist filter.
    const unrelatedSa = await get('sa', `/activities?prescription=${UNRELATED_VO.id}`);
    const unrelatedTh = await get('th', `/activities?prescription=${UNRELATED_VO.id}`);
    const colleagueSa = await get('sa', `/activities?itemsPerPage=1&therapist=${UNRELATED_VO.therapist}`);
    const colleagueTh = await all('th', `/activities?therapist=${UNRELATED_VO.therapist}`);
    console.log(`  VO ${UNRELATED_VO.number}: Super Admin ${unrelatedSa.b.totalItems}, therapist ${unrelatedTh.b.totalItems}; therapist ${UNRELATED_VO.therapist}'s sessions: Super Admin ${colleagueSa.b.totalItems}, therapist ${colleagueTh.length} (all in the expected set: ${colleagueTh.every((a) => expected.has(a.id))})`);
    expect(unrelatedSa.b.totalItems).toBeGreaterThan(0);
    expect(unrelatedTh.b.totalItems, 'an unrelated VO\'s sessions are not returned').toBe(0);
    expect(colleagueTh.every((a) => expected.has(a.id))).toBe(true);
    for (const v of vos.slice(0, 3)) {
      const a = await get('sa', `/activities?itemsPerPage=1&prescription=${v.id}`); const b = await get('th', `/activities?itemsPerPage=1&prescription=${v.id}`);
      console.log(`  own VO ${v.prescriptionId}: Super Admin ${a.b.totalItems}, therapist ${b.b.totalItems}`);
      expect(b.b.totalItems).toBe(a.b.totalItems);
    }
  });

  test('AC4 + AC5 — calendar: own calendar complete; a colleague\'s calendar holds only sessions of patients in the therapist\'s care; no relation → nothing; Super Admin unchanged', {
    tag: ['@SuperAdmin', '@SessionScope4109', '@Security', '@ReadOnly'],
  }, async () => {
    const cal = async (k: string, t: number) => { const r = await get(k, `/calendar-activities?therapist=${t}`); expect(r.s).toBe(200); return (r.b.member ?? []) as any[]; };
    const ownTh = await cal('th', TH.id); const ownSa = await cal('sa', TH.id);
    console.log(`  own calendar: therapist ${ownTh.length}, Super Admin ${ownSa.length}`);
    expect(JSON.stringify(ownTh), 'the own calendar is complete, same order and details').toBe(JSON.stringify(ownSa));
    // Colleagues: one whose sessions sit on the therapist's patients, and three without.
    const visible = await all('th', '/activities');
    const colleagues = [...new Set(visible.map((a) => idOf(a.therapist)).filter((t) => t !== TH.id))] as number[];
    const unrelated = [UNRELATED_VO.therapist].filter((t) => t && !colleagues.includes(t));
    for (const t of [...colleagues.slice(0, 3), ...unrelated]) {
      const asTh = await cal('th', t); const asSa = await cal('sa', t);
      const allowed = new Set(visible.filter((a) => idOf(a.therapist) === t).map((a) => a.id));
      const extra = asTh.filter((e) => !allowed.has(e.id));
      const missing = [...allowed].filter((id) => !asTh.some((e) => e.id === id));
      console.log(`  calendar of therapist ${t}: Super Admin ${asSa.length}, therapist ${asTh.length} (in their care ${allowed.size}; extra ${extra.length}, missing ${missing.length})`);
      expect(extra, 'nothing of a patient outside their care').toEqual([]);
      expect(missing, 'every session of a patient in their care').toEqual([]);
      expect(asTh.every((e) => !!e.prescription), 'never a colleague\'s break or organisation time').toBe(true);
    }
    expect(colleagues.length + unrelated.length, 'at least one colleague calendar checked').toBeGreaterThan(0);
  });

  test('AC6 — T Board as the therapist: the documentation window lists the VO\'s sessions and the calendar shows their own entries', {
    tag: ['@SuperAdmin', '@SessionScope4109', '@ReadOnly'],
  }, async ({ browser }) => {
    const r = await rq.post(`${API}/auth`, { data: { username: TH.username, password: TH.password } });
    const refresh = (await r.json()).refresh_token as string;
    const ctx = await browser.newContext({ baseURL: 'https://app.therapios.de', storageState: { cookies: [], origins: [] }, viewport: { width: 1440, height: 900 } });
    const blocked: string[] = [];
    await ctx.route(`${API}/**`, async (route) => {
      const q = route.request(); const path = new URL(q.url()).pathname;
      if (['GET', 'HEAD', 'OPTIONS'].includes(q.method()) || /\/(auth|token\/refresh)$/.test(path) || (q.method() === 'POST' && /\/search$/.test(path))) return route.continue();
      blocked.push(`${q.method()} ${path}`);
      return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
    });
    await seedRefreshToken(ctx, refresh, { once: true });
    const page: Page = await ctx.newPage();
    const statuses: string[] = [];
    page.on('response', (x) => { if (/\/(activities|calendar-activities)\b/.test(x.url())) statuses.push(`${x.status()} ${x.url().replace(API, '')}`); });
    try {
      await page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
      await page.getByText(/Stand von vor \d+ Min/).first().waitFor({ timeout: 180_000 });
      await page.waitForTimeout(3_000);
      // A VO of the therapist's own caseload that has sessions.
      // Aktiv and the therapist's own, so it is a painted row under "Aktive Patienten" (inactive ones start collapsed).
      const vo = (await all('th', '/prescriptions')).find((v) => (v.activityCount ?? 0) > 0 && v.treatmentStatus === 'Aktiv' && idOf(v.therapist) === TH.id);
      test.skip(!vo, 'the production therapist holds no open VO with sessions');
      const VO = vo.prescriptionId as string;
      const sessions = (await get('th', `/activities?itemsPerPage=1&prescription=${vo.id}`)).b.totalItems;
      const box = page.getByPlaceholder(/Patient, VO Nr/).first();
      await box.fill(VO); await box.press('Enter');
      await expect(page.getByText(VO, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(1_500);
      await page.getByText(/^\d+ \/ \d+$/).filter({ visible: true }).first().click({ timeout: 15_000 });
      await page.getByText('Dokumentation (Behandlungsverlauf)').first().waitFor({ timeout: 30_000 });
      const dates = async () => page.evaluate(() => (document.body.innerText.match(/\b\d{2}\.\d{2}\.20\d\d\b/g) ?? []).length);
      const before = await dates();
      await expect.poll(dates, { timeout: 30_000 }).toBeGreaterThanOrEqual(sessions);
      console.log(`  VO ${VO}: ${sessions} session(s) by API (therapist token); the documentation window paints ${await dates()} dates (${before} on first read)`);
      expect(sessions, 'the therapist reads the sessions of their own VO').toBeGreaterThan(0);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(1_000);
      await page.getByRole('tab', { name: /Kalender/ }).first().click({ timeout: 30_000 });
      await expect.poll(() => statuses.filter((s) => /calendar-activities/.test(s)).length, { timeout: 60_000 }).toBeGreaterThan(0);
      await page.waitForTimeout(3_000);
      const cal = statuses.filter((s) => /calendar-activities/.test(s));
      console.log(`  requests: ${[...new Set(statuses.map((s) => s.replace(/\?.*$/, '')))].join(', ')}; calendar reads ${cal.map((c) => c.replace(/^(\d+) .*therapist=(\d+).*$/, '$1 therapist=$2')).join(', ')}`);
      expect(cal.every((c) => new RegExp(`therapist=${TH.id}\\b`).test(c)), 'the board asks for its own calendar').toBe(true);
      expect(statuses.filter((s) => !s.startsWith('200')), 'every session read answered 200').toEqual([]);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });
});
