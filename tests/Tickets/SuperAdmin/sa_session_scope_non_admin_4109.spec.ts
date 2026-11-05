import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4109 (PR #4151) — a non-admin reads, changes and deletes only their own sessions and the sessions of
 * patients they care for, in `GET /activities` and in the calendar read `GET /calendar-activities?therapist=`.
 * Admin and Super Admin are unchanged.
 *
 * The oracle is set arithmetic, not a count: as the Super Admin, the sessions on the therapist's OWN VO list (the
 * care relationship that already scopes `/prescriptions`) united with the sessions the therapist recorded must be
 * EXACTLY the set the therapist reads — no row more, no row less, and the total equal to the rows.
 *
 * WRITES, all cleaned up: one throw-away therapist with no relations (created and DELETED as the Super Admin),
 * one break entry of that user (no VO) and one break entry for a colleague (no VO, so no VO rule can fire),
 * both deleted again. The out-of-scope PATCH / DELETE must be refused, so they write nothing.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const TH = { username: 'jhenqa@therapios.de', password: '12345678', id: 198 };
const UNRELATED_VO = { number: '96530713-1', id: 37399, therapist: 8 }; // Sandra Pape-Kirchner's FT VO, no relation to Jhenqa
const PW = 'QaThrowAway#4109x';
const TAG = `QA4109${Date.now().toString(36)}`;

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

let user = { id: 0, email: '' };
const created: number[] = [];

