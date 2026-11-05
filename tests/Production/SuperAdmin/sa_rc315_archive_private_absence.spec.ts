import { test, expect, type APIRequestContext } from '../../fixtures/session';

/**
 * RC 3.15 on PRODUCTION — #3795 (the nightly archiving keeps unbilled expired VOs until their billing
 * deadline), #3796 (Privat Basis follows the PKV invoice rule; expired private VOs can be invoiced)
 * and #3721 (the CRM absence indicator). All three verified on staging first.
 *
 * STRICTLY READ-ONLY: GETs plus login. Nothing is validated, invoiced, archived or run.
 *
 * WHAT PRODUCTION CAN AND CANNOT SHOW YET (2026-10-10, two days after the 2026-10-09 deploy):
 *  - #3795: the old rule archived every Abgelaufen VO at day 90, so the population is a ROLLING window —
 *    the oldest VO expired 2026-07-13 and first reaches 90 days on 2026-10-11. The hold has had nothing
 *    to act on; the catch-up invariant below is ARMED and becomes a real check from that night on.
 *  - #3796: no PKV/Privat Basis invoice has been created since the deploy (all 29 are GKV copayment),
 *    and no Abgelaufen private VO was validated since — so its invoice routes are ARMED too. Its tile
 *    (AC1) lives on the Admin-Performance board, which both production accounts are refused (403).
 *  - #3721: fully checkable — the indicator is a pure read.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const ADMIN = { username: 'admin.jhen@gmail.com', password: '12345678' };
const THERAPIST = { username: 'jhenqa@therapios.de', password: '12345678' };
const DEPLOYED = '2026-10-09T09:31';

async function api(request: APIRequestContext, who = SA) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: who, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  expect(token, `logged in as ${who.username}`).toBeTruthy();
  return async (path: string, accept = 'application/ld+json'): Promise<{ status: number; body: any }> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      return { status: r!.status(), body: await r!.json().catch(() => null) };
    }
  };
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);
/** #3775's signed-session rule. NB the field names: the short `rejected` / `rejectedWithSignature` do not exist. */
const signed = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature);
/** The last billable day: the last day of the month 9 months after the last signed session (#3795 AC5). */
const lastBillableDay = (d: string) => { const x = new Date(`${d}T00:00:00Z`); return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 10, 0)).toISOString().slice(0, 10); };

async function lastSignedByVo(get: Awaited<ReturnType<typeof api>>, ids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (let i = 0; i < ids.length; i += 30) {
    const q = ids.slice(i, i + 30).map((id) => `prescription[]=${id}`).join('&');
    for (const a of (await get(`/activities?itemsPerPage=1000&${q}`)).body.member) {
      if (!signed(a)) continue;
      const id = idOf(a.prescription); const d = a.date.slice(0, 10);
      if (!out.has(id) || d > out.get(id)!) out.set(id, d);
    }
  }
  return out;
}

