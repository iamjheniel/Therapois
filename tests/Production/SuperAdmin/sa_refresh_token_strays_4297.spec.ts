import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, prodLogin } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4297 (commit e5e26b141d): rotating a LIVE refresh token deletes the family's older live
 * tokens, so a lost-rotation recovery or two parallel refreshes leave one working token after the next refresh.
 *
 * Touches only fresh logins of the suite's own Super Admin (`POST /auth`, then `/token/refresh`), never a record —
 * the same footing as the #3910 grace-window check in sa_rc315_save_refresh_tabs. Each case uses its own login, so a
 * family revoked on purpose (AC3) is one nobody holds. The live-token count and the reuse alert are only in the
 * database and Sentry: the answers here are 200 (the token works) or 401. NEVER logs a token.
 */
test.describe('PRODUCTION #4297 one working refresh token per login (own logins only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rq: APIRequestContext;
  test.beforeAll(async () => { rq = await pwRequest.newContext(); });
  test.afterAll(async () => { await rq?.dispose(); });
  const refresh = async (t: string) => {
    const r = await rq.post(`${PROD_API}/token/refresh`, { data: { refresh_token: t }, timeout: 60_000 });
    return { status: r.status(), token: r.ok() ? (await r.json()).refresh_token as string : '' };
  };
  const pause = (ms: number) => new Promise((z) => setTimeout(z, ms));

  test('AC1/AC4 — lost-rotation recovery twice, then the next refresh: the spare successors stop working, the session stays', {
    tag: ['@SuperAdmin', '@RefreshStrays4297', '@ReadOnly', '@Security'],
  }, async () => {
    const A = (await prodLogin(rq)).refresh_token; // AC4: password login works
    const B = await refresh(A);
    const C = await refresh(A); const C2 = await refresh(A); // A presented again inside the 30 s grace
    const D = await refresh(C2.token);
    const [b, c] = [await refresh(B.token), await refresh(C.token)];
    const E = await refresh(D.token);
    console.log(`  A→B ${B.status}; A again ${C.status}, ${C2.status}; C2→D ${D.status}; then B ${b.status}, C ${c.status}; D→E ${E.status}`);
    expect([B.status, C.status, C2.status, D.status]).toEqual([200, 200, 200, 200]);
    expect(new Set([B.token, C.token, C2.token, D.token]).size, 'each answer is a new token').toBe(4);
    expect([b.status, c.status], 'the spare successors are gone').toEqual([401, 401]);
    expect(E.status, 'the kept chain still works (no logout)').toBe(200);
  });

  test('AC2 — two parallel refreshes; the client keeps the first answer and stays logged in; the spare is gone after its next refreshes', {
    tag: ['@SuperAdmin', '@RefreshStrays4297', '@ReadOnly', '@Security'],
  }, async () => {
    await pause(13_000); // POST /auth: 5/min
    const A = (await prodLogin(rq)).refresh_token;
    const order: string[] = [];
    const [p, q] = await Promise.all([refresh(A).then((x) => (order.push('p'), x)), refresh(A).then((x) => (order.push('q'), x))]);
    const [first, spare] = order[0] === 'p' ? [p, q] : [q, p];
    const C = await refresh(first.token); const D = await refresh(C.token);
    const s = await refresh(spare.token);
    const E = await refresh(D.token);
    console.log(`  parallel A→ ${p.status}/${q.status}; kept first → ${C.status} → ${D.status}; spare afterwards ${s.status}; D→E ${E.status}`);
    expect([p.status, q.status]).toEqual([200, 200]);
    expect([C.status, D.status], 'the kept answer works').toEqual([200, 200]);
    expect(s.status, 'the spare successor is gone').toBe(401);
    expect(E.status, 'still logged in').toBe(200);
  });

  test('AC3 — a spent token presented after the 30 s grace still revokes the whole family', {
    tag: ['@SuperAdmin', '@RefreshStrays4297', '@ReadOnly', '@Security'],
  }, async () => {
    test.setTimeout(150_000);
    await pause(13_000);
    const A = (await prodLogin(rq)).refresh_token;
    const B = await refresh(A); const C = await refresh(B.token);
    await pause(33_000);
    const replay = await refresh(A);
    const after = await refresh(C.token);
    console.log(`  A→B ${B.status}, B→C ${C.status}; A after 33 s ${replay.status}; live C afterwards ${after.status}`);
    expect([B.status, C.status]).toEqual([200, 200]);
    expect(replay.status, 'reuse is refused').toBe(401);
    expect(after.status, 'the family is revoked').toBe(401);
  });
});
