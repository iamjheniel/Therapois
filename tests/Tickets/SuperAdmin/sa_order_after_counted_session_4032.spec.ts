import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4032 (PR #4051, merged into `release/3.16.0` 2026-10-13 03:54Z) — the frequency/lead-time rule
 * moves a VO to "Bestellen" only once it has a COUNTED session (a documented treatment or a refusal WITH
 * the patient's signature; not an unsigned refusal, not a planned session), in both places it runs: the
 * nightly `app:prescription:transition-order` and the check right after a session is saved.
 *
 * NIGHTLY HALF — read from the RECORD, since a client cannot run the job. Two nightly runs have happened
 * since the deploy (13 and 14 Oct, ~20:17 UTC). (a) Every frequency-rule move into Bestellen since 13 Oct
 * (the log entries carrying `lead_time_days`) had a counted session saved before it. (b) The contrast:
 * every OPEN "Vom Admin" VO whose only sessions do not count — the population the old rule moved — still
 * has no follow-up status and no automatic entry. (c) The other routes (expiry, Blanko, discharge at
 * creation, by hand) still put VOs on Bestellen without a counted session.
 *
 * SAME-DAY HALF — WRITES TO STAGING: fresh VOs of the PM's shape (6 × KG, frequency 1-3, therapist Karsten
 * Jahns, practice "ZZ FT4032P16", standard 21-day lead time, so due from day one) for the PM's patient
 * "A FT4032P16", each given one session through `POST /activities/bulk` (the Doku modal's own endpoint),
 * and read back. Every VO created is soft-deleted in a `finally` (restorable for 30 days, #3671).
 */

const API = 'https://api.staging.therapios.de';
const SA = STAGING_CREDENTIALS.superadmin;
const SEED = '119620-1'; // the PM's VO "A": its patient, practice, doctor, ICD and entity are reused
const COUNTED = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature);
const SINCE = '2026-10-13T03:54:00+00:00'; // PR #4051 merged

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: SA.email, password: SA.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  expect(token, 'logged in').toBeTruthy();
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' };
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: H, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const send = (method: 'post' | 'patch', path: string, data: unknown, ct = 'application/ld+json') =>
    request[method](`${API}${path}`, { headers: { ...H, 'Content-Type': method === 'patch' ? 'application/merge-patch+json' : ct }, data, timeout: 120_000 });
  const pages = async (path: string, per = 200): Promise<any[]> => {
    const out: any[] = [];
    for (let p = 1; ; p++) {
      const b = await get(`${path}${path.includes('?') ? '&' : '?'}itemsPerPage=${per}&page=${p}`);
      out.push(...b.member);
      if (!b.member.length || out.length >= (b.totalItems ?? Infinity) || b.member.length < per) return out;
    }
  };
  return { get, send, pages };
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);
const pidOf = (a: any) => idOf(a.prescription);
const berlinDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(d);
const dayOffset = (n: number) => berlinDay(new Date(Date.now() + n * 864e5));

/** Activities of many VOs at once (`prescription[]` is the batched filter). */
async function activitiesOf(pages: (p: string, per?: number) => Promise<any[]>, ids: number[]) {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 20) out.push(...await pages(`/activities?${ids.slice(i, i + 20).map((x) => `prescription[]=${x}`).join('&')}`));
  return out;
}

