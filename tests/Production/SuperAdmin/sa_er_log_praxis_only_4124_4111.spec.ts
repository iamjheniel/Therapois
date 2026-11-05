import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_THERAPIST, prodLogin, prodGet, servedAppJs, bundleHas } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { ProdMondaySyncPage } from '../../../Pages/superadmin/sa.prod-monday-sync.page';

/**
 * PRODUCTION — RC 3.17 #4124 (every change to an ER is recorded in `/elderly_care_home_change_logs`) and #4111 (an
 * account with no Flow role and a Praxis Flow access sees a page pointing to Praxis Flow). READ-ONLY, GETs only.
 *
 * #4124: AC1 is checked as a role matrix (Super Admin and Admin 200, therapist 403) plus the list's shape and order;
 * AC2/AC3 row "daily facility update" against the Monday sync's OWN run reports since 3.17.0 went live
 * (`/sync_facility_reports`): every `created` / `name_updated` row of a run after the release must have its
 * system-written entry (no person), and every entry must be a real change (AC4). The Flow and Praxis Flow edit forms
 * write to real ERs and are staging's (the PM's 21 Oct run). The checks are ARMED: with no change since the release
 * there is nothing to compare, and the file says so.
 * #4111: AC1-AC3 need an account with only a Praxis Flow access — this suite has none on production — so the texts
 * and the Praxis Flow address are read off the served app, and the accounts the page applies to are counted.
 */
const RELEASE = '2026-11-02T23:40:00Z';
const SCOPE = ['created', 'echId', 'name', 'status', 'type', 'orderingMode', 'address', 'phone', 'openingHours', 'reminderLeadHours'];
let rq: APIRequestContext; let tok = '';
const g = (p: string, a = 'application/ld+json') => prodGet(rq, tok, p, a);
const norm = (v: unknown) => (v === null || v === undefined ? '' : String(v));