test.describe('#4109 a non-admin reads only the sessions of their own patients', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(900_000);
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    rq = await pwRequest.newContext();
    await login('sa', SA.username, SA.password);
    await login('th', TH.username, TH.password);
    user.email = `${TAG.toLowerCase()}@test.therapios.de`;
    const r = await rq.post(`${API}/users`, { headers: H('sa', 'application/ld+json'), data: { email: user.email, firstName: 'QA', lastName: `${TAG} Leer`, roles: ['ROLE_THERAPIST'], plainPassword: PW, confirmPassword: PW, active: true, isTestAccount: true } });
    const b = await r.json(); expect(r.status(), JSON.stringify(b).slice(0, 300)).toBe(201);
    user.id = b.id;
    await login('empty', user.email, PW);
    console.log(`  throw-away therapist: user ${user.id} (no VO, no shared patient, no session, no Praxis Flow access)`);
  });
  test.afterAll(async () => {
    for (const id of created) { const r = await rq.delete(`${API}/activities/${id}`, { headers: H('sa') }); console.log(`  cleanup: DELETE /activities/${id} → ${r.status()}`); }
    if (user.id) { const r = await rq.delete(`${API}/users/${user.id}`, { headers: H('sa') }); console.log(`  cleanup: DELETE /users/${user.id} → ${r.status()}`); }
    await rq?.dispose();
  });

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
    expect(byOthers.length, 'colleagues\' sessions on their patients are returned (AC1 rows 2–4)').toBeGreaterThan(0);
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
    const empty = await get('empty', '/activities?itemsPerPage=1');
    console.log(`  throw-away therapist ${user.id}: ${empty.s} total ${empty.b?.totalItems}`);
    expect(empty.b.totalItems, 'AC1 last row: no relation → 0').toBe(0);
  });

  test('AC2 + AC3 — a break is returned only to its own therapist; a non-admin\'s change and delete of a session outside their scope answer 404 and change nothing', {
    tag: ['@SuperAdmin', '@SessionScope4109', '@Security', '@Mutating'],
  }, async () => {
    const date = new Date().toISOString().slice(0, 10);
    const mk = async (who: string, therapist: number, notes: string) => {
      const r = await rq.post(`${API}/activities/bulk`, { headers: H(who, 'application/json'), data: JSON.stringify([{ therapist: `/users/${therapist}`, date, type: 'pause', duration: 15, treatmentType: 'done', notes }]) });
      const body = await r.text(); expect(r.status(), `create a break: ${body.slice(0, 300)}`).toBe(200);
      const rows = await all('sa', `/activities?therapist=${therapist}&date[after]=${date}`);
      const a = rows.find((x) => x.notes === notes); expect(a, 'the break is stored').toBeTruthy();
      created.push(a.id); return a;
    };
    const own = await mk('empty', user.id, `${TAG} own break`);
    const foreign = await mk('sa', UNRELATED_VO.therapist, `${TAG} colleague break`);
    const ownSeen = await all('empty', '/activities');
    const thSees = await all('th', `/activities?therapist=${user.id}`);
    console.log(`  break ${own.id} of user ${user.id}: the owner reads [${ownSeen.map((a) => a.id)}]; therapist ${TH.id} reads ${thSees.length}`);
    expect(ownSeen.map((a) => a.id), 'the owner reads their own break').toEqual([own.id]);
    expect(thSees.length, 'another non-admin does not').toBe(0);
    // AC3: out-of-scope change / delete by both non-admins.
    const before = JSON.stringify((await all('sa', `/activities?therapist=${UNRELATED_VO.therapist}&date[after]=${date}`)).find((a) => a.id === foreign.id));
    for (const who of ['th', 'empty']) {
      const p = await rq.patch(`${API}/activities/${foreign.id}`, { headers: H(who, 'application/merge-patch+json'), data: JSON.stringify({ notes: 'changed by a non-admin' }) });
      const d = await rq.delete(`${API}/activities/${foreign.id}`, { headers: H(who) });
      console.log(`  ${who}: PATCH /activities/${foreign.id} → ${p.status()}, DELETE → ${d.status()}`);
      expect(p.status(), `${who}: change refused as not found`).toBe(404);
      expect(d.status(), `${who}: delete refused as not found`).toBe(404);
    }
    const after = JSON.stringify((await all('sa', `/activities?therapist=${UNRELATED_VO.therapist}&date[after]=${date}`)).find((a) => a.id === foreign.id));
    expect(after, 'the session is unchanged').toBe(before);
    // In scope: the owner changes and deletes their own break (as today).
    const p = await rq.patch(`${API}/activities/${own.id}`, { headers: H('empty', 'application/merge-patch+json'), data: JSON.stringify({ notes: `${TAG} own break edited` }) });
    expect(p.status(), `the owner changes their break: ${(await p.text()).slice(0, 200)}`).toBe(200);
    const d = await rq.delete(`${API}/activities/${own.id}`, { headers: H('empty') });
    expect(d.status(), 'the owner deletes their break').toBe(204);
    created.splice(created.indexOf(own.id), 1);
    console.log(`  owner: PATCH 200, DELETE 204`);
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
    for (const t of [...colleagues.slice(0, 3), 55, 15, 270]) {
      const asTh = await cal('th', t); const asSa = await cal('sa', t); const asEmpty = await cal('empty', t);
      const allowed = new Set(visible.filter((a) => idOf(a.therapist) === t).map((a) => a.id));
      const extra = asTh.filter((e) => !allowed.has(e.id));
      const missing = [...allowed].filter((id) => !asTh.some((e) => e.id === id));
      console.log(`  calendar of therapist ${t}: Super Admin ${asSa.length}, therapist ${asTh.length} (in their care ${allowed.size}; extra ${extra.length}, missing ${missing.length}), no-relation user ${asEmpty.length}`);
      expect(extra, 'nothing of a patient outside their care').toEqual([]);
      expect(missing, 'every session of a patient in their care').toEqual([]);
      expect(asEmpty.length, 'no relation → no entry').toBe(0);
      expect(asTh.every((e) => !!e.prescription), 'never a colleague\'s break or organisation time').toBe(true);
    }
    expect(colleagues.length, 'a colleague with sessions on the therapist\'s patients exists').toBeGreaterThan(0);
    const sa55 = await cal('sa', 55);
    console.log(`  Super Admin calendar of therapist 55: ${sa55.length} (ticket: 3,462 on 15 Oct)`);
    expect(sa55.length).toBeGreaterThan(3000);
  });

  test('AC6 — T Board as the therapist: the documentation window lists the VO\'s sessions and the calendar shows their own entries', {
    tag: ['@SuperAdmin', '@SessionScope4109', '@ReadOnly'],
  }, async ({ browser }) => {
    const r = await rq.post(`${API}/auth`, { data: { username: TH.username, password: TH.password } });
    const refresh = (await r.json()).refresh_token as string;
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] }, viewport: { width: 1440, height: 900 } });
    await seedRefreshToken(ctx, refresh, { once: true });
    const page: Page = await ctx.newPage();
    const statuses: string[] = [];
    page.on('response', (x) => { if (/\/(activities|calendar-activities)\b/.test(x.url())) statuses.push(`${x.status()} ${x.url().replace(API, '')}`); });
    try {
      await page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
      await page.getByText(/Stand von vor \d+ Min/).first().waitFor({ timeout: 180_000 });
      await page.waitForTimeout(3_000);
      // 905302-2: a VO of the therapist's own caseload with 6 sessions (the #4148 fixture).
      const VO = '905302-2';
      const vo = (await get('th', `/prescriptions?prescriptionId[]=${VO}`)).b.member[0];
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
    } finally { await ctx.close(); }
  });
});