test.describe('#4032 a VO goes to "Bestellen" only after its first counted session', () => {
  test.describe.configure({ mode: 'serial' });

  test('Nightly half from the record — every frequency move since the deploy had a counted session; open VOs with only non-counting sessions stay empty', {
    tag: ['@SuperAdmin', '@OrderAfterCountedSession4032', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const { get, pages } = await api(request);

    // (a) Every move into Bestellen since the deploy, newest first (`createdAt[after]` is silently
    // ignored on this collection, `order[createdAt]` is not).
    const moves: any[] = [];
    for (let p = 1; ; p++) {
      const b = await get(`/prescription_logs?itemsPerPage=200&type=field_change&order[createdAt]=desc&page=${p}`);
      for (const l of b.member) if (l.createdAt >= SINCE && l.meta?.field === 'followupStatus' && l.newValue === 'order') moves.push(l);
      if (!b.member.length || b.member.at(-1).createdAt < SINCE) break;
    }
    // Classify every AUTOMATIC move by its route. The frequency rule is whatever is not expiry, Blanko or
    // discharge: the 13 Oct run logged it as a bare `{field, type: automatic}` (VO 9575-1) and only later
    // runs and the after-session check carry `lead_time_days`, so the meta alone cannot be the classifier.
    const auto = moves.filter((l) => l.meta?.type === 'automatic');
    const ids = [...new Set(auto.map((l) => idOf(l.prescription)))];
    const vos: any[] = [];
    for (let i = 0; i < ids.length; i += 30) vos.push(...(await get(`/prescriptions?itemsPerPage=100&${ids.slice(i, i + 30).map((x) => `id[]=${x}`).join('&')}`)).member);
    const acts = await activitiesOf(pages, ids);
    const routes: Record<string, number> = {}; const without: string[] = []; let nightly = 0;
    for (const l of auto) {
      const v = vos.find((x) => x.id === idOf(l.prescription));
      const logs = (await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=200`)).member as any[];
      const expiredThen = logs.some((x) => /abgelaufen|expir/i.test(`${x.type} ${x.newValue} ${JSON.stringify(x.meta)}`) && Math.abs(Date.parse(x.createdAt) - Date.parse(l.createdAt)) < 120_000);
      const route = expiredThen ? 'expiry' : v.blankoVO ? 'blanko' : v.isDischargeManagement ? 'discharge' : 'frequency';
      routes[route] = (routes[route] ?? 0) + 1;
      if (route !== 'frequency') continue;
      if (!l.createdBy) nightly++;
      const before = acts.filter((a) => pidOf(a) === v.id && Date.parse(a.createdAt) <= Date.parse(l.createdAt) + 5_000);
      if (!before.some(COUNTED)) without.push(`${l.createdAt} ${v.prescriptionId} (${before.length} rows, none counted)`);
    }
    const nights = [...new Set(auto.filter((l) => !l.createdBy && l.createdAt.slice(11, 13) === '20').map((l) => l.createdAt.slice(0, 16)))];
    console.log(`  moves into Bestellen since ${SINCE}: ${moves.length} (automatic ${auto.length}: ${JSON.stringify(routes)}; frequency rule in a nightly run ${nightly}, after a session ${(routes.frequency ?? 0) - nightly}); nightly runs seen ${nights.join(', ')}`);
    for (const w of without) console.log(`    ✘ ${w}`);
    expect(nightly, 'anti-vacuity: the nightly rule has run and moved VOs since the deploy').toBeGreaterThan(0);
    expect(without, 'AC1: no frequency move without a counted session').toEqual([]);

    // (b) The contrast: open "Vom Admin" VOs whose ONLY sessions do not count (taken from every session
    // dated since 1 Sep). Under the old rule any such row was enough to move a due VO.
    const recent = await pages('/activities?date[after]=2026-09-01');
    const cand = [...new Set(recent.filter((a) => !COUNTED(a)).map(pidOf))];
    const cvos: any[] = [];
    for (let i = 0; i < cand.length; i += 30) cvos.push(...(await get(`/prescriptions?itemsPerPage=100&${cand.slice(i, i + 30).map((x) => `id[]=${x}`).join('&')}`)).member);
    const all = await activitiesOf(pages, cand);
    const target = cvos.filter((v) => ['Aktiv', 'Bereit', 'For Review', 'Pending'].includes(v.treatmentStatus) && v.orderingStatus === 'By Admin'
      && !v.isDischargeManagement && !v.blankoVO && !all.filter((a) => pidOf(a) === v.id).some(COUNTED));
    const report: string[] = []; const moved: string[] = []; let due = 0;
    for (const v of target) {
      const mine = all.filter((a) => pidOf(a) === v.id);
      const practice = await get(`/v2/practices?itemsPerPage=1&id=${idOf(v.practice)}`);
      const lead = practice.member?.[0]?.leadTimeDays ?? 21;
      const isDue = v.totalTreatments - v.activityCount <= (lead / 7) * (v.actualFrequency?.frequencyPerWeek ?? 0);
      if (isDue) due++;
      const autoLogs = (await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=100`)).member
        .filter((l: any) => l.meta?.field === 'followupStatus' && l.meta?.type === 'automatic');
      report.push(`${v.prescriptionId} ${v.insuranceType} ${v.treatmentStatus}: sessions ${mine.map((a) => `${a.date.slice(0, 10)} ${a.treatmentType === 'planned' ? 'planned' : 'refused, unsigned'}`).join('; ')} · activityCount ${v.activityCount} · ${v.totalTreatments - v.activityCount} left, lead ${lead} d → ${isDue ? 'DUE' : 'not due'} · Folge-VO ${v.followupStatus ?? '—'} · automatic entries ${autoLogs.length}`);
      if (v.followupStatus || autoLogs.length) moved.push(v.prescriptionId);
    }
    for (const r of report) console.log(`    ${r}`);
    expect(target.length, 'anti-vacuity: open VOs with only non-counting sessions exist').toBeGreaterThan(0);
    expect(due, 'anti-vacuity: some are due by frequency and lead time, so the old rule would have moved them').toBeGreaterThan(0);
    expect(moved, 'AC1/AC3: none of them is on Bestellen or has an automatic follow-up entry').toEqual([]);
    for (const n of ['119620-1', '119621-1', '119622-1', '119629-1']) expect(target.map((v) => v.prescriptionId), `the ticket's case ${n} is in the population`).toContain(n);
  });

  test('AC4 from the record — expiry, Blanko, discharge at creation and by hand still reach Bestellen with no counted session; AC4 row 6 nothing taken off', {
    tag: ['@SuperAdmin', '@OrderAfterCountedSession4032', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const { get, pages } = await api(request);
    const nums = ['119627-1', '119631-1', '119630-1', '119623-1', '119628-1', '11040-1', '11106-1', '117004-1'];
    const vos = (await get(`/prescriptions?itemsPerPage=50&${nums.map((n) => `prescriptionId[]=${n}`).join('&')}`)).member as any[];
    const acts = await activitiesOf(pages, vos.map((v) => v.id));
    const by = (n: string) => vos.find((v) => v.prescriptionId === n);
    // A discharge VO's order at creation is logged as `follow_up_status_change`, everything else as a
    // `field_change` on followupStatus.
    const entry = async (v: any) => (await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=100`)).member
      .filter((l: any) => (l.meta?.field === 'followupStatus' || l.type === 'follow_up_status_change') && l.newValue === 'order');
    const rows: [string, string, (v: any, e: any[]) => boolean][] = [
      ['119627-1', 'expiry (start deadline missed, GKV, no session)', (v, e) => v.treatmentStatus === 'Abgelaufen' && e.some((l) => l.meta.type === 'automatic' && !('lead_time_days' in l.meta))],
      ['119631-1', 'Blanko date rule (issue + 91 d, PKV, no session)', (v, e) => v.blankoVO && v.treatmentStatus === 'Aktiv' && e.some((l) => l.meta.type === 'automatic')],
      ['119630-1', 'discharge VO, Bestellen at creation', (v, e) => v.isDischargeManagement && e.some((l) => l.meta.type === 'automatic')],
      ['119623-1', 'set by hand by a regular Admin', (_v, e) => e.some((l) => l.meta.type === 'manual')],
      ['119628-1', 'set by hand, stays (row 6)', (_v, e) => e.some((l) => l.meta.type === 'manual')],
    ];
    for (const [n, what, ok] of rows) {
      const v = by(n); expect(v, n).toBeTruthy();
      const e = await entry(v);
      const counted = acts.filter((a) => pidOf(a) === v.id && COUNTED(a)).length;
      console.log(`  ${n} ${what}: ${v.treatmentStatus}, Folge-VO ${v.followupStatus}, counted sessions ${counted}, entries ${e.map((l: any) => `${l.createdAt.slice(0, 16)} ${l.meta.type}`).join(', ')}`);
      expect(v.followupStatus, `${n}: on Bestellen`).toBe('order');
      expect(counted, `${n}: with no counted session`).toBe(0);
      expect(ok(v, e), `${n}: by the ${what} route`).toBe(true);
    }
    for (const n of ['11040-1', '11106-1', '117004-1']) {
      const v = by(n);
      if (!v) { console.log(`  ${n}: not on staging (the ticket's 11040-1/11106-1 are production VOs)`); continue; }
      console.log(`  row 6: ${n} Folge-VO ${v.followupStatus}`);
      expect(v.followupStatus, `row 6: ${n} stays on Bestellen`).toBe('order');
    }
  });

  test('Same-day half (writes) — after a saved session the VO moves only when the session counts; Praxis / ER bestellt selbst / discharge never move', {
    tag: ['@SuperAdmin', '@OrderAfterCountedSession4032', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const { get, send } = await api(request);
    const seed = (await get(`/prescriptions?prescriptionId[]=${SEED}`)).member[0];
    expect(seed, `the PM's seed VO ${SEED}`).toBeTruthy();
    const practice = (await get(`/v2/practices?itemsPerPage=1&id=${idOf(seed.practice)}`)).member[0];
    console.log(`  shape from ${SEED}: practice ${practice.name} (lead ${practice.leadTimeDays} d), therapist ${seed.therapist.fullName}, 6 × KG, frequency 1-3`);
    const therapist = `/users/${idOf(seed.therapist)}`;
    const created: number[] = [];
    const make = async (label: string, extra: object = {}) => {
      const r = await send('post', '/prescriptions', {
        date: `${dayOffset(-5)}T00:00:00+00:00`, patient: `/patients/${idOf(seed.patient)}`,
        therapist, practice: `/practices/${idOf(seed.practice)}`, doctor: `/doctors/${idOf(seed.doctor)}`,
        icdCode: `/icd_codes/${idOf(seed.icdCode)}`, diagnosisCode: seed.diagnosisCode, diagnosisDescription: seed.diagnosisDescription,
        prescribedTreatments: [{ treatment: '/treatments/71', numberOfTreatments: '6', frequencyPerWeek: '1-3' }],
        insuranceType: 'public', versichertenstatus: '1000', therapyType: 'physiotherapy', mode: 'individual',
        entity: `/entities/${idOf(seed.entity)}`, elderlyCareHome: `/elderly_care_homes/${idOf(seed.elderlyCareHome)}`,
        treatmentStatus: 'Aktiv', actionRequired: false, ...extra,
      });
      expect(r.status(), `${label}: ${await r.text()}`).toBe(201);
      const v = await r.json(); created.push(v.id);
      return { ...v, label };
    };
    const read = (v: any) => get(`/prescriptions/${v.id}`);
    const session = async (v: any, s: object, date = dayOffset(0)) => {
      const r = await send('post', '/activities/bulk', [{ prescription: `/prescriptions/${v.id}`, therapist, date, treatmentType: 'done', type: 'notes', notes: `QA #4032 ${v.label}`, ...s }], 'application/json');
      expect(r.status(), `${v.label}: session saved — ${await r.text()}`).toBe(200);
    };
    /** The rule runs when the session is flushed, so the answer is there within seconds; poll to 30 s. */
    const settle = async (v: any, want: 'order' | null) => {
      let x: any;
      for (let i = 0; i < 10; i++) { x = await read(v); if ((x.followupStatus ?? null) === want && want === 'order') break; await new Promise((z) => setTimeout(z, 3_000)); }
      const logs = (await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=100`)).member.filter((l: any) => l.meta?.field === 'followupStatus');
      console.log(`    ${v.label} (${x.prescriptionId}): Folge-VO ${x.followupStatus ?? '—'}, activityCount ${x.activityCount}, entries ${logs.map((l: any) => `${l.oldValue}→${l.newValue} ${l.meta.type}${l.meta.lead_time_days ? ` lead ${l.meta.lead_time_days} / ${l.meta.remaining_treatments} left` : ''}`).join('; ') || 'none'}`);
      return { x, logs };
    };

    try {
      // AC3 row 1 / AC2 "refused, unsigned": stays empty; then a treatment (dated yesterday — one entry
      // per VO and day) moves it at once (QA step 3).
      const a = await make('unsigned refusal');
      await session(a, { rejectedTreatment: true, rejectedTreatmentWithSignature: false });
      let s = await settle(a, null);
      expect([s.x.followupStatus ?? null, s.x.activityCount, s.logs.length], 'unsigned refusal: no follow-up status, not counted').toEqual([null, 0, 0]);
      await session(a, {}, dayOffset(-1));
      s = await settle(a, 'order');
      expect(s.x.followupStatus, 'then a documented treatment moves it at once').toBe('order');
      expect(s.logs.at(-1)?.meta?.lead_time_days, 'by the frequency rule').toBeDefined();

      // AC3 row 3 / AC2 "planned": stays empty.
      const b = await make('planned session');
      await session(b, { treatmentType: 'planned' }, dayOffset(3));
      s = await settle(b, null);
      expect([s.x.followupStatus ?? null, s.x.activityCount, s.logs.length], 'planned: no follow-up status, not counted').toEqual([null, 0, 0]);

      // AC3 row 6: a refusal WITH the patient's signature counts.
      const c = await make('signed refusal');
      await session(c, { rejectedTreatment: true, rejectedTreatmentWithSignature: true });
      s = await settle(c, 'order');
      expect([s.x.followupStatus, s.x.activityCount], 'signed refusal: counted and moved').toEqual(['order', 1]);
      expect(s.logs.at(-1)?.meta?.type).toBe('automatic');

      // AC3 row 5: one documented treatment moves it the same day (the control for the rows below).
      const d = await make('documented treatment');
      await session(d, {});
      s = await settle(d, 'order');
      expect([s.x.followupStatus, s.x.activityCount], 'treatment: counted and moved').toEqual(['order', 1]);

      // AC5: a PKV VO moves the same way once it has a counted session.
      // A new PKV VO for a patient without a signed fee agreement starts on "For Review" (Hono gate), which
      // the ordering rule never touches — the PM set theirs (119629-1) to Aktiv; so is this one.
      const p = await make('PKV, documented treatment', { insuranceType: 'private' });
      expect((await read(p)).treatmentStatus, 'PKV without a signed Hono starts on For Review').toBe('For Review');
      expect((await send('patch', `/prescriptions/${p.id}`, { treatmentStatus: 'Aktiv' })).ok()).toBe(true);
      expect((await read(p)).treatmentStatus).toBe('Aktiv');
      await session(p, {});
      s = await settle(p, 'order');
      expect(s.x.followupStatus, 'PKV with a counted session: moved like any VO').toBe('order');

      // AC4 row 5: same shape and session, ordering "Praxis" / "ER bestellt selbst" → never moved.
      for (const os of ['Praxis', 'ER bestellt selbst']) {
        const v = await make(`ordering "${os}", treatment`, { orderingStatus: os });
        await session(v, {});
        s = await settle(v, null);
        expect([s.x.orderingStatus, s.x.followupStatus ?? null, s.x.activityCount], `${os}: counted but never moved`).toEqual([os, null, 1]);
      }

      // AC4 row 2: a discharge VO gets Bestellen at creation; emptied, a counted session does not move it.
      const e = await make('discharge VO', { isDischargeManagement: true });
      let ex = await read(e);
      console.log(`    discharge VO ${ex.prescriptionId}: at creation Folge-VO ${ex.followupStatus}, activityCount ${ex.activityCount}`);
      expect(ex.followupStatus, 'discharge VO: Bestellen at creation, no session needed').toBe('order');
      expect((await send('patch', `/prescriptions/${e.id}`, { followupStatus: null })).ok()).toBe(true);
      await session(e, {});
      s = await settle(e, null);
      expect([s.x.followupStatus ?? null, s.x.activityCount], 'discharge VO: excluded from the automatic rule').toEqual([null, 1]);
    } finally {
      for (const id of [...created].reverse()) {
        const r = await send('patch', `/prescriptions/${id}/delete`, { reason: 'other', note: 'QA #4032 test fixture', parentChoice: 'unchanged' });
        console.log(`  cleanup: VO ${id} soft-deleted → ${r.status()}`);
      }
    }
  });
});