test.describe('PRODUCTION #4124 ER change log + #4111 Praxis-only page (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let entries: any[] = [];
  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const first = await g('/elderly_care_home_change_logs?itemsPerPage=1');
    for (let p = 1; p <= Math.ceil(first.totalItems / 200); p++) entries.push(...(await g(`/elderly_care_home_change_logs?itemsPerPage=200&page=${p}&order[createdAt]=desc`)).member);
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('#4124 AC1 — Admin and Super Admin read the list, a therapist is refused; filtered by ER; newest first', {
    tag: ['@SuperAdmin', '@ErChangeLog4124', '@Security', '@ReadOnly'],
  }, async () => {
    const status = async (t: string, p: string) => (await rq.get(`${PROD_API}${p}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/ld+json' } })).status();
    const adm = (await prodLogin(rq, { username: 'admin.jhen@gmail.com', password: '12345678' })).token;
    const ther = (await prodLogin(rq, PROD_THERAPIST)).token;
    const er = (await g('/elderly_care_homes?itemsPerPage=1')).member[0].id;
    const path = `/elderly_care_home_change_logs?elderlyCareHome=/elderly_care_homes/${er}&order[createdAt]=desc`;
    const s = { sa: await status(tok, path), admin: await status(adm, path), therapist: await status(ther, path) };
    console.log(`  ER ${er}: Super Admin ${s.sa}, Admin ${s.admin}, therapist ${s.therapist}; entries on production ${entries.length}`);
    expect(s).toEqual({ sa: 200, admin: 200, therapist: 403 });
    // Shape and order, on whatever entries exist (ARMED when there are none).
    for (const e of entries.slice(0, 50)) for (const k of ['createdAt', 'field']) expect(e, `entry ${e.id} carries ${k}`).toHaveProperty(k);
    const times = entries.map((e) => e.createdAt);
    expect(times, 'newest first').toEqual([...times].sort().reverse());
    if (!entries.length) test.info().annotations.push({ type: 'armed', description: 'no ER change logged on production yet' });
  });

  test('#4124 AC2/AC3/AC4 — every change of the daily Monday update since the release has its system entry; every entry is a real change in scope', {
    tag: ['@SuperAdmin', '@ErChangeLog4124', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const mon = new ProdMondaySyncPage(); await mon.connect({ email: 'sa.jhen@gmail.com', password: 'thera.rocks' } as any);
    const facilities = await mon.facilities(); const byEch = new Map(facilities.map((f: any) => [String(f.echId), f]));
    const { totalItems } = await g('/sync_facility_reports?itemsPerPage=1');
    const reps: any[] = [];
    for (const p of [Math.ceil(totalItems / 30) - 1, Math.ceil(totalItems / 30)].filter((x) => x >= 1)) reps.push(...(await g(`/sync_facility_reports?itemsPerPage=30&page=${p}`)).member);
    const after = reps.filter((r) => r.createdAt >= RELEASE);
    const missing: string[] = []; let changes = 0;
    for (const r of after) {
      const rows = (await mon.reportRows(r.id)).filter((x) => ['created', 'name_updated'].includes(x.category));
      console.log(`  report ${r.id} (${r.createdAt}): ${JSON.stringify(ProdMondaySyncPage.categories(await mon.reportRows(r.id)))}`);
      for (const x of rows) {
        changes++;
        const f: any = byEch.get(x.echId); const iri = f ? `/elderly_care_homes/${f.id}` : '';
        const hit = entries.find((e) => String(e.elderlyCareHome?.['@id'] ?? e.elderlyCareHome) === iri && (x.category === 'created' ? e.field === 'created' : e.field === 'name') && !e.user && !e.changedBy);
        if (!hit) missing.push(`${r.id}: ${x.category} ${x.echId}`);
      }
    }
    await mon.dispose();
    const bad = entries.filter((e) => !SCOPE.includes(e.field) || (e.field === 'created' ? norm(e.oldValue) + norm(e.newValue) !== '' : norm(e.oldValue) === norm(e.newValue)));
    console.log(`  runs since the release ${after.length}; created/renamed by the update ${changes}; without an entry ${missing.length}; entries not a real in-scope change ${bad.length}`);
    // ARMED: 3.17.0 went live 2 Nov 23:40 UTC and the update runs daily at ~19:33 UTC, so the first run under 3.17 is 3 Nov's.
    if (!after.length) test.info().annotations.push({ type: 'armed', description: `no facility-update run since the release yet (newest ${reps.at(-1)?.createdAt})` });
    else if (!changes) test.info().annotations.push({ type: 'armed', description: 'the daily update created or renamed no ER since the release' });
    expect(missing, 'AC2/AC3: every created / renamed ER has its system entry').toEqual([]);
    expect(bad.map((e) => `${e.id} ${e.field}`), 'AC4: only real, in-scope changes').toEqual([]);
  });

  test('#4111 AC2/AC4 — the page\'s texts and the Praxis Flow address ship; the accounts it applies to are counted', {
    tag: ['@SuperAdmin', '@PraxisOnlyPage4111', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const { js } = await servedAppJs(rq);
    for (const s of ['Flow ist für dieses Konto nicht eingerichtet', 'Ihr Konto ist für Praxis Flow eingerichtet. Bitte melden Sie sich dort an:', 'Angemeldet als', 'Abmelden']) expect(bundleHas(js, s), s).toBe(true);
    const urls = [...new Set(js.match(/https:\/\/praxis[a-z0-9.-]*\.[a-z]+/g) ?? [])];
    console.log(`  Praxis Flow addresses in the served app: ${urls.join(', ') || '(none)'}`);
    expect(urls.some((u) => !/staging|localhost/.test(u)), 'a production Praxis Flow address ships').toBe(true);
    // Accounts the page applies to: no Flow role, at least one Praxis Flow access.
    const acc: any[] = []; const n = (await g('/praxis_flow_accesses?itemsPerPage=1')).totalItems;
    for (let p = 1; p <= Math.ceil(n / 200); p++) acc.push(...(await g(`/praxis_flow_accesses?itemsPerPage=200&page=${p}`)).member);
    const users = [...new Set(acc.map((a) => String(a.user?.['@id'] ?? a.user)))].filter((u) => u.startsWith('/users/'));
    const flowRoles = ['ROLE_THERAPIST', 'ROLE_ADMIN', 'ROLE_SUPER_ADMIN', 'ROLE_AUDITOR'];
    let praxisOnly = 0;
    for (const u of users) { const x = await g(u, 'application/json'); if (!(x.roles ?? []).some((r: string) => flowRoles.includes(r))) praxisOnly++; }
    console.log(`  Praxis Flow accesses ${acc.length} over ${users.length} accounts; accounts with no Flow role (who now see the page) ${praxisOnly}`);
    test.info().annotations.push({ type: 'not driven', description: 'AC1-AC3 need a Praxis-only login; none in this suite on production' });
  });
});