test.describe('RC 3.15 #3795 #3796 #3721 — production, read-only', () => {
  // ─────────────────────────── #3795 ───────────────────────────

  test('#3795 AC1/AC2 — catch-up invariant: an Abgelaufen VO past 90 days must be one the rule HOLDS (armed from 2026-10-11)', {
    tag: ['@SuperAdmin', '@ProdRc315Archive', '@ReadOnly', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const get = await api(request);
    const rows: any[] = [];
    for (let p = 1; ; p++) {
      const b = (await get(`/prescriptions?itemsPerPage=100&page=${p}&treatmentStatus=Abgelaufen`)).body;
      rows.push(...b.member);
      if (rows.length >= b.totalItems || !b.member.length) break;
    }
    // The control that stops "nothing archived" being explained by the job being off: the archiver
    // writes a system-attributed status change every night; read the newest one off the log TAIL
    // (order[id] is ignored on this collection, so page from totalItems).
    const total = (await get('/prescription_logs?type=treatment_status_change&itemsPerPage=1')).body.totalItems;
    const tail = (await get(`/prescription_logs?type=treatment_status_change&itemsPerPage=500&page=${Math.ceil(total / 500)}`)).body.member;
    const archives = tail.filter((l: any) => /-> ?Archiviert|Archiviert$/.test(`${l.value ?? ''}${l.newValue ?? ''}`) && !l.createdBy);
    const lastRun = archives.map((l: any) => l.createdAt).sort().at(-1);
    console.log(`  Abgelaufen ${rows.length}; newest automatic archive ${lastRun}`);
    expect(lastRun, 'control: the nightly archiving has run since the deploy').toBeTruthy();
    expect(lastRun >= DEPLOYED.slice(0, 10)).toBe(true);

    const runAt = Date.parse(lastRun);
    const dated = rows.filter((v) => v.expiredAt).map((v) => v.expiredAt.slice(0, 10)).sort();
    const past90 = rows.filter((v) => v.expiredAt && runAt - Date.parse(v.expiredAt) >= 90 * 864e5);
    console.log(`  oldest expiry ${dated[0]} (reaches 90 days ${new Date(Date.parse(dated[0]) + 90 * 864e5).toISOString().slice(0, 10)}); past 90 days at the last run: ${past90.length}`);
    const last = await lastSignedByVo(get, past90.map((v) => v.id));
    const runDay = new Date(runAt).toISOString().slice(0, 10);
    const notHoldable = past90.filter((v) => {
      const ls = last.get(v.id);
      if (!ls) return true;                                      // no signed session → archive (AC3 row 4)
      return v.insuranceType === 'public' && lastBillableDay(ls) < runDay; // GKV past its deadline → archive
    });
    const held = past90.length - notHoldable.length;
    console.log(`  held by the rule: ${held}; should have been archived but were not: ${notHoldable.length}`);
    expect(notHoldable.map((v) => v.prescriptionId), 'nothing past 90 days stays Abgelaufen unless the rule holds it').toEqual([]);
  });

  test('#3795 AC5 — the Duplikat deadline is the LAST DAY of the month 9 months after the last signed session', {
    tag: ['@SuperAdmin', '@ProdRc315Archive', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const get = await api(request);
    const risks = (await get('/kpis/orga/risks')).body;
    const rows = (risks.member?.[0] ?? risks).rows.filter((r: any) => /^duplikat/.test(r.tile) && r.billingDeadline);
    test.skip(!rows.length, 'no Duplikat row with a deadline on production');
    const last = await lastSignedByVo(get, rows.map((r: any) => r.prescriptionId));
    for (const r of rows) {
      const expected = lastBillableDay(last.get(r.prescriptionId)!);
      console.log(`  ${r.voNumber}: last signed ${last.get(r.prescriptionId)} → deadline ${r.billingDeadline.slice(0, 10)} (expected ${expected}), ${r.daysToDeadline} d`);
      expect(r.billingDeadline.slice(0, 10), `${r.voNumber}`).toBe(expected);
    }
  });

  // ─────────────────────────── #3796 ───────────────────────────

  test('#3796 AC1 — the tile is on a board both production accounts are refused (recorded, not asserted as a defect)', {
    tag: ['@SuperAdmin', '@ProdRc315PrivateBilling', '@ReadOnly'],
  }, async ({ request }) => {
    for (const who of [SA, ADMIN]) {
      const get = await api(request, who);
      const me = (await get('/me')).body;
      const r = await get('/kpis/admin-performance/risks');
      console.log(`  ${who.username}: canAccessAdminPerformanceBoard ${me.canAccessAdminPerformanceBoard} → ${r.status}`);
      expect(r.status).toBe(me.canAccessAdminPerformanceBoard ? 200 : 403);
    }
  });

  test('#3796 AC2/AC3/AC5 — every first PKV/Privat Basis invoice since the deploy has carried-out sessions; validation of an expired one produced its invoice (armed)', {
    tag: ['@SuperAdmin', '@ProdRc315PrivateBilling', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const get = await api(request);
    const fresh = (await get('/invoices?order[createdAt]=desc&itemsPerPage=200')).body.member.filter((i: any) => String(i.createdAt) >= DEPLOYED);
    const voIds = [...new Set(fresh.map((i: any) => idOf(i.prescription)))];
    const vos = new Map<number, any>();
    for (let i = 0; i < voIds.length; i += 40) {
      for (const v of (await get(`/prescriptions?itemsPerPage=40&${voIds.slice(i, i + 40).map((x) => `id[]=${x}`).join('&')}`)).body.member) vos.set(v.id, v);
    }
    const priv = fresh.filter((i: any) => ['private', 'privat_basis'].includes(vos.get(idOf(i.prescription))?.insuranceType));
    const last = await lastSignedByVo(get, priv.map((i: any) => idOf(i.prescription)));
    console.log(`  invoices since the deploy ${fresh.length}; PKV/Privat Basis ${priv.length}`);
    for (const i of priv) expect(last.has(idOf(i.prescription)), `AC3/AC5: ${i.invoiceNumber} has a carried-out session`).toBe(true);

    // AC2 row 1: an expired private VO billing-validated since the deploy must hold an invoice.
    const expired: any[] = [];
    for (const ins of ['private', 'privat_basis']) {
      for (let p = 1; ; p++) {
        const b = (await get(`/prescriptions?itemsPerPage=100&page=${p}&treatmentStatus=Abgelaufen&insuranceType=${ins}`)).body;
        expired.push(...b.member);
        if (b.member.length < 100) break;
      }
    }
    const lastE = await lastSignedByVo(get, expired.map((v) => v.id));
    let validatedSince = 0;
    for (const v of expired) {
      const logs = (await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=300`)).body.member;
      const val = logs.filter((l: any) => l.createdAt >= DEPLOYED && l.meta?.field === 'validationStatus' && l.newValue === 'validated');
      if (!val.length) continue;
      validatedSince++;
      const live = (await get(`/invoices?prescription=${v.id}`)).body.member.filter((i: any) => i.status !== 'cancelled' && !/^S/.test(i.invoiceNumber));
      if (lastE.has(v.id)) expect(live.length, `AC2: ${v.prescriptionId} was validated while Abgelaufen and has sessions`).toBeGreaterThan(0);
      else expect(live.length, `AC3: ${v.prescriptionId} has no carried-out session`).toBe(0);
    }
    console.log(`  Abgelaufen PKV/Privat Basis ${expired.length} (${expired.filter((v) => !lastE.has(v.id)).length} without a carried-out session); validated since the deploy ${validatedSince}`);
  });

  // ─────────────────────────── #3721 ───────────────────────────

  test('#3721 — the absence indicator: deployed, admin-only, two booleans per therapist, and they agree with /absence-days', {
    tag: ['@SuperAdmin', '@ProdRc315Absence', '@Security', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const get = await api(request);
    const adm = await api(request, ADMIN);
    const th = await api(request, THERAPIST);
    // Fixtures: the therapists on VOs a CRM practice list would show (Bestellen / Nachverfolgen).
    const vos = (await get('/prescriptions?itemsPerPage=200&followupStatus[]=order&followupStatus[]=tracking&treatmentStatus=Aktiv')).body.member;
    const byPractice = new Map<number, Set<number>>();
    for (const v of vos) {
      const pid = idOf(v.practice); const tid = v.therapist?.id;
      if (!pid || !tid) continue;
      byPractice.set(pid, (byPractice.get(pid) ?? new Set()).add(tid));
    }
    const sample = [...byPractice].filter(([, s]) => s.size >= 2).slice(0, 6);
    expect(sample.length).toBeGreaterThan(0);
    const url = (pid: number, tids: number[]) => `/therapist-absence-indicators?practice=${pid}&${tids.map((t) => `therapist[]=${t}`).join('&')}`;
    const [p0, s0] = sample[0];

    // Deployment, shape of the route, and access — status codes only.
    expect((await get(url(p0, [...s0]), 'application/json')).status, 'super admin').toBe(200);
    expect((await adm(url(p0, [...s0]), 'application/json')).status, 'admin').toBe(200);
    expect((await th(url(p0, [...s0]), 'application/json')).status, 'therapist: refused, it answers about OTHER people').toBe(403);
    expect((await get(url(p0, [...s0]).replace('therapist-absence-indicators', 'therapist_absence_indicators'), 'application/json')).status, 'kebab-case only').toBe(404);
    expect((await get('/therapist-absence-indicators', 'application/json')).status, 'fails closed without a therapist').toBe(400);

    // Oracle: dates only, never printed against a person.
    const practices = (await get('/v2/practices?page=1&itemsPerPage=1500')).body;
    const lead = new Map((Array.isArray(practices) ? practices : practices.member).map((p: any) => [p.id, p.leadTimeDays ?? 21]));
    const today = new Date().toISOString().slice(0, 10);
    const combos: Record<string, number> = {}; const wrong: string[] = []; let n = 0;
    for (const [pid, s] of sample) {
      const end = new Date(Date.now() + (lead.get(pid) as number) * 864e5).toISOString().slice(0, 10);
      const answer = (await get(url(pid, [...s]), 'application/json')).body;
      for (const ind of (Array.isArray(answer) ? answer : answer.member)) {
        expect(Object.keys(ind).sort(), 'the payload carries no date and no absence type').toEqual(['absentInLeadTimeWindow', 'absentToday', 'therapistId']);
        const days = (await get(`/absence-days?user=${ind.therapistId}&itemsPerPage=1000`)).body.member.map((d: any) => d.date.slice(0, 10));
        const t = days.includes(today); const w = days.some((d: string) => d >= today && d <= end);
        combos[`${t}/${w}`] = (combos[`${t}/${w}`] ?? 0) + 1; n++;
        if (ind.absentToday !== t || ind.absentInLeadTimeWindow !== w) wrong.push(`therapist ${ind.therapistId} at practice ${pid}`);
        if (ind.absentToday) expect(ind.absentInLeadTimeWindow, 'today is inside the window').toBe(true);
      }
    }
    console.log(`  ${n} therapists over ${sample.length} practices; today/window combinations ${JSON.stringify(combos)}; disagreements ${wrong.length}`);
    expect(wrong).toEqual([]);
  });
});
