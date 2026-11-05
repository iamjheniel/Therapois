import { test, expect, type Browser, type BrowserContext, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.15 on PRODUCTION — #3964 (opening a VO no longer swaps its Gesellschaft), #3910 (Sentry
 * triage follow-ups, chiefly multi-tab logouts) and #3797 (screens show saved values right after a
 * save). All three verified on staging first.
 *
 * STRICTLY READ-ONLY. No record is created, edited or deleted. API calls are GETs plus login
 * (`/auth`) and the app's own session refreshes (`/token/refresh`) — #3910 AC1 IS a session-refresh
 * test, and refreshes touch only this account's own login. Every UI test fails on any other write the
 * page sends. Forms are opened and watched, never saved; #3964 AC2 (picking another Hauptbehandler)
 * is checked in the shipped code instead of in the form, so no field is changed.
 *
 * NOT checkable without writing, and therefore left to staging: #3797 AC1/AC2 (they are ABOUT saves),
 * #3910 AC5 (a repeat batch add), AC7 (a delete), AC13 (a duplicate edit); and #3910 AC2/AC8/AC9/
 * AC10/AC12 are Sentry/CloudWatch/device facts with no client surface.
 */

const API = 'https://api.app.therapios.de';
const WEB = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };

async function login(): Promise<{ token: string; refresh: string }> {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (r?.status === 200) { const b = await r.json(); return { token: b.token, refresh: b.refresh_token }; }
    await new Promise((z) => setTimeout(z, ((Number(r?.headers.get('retry-after')) || 5) + 1) * 1000));
  }
  throw new Error('POST /auth failed');
}
async function get(token: string, path: string): Promise<any> {
  for (let i = 0; ; i++) {
    let r: Response;
    try { r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } }); } catch (e) {
      if (i < 3) { await new Promise((z) => setTimeout(z, 3000 * (i + 1))); continue; } throw e;
    }
    if (r.status >= 500 && i < 3) { await new Promise((z) => setTimeout(z, 3000 * (i + 1))); continue; }
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
  }
}
async function bundle(): Promise<string> {
  const html = await (await fetch(`${WEB}/`)).text();
  const entry = /\/_expo\/static\/js\/web\/entry-[^"]+\.js/.exec(html)![0];
  return (await fetch(`${WEB}${entry}`)).text();
}
/**
 * POSTs that only COMPUTE. The VO edit form calls `detect-lhb-bvb` as it opens; its controller
 * hydrates a `TransientPrescriptionHydrator` VO, which that class documents as "NEVER persisted or
 * flushed", and returns `{lhbBvbStatus}` — verified in the release/3.15.0 source on 2026-10-10.
 */
const COMPUTE_ONLY = /\/(token\/refresh|auth|prescriptions\/detect-lhb-bvb)$/;
function guardReadOnly(target: Page | BrowserContext) {
  const writes: string[] = [];
  target.on('request', (r) => {
    if (r.url().startsWith(API) && r.method() !== 'GET' && !COMPUTE_ONLY.test(r.url())) writes.push(`${r.method()} ${r.url()}`);
  });
  return writes;
}

test.describe('RC 3.15 save-refresh / multi-tab / Gesellschaft (#3964 #3910 #3797) — production, read-only', () => {
  let token: string;
  test.beforeAll(async () => { test.setTimeout(120_000); token = (await login()).token; });

  // ─────────────────────────── #3797 ───────────────────────────

  test('#3797 — no editable resource lets the browser cache answer a refetch, and a save writes the persisted cache through', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async () => {
    const resources = ['/elderly_care_homes', '/entities', '/users', '/icd_codes', '/treatments', '/insurance_providers',
      '/doctors', '/practices', '/patients', '/announcements', '/practice_bsnrs', '/practice_contacts', '/prescriptions'];
    for (const p of resources) {
      const list = await get(token, `${p}?itemsPerPage=1`);
      const item = list.body?.member?.[0];
      const itemCc = item?.id ? (await get(token, `${p}/${item.id}`)).headers.get('cache-control') : null;
      const cc = list.headers.get('cache-control') ?? '';
      console.log(`  ${p.padEnd(22)} list "${cc}"  item "${itemCc}"`);
      for (const v of [cc, itemCc ?? '']) {
        const maxAge = Number(/max-age=(\d+)/.exec(v)?.[1] ?? 0);
        expect(maxAge, `${p}: a positive max-age lets Chrome answer a post-save refetch from disk (#3990)`).toBe(0);
      }
    }
    const js = await bundle();
    // #3946: every successful mutation makes the NEXT persist write at once instead of on the 3 s
    // throttle — what stops a reload straight after a save restoring the old values.
    expect(js).toMatch(/onSuccess:\(e,t,n,o\)=>\{const a=o\.options;a\.targetKey&&\w+\.refetchQueries\(\{queryKey:a\.targetKey\}\),\w+\(\w+,o\.options\.mutationKey\),\w+\.writeThroughNext\(\)/);
    expect(js).toContain('writeThroughNext:()=>{T=!0}');
    expect(js, 'and the cache is flushed when the page is left').toContain("addEventListener('pagehide',a)");
  });

  // ─────────────────────────── #3964 ───────────────────────────

  test('#3964 AC1/AC2 — both VO forms ship the "follow the therapist only after a real pick" guard', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async () => {
    const js = await bundle();
    // In edit, the effect returns early unless the Hauptbehandler dropdown's own onChange set the flag;
    // one pick, one fill (the flag resets). Present once per form (v2 and v1).
    const guard = /\(0,t\.useEffect\)\(\(\)=>\{if\((\w+)&&!(\w+)\.current\)return;const t=e\.primaryTherapist\?\.entity\?\?\w+\?\.entity;t&&\(\w+\('entity',\{id:t\.id,name:t\.name\}\),\2\.current=!1\)\}/g;
    expect(js.match(guard)?.length, 'the guard in both forms').toBe(2);
    expect(js.match(/onChange:e=>\{\w+\.current=Boolean\(e\),\w+\('primaryTherapist'/g)?.length, 'AC2: a real pick sets the flag, in both forms').toBe(2);
  });

  test('#3964 AC1 on screen — opening a mismatched VO on both forms keeps its own Gesellschaft (never saved)', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const writes = guardReadOnly(page);
    const users: any[] = [];
    for (let p = 1; p < 10; p++) {
      const b = (await get(token, `/users?itemsPerPage=100&page=${p}`)).body;
      users.push(...b.member);
      if (users.length >= b.totalItems || !b.member.length) break;
    }
    const byId = new Map(users.map((u) => [u.id, u]));
    const entityName = new Map(((await get(token, '/entities?itemsPerPage=50')).body.member).map((e: any) => [e.id, e.name]));
    const eid = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x ?? '').match(/(\d+)$/)?.[1]) || null;
    // The bug's population: VO Gesellschaft differs from the therapist's current one. One per company pair.
    const fixtures: { vo: string; id: number; voEntity: string; therapist: string }[] = [];
    const seen = new Set<string>();
    for (const st of ['Aktiv', 'Fertig Behandelt']) {
      for (const v of (await get(token, `/prescriptions?itemsPerPage=100&treatmentStatus=${encodeURIComponent(st)}`)).body.member) {
        const u = byId.get(v.therapist?.id);
        const ve = eid(v.entity); const ue = eid(u?.entity);
        if (!ve || !ue || ve === ue || seen.has(`${ve}/${ue}`)) continue;
        seen.add(`${ve}/${ue}`);
        fixtures.push({ vo: v.prescriptionId, id: v.id, voEntity: entityName.get(ve) as string, therapist: u.fullName });
      }
    }
    console.log(`  ${fixtures.length} company pairs found; testing ${Math.min(3, fixtures.length)}`);
    test.skip(!fixtures.length, 'no VO whose Gesellschaft differs from its therapist\'s on production');

    const fieldValue = (label: string) => page.evaluate((lab) => {
      const own = (e: Element) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
      const els = [...document.querySelectorAll('#root *')].filter((e) => e.getBoundingClientRect().height > 0);
      const l = els.find((e) => own(e).replace(/\s*\*$/, '') === lab);
      if (!l) return null;
      const b = l.getBoundingClientRect();
      const v = els.find((e) => { const r = e.getBoundingClientRect(); return r.top > b.top && r.top < b.top + 70 && Math.abs(r.left - b.left) < 30 && own(e); });
      return v ? own(v) : null;
    }, label);

    await page.setViewportSize({ width: 1600, height: 1000 });
    for (const f of fixtures.slice(0, 3)) {
      for (const [name, path] of [['v2', `/vo-management/${f.id}/edit`], ['v1', `/v1/vo-management/${f.id}/edit`]]) {
        await page.goto(`${WEB}${path}`, { waitUntil: 'domcontentloaded' });
        await expect.poll(() => fieldValue('Hauptbehandler'), { timeout: 120_000 }).toBe(f.therapist);
        const values = new Set<string>();
        for (let i = 0; i < 32; i++) { values.add(String(await fieldValue('Gesellschaft'))); await page.waitForTimeout(250); }
        console.log(`  ${name} ${f.vo}: Gesellschaft read ${JSON.stringify([...values])} (therapist's is different)`);
        expect([...values], `${name} ${f.vo}: only the VO's own Gesellschaft for 8 s`).toEqual([f.voEntity]);
      }
    }
    expect(writes, 'nothing was saved').toEqual([]);
  });

  // ─────────────────────────── #3910 ───────────────────────────

  test('#3910 AC1 — deployment: the refresh token lives in IndexedDB behind a cross-tab lock', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async () => {
    const js = await bundle();
    expect(js).toContain('therapios-auth');
    expect(js).toContain('therapios-token-refresh');
  });

  test('#3910 AC1 — the API grace window: a just-lost rotation is rotated again; real replays are still refused', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async () => {
    test.setTimeout(180_000);
    // Only this account's own, freshly minted token families are used — no other session is touched.
    const refresh = async (t: string) => {
      const r = await fetch(`${API}/token/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: t }) });
      return { status: r.status, token: r.ok ? (await r.json()).refresh_token as string : null };
    };
    const t0 = (await login()).refresh;
    const t1 = await refresh(t0);
    expect(t1.status).toBe(200);
    expect((await refresh(t0)).status, 'a reload that lost its answer is rotated again, not logged out').toBe(200);
    expect((await refresh(t1.token!)).status, 'and the issued successor still works').toBe(200);
    const u0 = (await login()).refresh;
    const u1 = await refresh(u0);
    const u2 = await refresh(u1.token!);
    expect(u2.status).toBe(200);
    expect((await refresh(u0)).status, 'a token whose successor was already exchanged is refused').toBe(401);
    expect((await refresh(u2.token!)).status, 'and that reuse takes the family down').toBe(401);
  });

  async function rounds(browser: Browser, tabs: number, n: number) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const writes = guardReadOnly(ctx);
    await seedRefreshToken(ctx, (await login()).refresh, { once: true });
    const log: { round: number; token: string; status: number | null }[] = [];
    let round = 0;
    ctx.on('request', (r) => {
      if (r.method() !== 'POST' || !r.url().endsWith('/token/refresh')) return;
      let t = ''; try { t = JSON.parse(r.postData() ?? '{}').refresh_token ?? ''; } catch { /* noop */ }
      const e = { round, token: t.slice(-12), status: null as number | null };
      log.push(e);
      r.response().then((x) => { e.status = x?.status() ?? -1; }).catch(() => { e.status = -1; });
    });
    const onLogin = (p: Page) => p.getByText(/Bitte geben Sie Ihre Anmeldedaten ein/).count().then((c) => c > 0);
    const settled = (p: Page) => expect.poll(async () => ((await onLogin(p)) ? 'login' : (await p.getByText('Admin Board').count()) ? 'in' : 'loading'),
      { timeout: 120_000, intervals: [500] }).not.toBe('loading');
    const pages: Page[] = [];
    for (let i = 0; i < tabs; i++) { const p = await ctx.newPage(); await p.goto(`${WEB}/dashboard`, { waitUntil: 'domcontentloaded' }); await settled(p); pages.push(p); }
    const bad: string[] = [];
    for (round = 1; round <= n; round++) {
      await Promise.all(pages.map((p) => p.evaluate(() => { setTimeout(() => location.reload(), 0); }).catch(() => {})));
      await Promise.all(pages.map((p) => p.waitForLoadState('domcontentloaded', { timeout: 120_000 }).catch(() => {})));
      await pages[0].waitForTimeout(1_500);
      await expect.poll(() => log.filter((l) => l.round === round && l.status === null).length, { timeout: 60_000 }).toBe(0);
      for (const p of pages) await settled(p);
      const mine = log.filter((l) => l.round === round);
      const toks = mine.map((l) => l.token);
      const out = (await Promise.all(pages.map(onLogin))).filter(Boolean).length;
      if (out || mine.some((l) => l.status !== 200)) bad.push(`round ${round}: ${mine.length} refreshes, dup tokens ${toks.length - new Set(toks).size}, statuses ${mine.map((l) => l.status).join(',')}, logged out ${out}`);
      if (out) break;
    }
    console.log(`  ${tabs} tabs × ${n} rounds: ${log.length} refreshes, ${new Set(log.map((l) => l.token)).size} distinct tokens, statuses ${JSON.stringify([...new Set(log.map((l) => l.status))])}`);
    for (const b of bad) console.log(`  ✘ ${b}`);
    await ctx.close();
    return { bad, total: log.length, writes };
  }

  test('#3910 AC1 — 3 tabs reloaded together, 10 rounds: nobody is logged out', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const r = await rounds(browser, 3, 10);
    expect(r.total).toBeGreaterThan(10);
    expect(r.bad, 'every tab stays logged in, every refresh 200').toEqual([]);
    expect(r.writes).toEqual([]);
  });

  test('#3910 AC1 — 2 tabs reloaded together, 5 rounds (the AC\'s own case)', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const r = await rounds(browser, 2, 5);
    expect(r.bad).toEqual([]);
    expect(r.writes).toEqual([]);
  });

  test('#3910 AC3 — a browser with no login token stays on the login form, with no redirect loop', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(120_000);
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    let navigations = 0; let refreshes = 0;
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations++; });
    page.on('request', (r) => { if (r.url().endsWith('/token/refresh')) refreshes++; });
    await page.goto(`${WEB}/dashboard`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(/Bitte geben Sie Ihre Anmeldedaten ein/)).toBeVisible({ timeout: 60_000 });
    const atLogin = navigations;
    await page.waitForTimeout(15_000); // the duration IS the assertion: a loop would keep navigating
    console.log(`  navigations to reach the form ${atLogin}, after 15 s ${navigations}; refresh calls ${refreshes}; url ${page.url()}`);
    expect(navigations, 'no further navigation once on the form').toBe(atLogin);
    expect(refreshes, 'no refresh attempted without a token').toBe(0);
    await expect(page.getByText(/Bitte geben Sie Ihre Anmeldedaten ein/)).toBeVisible();
    await ctx.close();
  });

  test('#3910 AC6 — a failed upload-ID fetch says so and its retry works (stubbed in the browser; nothing reaches production)', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    const writes = guardReadOnly(page);
    let calls = 0;
    // `generate-id` may reserve an ID, so EVERY call is answered here: first a failure, then a fake ID.
    await page.route('**/prescription_images/generate-id**', async (route) => {
      calls++;
      if (calls === 1) await route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"QA stub"}' });
      else await route.fulfill({ status: 200, contentType: 'application/json', body: '{"uploadId":"QA-STUB-1"}' });
    });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/prescriptionUpload', { waitUntil: 'domcontentloaded' });
    await page.getByText(/hochladen/i).first().click({ timeout: 120_000 });
    await expect(page.getByText('Es konnte keine Upload-ID abgerufen werden. Bitte Verbindung prüfen und erneut versuchen.')).toBeVisible({ timeout: 60_000 });
    await page.getByText('Erneut versuchen', { exact: true }).click({ timeout: 30_000 });
    await expect(page.getByText('QA-STUB-1', { exact: true }), 'the retry fetched and shows the ID').toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Upload-ID abgerufen werden/)).toHaveCount(0);
    expect(calls).toBe(2);
    expect(writes, 'the window was only opened').toEqual([]);
  });

  test('#3910 AC11 — icon fonts are requested at boot, before the board paints', {
    tag: ['@SuperAdmin', '@ProdRc315SaveTabs', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(180_000);
    const t0 = Date.now();
    const fonts: { url: string; at: number }[] = [];
    page.on('request', (r) => { if (/\.(ttf|woff2?|otf)(\?|$)/.test(r.url())) fonts.push({ url: r.url().split('/').pop()!, at: Date.now() - t0 }); });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await page.getByText(/Admin Board/).first().waitFor({ timeout: 120_000 });
    const painted = Date.now() - t0;
    console.log(`  board painted at ${painted} ms; first font request at ${fonts[0]?.at} ms; ${fonts.length} font files: ${fonts.slice(0, 6).map((f) => `${f.url.slice(0, 28)}@${f.at}`).join(', ')}`);
    expect(fonts.length, 'icon fonts are requested').toBeGreaterThan(0);
    expect(fonts[0].at, 'before the board has painted').toBeLessThan(painted);
  });
});
