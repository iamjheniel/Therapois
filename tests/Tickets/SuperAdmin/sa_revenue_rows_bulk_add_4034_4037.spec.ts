import { test, expect, type APIRequestContext, type Page, type BrowserContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4034 (a VO's revenue everywhere is the sum of its sessions' priced rows; commits 28d342155 +
 * PR #4074) and #4037 (add one Heilmittel or fee to several sessions at once, POST
 * /activity_treatments/bulk; commit 8f94d3152). Both on release/3.17.0 since 13 Oct.
 *
 * #4034 oracle: `totalRevenue` must equal the sum of `calculatedTariff` over every session row NOT in the
 * VO's `uncountedActivityTreatmentIds` (the "Zählt nicht" rows), plus the Heilmittel rows once more on a
 * legacy Doppelbehandlung session (calculatedTariff never doubles, the engine does, #3793). Checked on the
 * ticket's staging VOs, on a book sample, against the V2 list, and against the SQL engine (the risk list's
 * per-VO `revenue`).
 *
 * #4037: the decision per session is server-side, and `dryRun: true` returns it without writing — so the
 * same-day and Blanko-unit rules are read off the PM's fixtures without touching them. The writes run on a
 * THROW-AWAY VO for the QA patient of 105100-4 (soft-deleted in afterAll). Its first session is refused
 * without a signature, which is exactly #4034's one-time-fee fallback shape, so the two tickets are checked
 * together: every bulk add is followed by the revenue the rows must give.
 */
const SEED = 36117; // 105100-4: GKV Physiotherapie of the QA patient "Blanko Zwei FT3642T"
const TR = { KG: 71, MT: 72, KMT: 74, HB_PT: 13, HBH_PT: 14, AB_P: 2 };
const F4034 = [
  { vo: '8471-1', total: 256.32, uncounted: 0 }, // fee per visit not listed on the VO
  { vo: '9136-1', total: 79.33, uncounted: 0 }, // Blanko: second Heilmittel priced
  { vo: '199-25', total: 256.32, uncounted: 0 }, // AB-P listed, on no session → not counted
  { vo: '5866-4', total: 841.31, uncounted: 1 }, // two 06.07 sessions with HBH-PT → one "Zählt nicht"
  { vo: '7640-1', total: null, uncounted: 0 }, // Blanko Ergo; HBH-E-BV repriced since 12 Oct, so rows only
];
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const r2 = (n: number) => Math.round(n * 100) / 100;

class Api {
  token = '';
  constructor(public req: APIRequestContext) {}
  async login(c = STAGING_CREDENTIALS.superadmin) {
    for (let i = 0; i < 6; i++) {
      const r = await this.req.post(`${API_BASE}/auth`, { data: { username: c.email, password: c.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) return (await r.json()).token as string;
      await new Promise((z) => setTimeout(z, 10_000));
    }
    throw new Error('login failed');
  }
  async get(path: string): Promise<any> {
    for (let i = 0; ; i++) {
      const r = await this.req.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, timeout: 180_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r?.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  }
  async send(method: string, path: string, data: unknown, token = this.token, ct = 'application/json') {
    const r = await this.req.fetch(`${API_BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': ct, Accept: 'application/json' }, data: JSON.stringify(data), timeout: 180_000 });
    const t = await r.text(); let b: any = t; try { b = JSON.parse(t); } catch { /* raw */ }
    return { status: r.status(), body: b };
  }
  bulk(vo: number, treatment: number, activities: number[], extra: Record<string, unknown> = {}, token?: string) {
    return this.send('POST', '/activity_treatments/bulk', { prescription: vo, treatment, activities, ...extra }, token);
  }
  async rowsOf(voIds: number[]) {
    const acts: any[] = [];
    for (let i = 0; i < voIds.length; i += 30) acts.push(...await this.get(`/activities?${voIds.slice(i, i + 30).map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=3000`));
    return acts;
  }
  /**
   * #4034's oracle for one VO: the counted rows (Doppelbehandlung Heilmittel twice), plus — since PR #4401
   * (30 Oct) — each COUNTED session without rows at its `revenueFromVoList` (`{heilmittel, fees}`, priced
   * from the VO's Heilmittel list; the Heilmittel part doubles on a Doppelbehandlung, the fee part does not).
   */
  static rowSum(item: any, acts: any[]) {
    const unc = new Set<number>(item.uncountedActivityTreatmentIds ?? []);
    let sum = 0;
    for (const a of acts) {
      const counted = a.treatmentType !== 'planned' && !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true);
      if (counted && !(a.activityTreatments ?? []).length && a.revenueFromVoList) {
        sum += Number(a.revenueFromVoList.heilmittel ?? 0) * (a.doubleTreatment === true ? 2 : 1) + Number(a.revenueFromVoList.fees ?? 0);
      }
    }
    for (const a of acts) for (const r of a.activityTreatments ?? []) {
      if (unc.has(idOf(r))) continue;
      sum += Number(r.calculatedTariff ?? 0);
      if (a.doubleTreatment === true && r.treatment?.kind === 'treatment') sum += Number(r.calculatedTariff ?? 0);
    }
    return r2(sum);
  }
  async v2Total(voNumber: string) {
    const v = await this.get(`/v2/prescriptions?prescriptionId[]=${encodeURIComponent(voNumber)}&itemsPerPage=5`);
    return (Array.isArray(v) ? v : v.member).find((x: any) => x.prescriptionId === voNumber)?.totalRevenue;
  }
}

test.describe('#4034 / #4037 — revenue from session rows, and the bulk add on the validation page', () => {
  test.describe.configure({ mode: 'serial' });
  let api: Api; let reqCtx: APIRequestContext;
  let vo: { id: number; prescriptionId: string } | null = null;
  let S: number[] = []; // S[0] refused w/o signature (earliest), S[1], S[2] done, S[3] planned

  test.beforeAll(async ({ playwright }) => {
    reqCtx = await playwright.request.newContext();
    api = new Api(reqCtx);
    api.token = await api.login();
  });
  test.afterAll(async () => {
    if (vo) {
      const r = await api.send('PATCH', `/prescriptions/${vo.id}/delete`, { reason: 'other', note: 'QA #4034/#4037 throw-away VO', parentChoice: 'unchanged' }, api.token, 'application/merge-patch+json');
      console.log(`  cleanup: VO ${vo.prescriptionId} soft-deleted → ${r.status}`);
    }
    await reqCtx?.dispose();
  });

  test('#4034 AC1-AC3 — the ticket\'s staging VOs: total = counted rows, one "Zählt nicht" on 5866-4, V2 list agrees', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly'],
  }, async () => {
    const list = await api.get(`/prescriptions?${F4034.map((f) => `prescriptionId[]=${f.vo}`).join('&')}&itemsPerPage=20`);
    for (const f of F4034) {
      const item = await api.get(`/prescriptions/${list.find((p: any) => p.prescriptionId === f.vo).id}`);
      const acts = await api.rowsOf([item.id]);
      const rows = Api.rowSum(item, acts);
      const v2 = await api.v2Total(f.vo);
      console.log(`  ${f.vo}: totalRevenue ${r2(item.totalRevenue)} · counted rows ${rows} · uncounted ${JSON.stringify(item.uncountedActivityTreatmentIds)} · V2 list ${r2(v2)}`);
      expect(r2(item.totalRevenue), `${f.vo} total = counted rows`).toBe(rows);
      if (f.total !== null) expect(r2(item.totalRevenue), `${f.vo} the ticket's "after"`).toBe(f.total);
      expect(item.uncountedActivityTreatmentIds.length, `${f.vo} "Zählt nicht" rows`).toBe(f.uncounted);
      expect(r2(v2), `${f.vo} V2 list`).toBe(r2(item.totalRevenue));
    }
    // 5866-4: the uncounted row is the HBH-PT of the SECOND 06.07 session (by id), not the first.
    const v = list.find((p: any) => p.prescriptionId === '5866-4');
    const item = await api.get(`/prescriptions/${v.id}`);
    const jul6 = (await api.rowsOf([v.id])).filter((a) => a.date.startsWith('2026-07-06')).sort((a, b) => a.id - b.id);
    const hbh = jul6.map((a) => idOf(a.activityTreatments.find((r: any) => r.treatment?.code === 'HBH-PT')));
    expect(item.uncountedActivityTreatmentIds).toEqual([hbh[1]]);
  });

  test('#4034 AC2 row 6 (PR #4401) — a session without rows is priced from the VO\'s Heilmittel list, and the totals still add up', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly'],
  }, async () => {
    test.setTimeout(180_000);
    // The PM's FT VOs of 31 Oct: 96531213-1 (KG only; session 14.10 without rows) and 96536200-1 (KG + HBH-PT + AB-P;
    // 26.10 without rows, 27.10 a Doppelbehandlung without rows, 28.10 refused without a signature).
    const cases = [
      { vo: '96531213-1', total: 418.63, rowless: [{ date: '2026-10-14', heilmittel: 29.63, fees: 0 }] },
      { vo: '96536200-1', total: 465.76, rowless: [{ date: '2026-10-26', heilmittel: 29.63, fees: 13.09 }, { date: '2026-10-27', heilmittel: 29.63, fees: 13.09, double: true }] },
    ];
    for (const c of cases) {
      const id = (await api.get(`/prescriptions?prescriptionId[]=${c.vo}`))[0].id;
      const item = await api.get(`/prescriptions/${id}`);
      const acts = await api.rowsOf([id]);
      for (const r of c.rowless) {
        const a = acts.find((x) => x.date?.startsWith(r.date));
        expect(a?.activityTreatments ?? [], `${c.vo} ${r.date} has no rows`).toEqual([]);
        expect(a?.revenueFromVoList, `${c.vo} ${r.date} priced from the VO list`).toEqual({ heilmittel: r.heilmittel, fees: r.fees });
        expect(a?.doubleTreatment === true, `${c.vo} ${r.date} Doppelbehandlung`).toBe(!!r.double);
      }
      const withRows = acts.filter((a) => (a.activityTreatments ?? []).length);
      expect(withRows.every((a) => a.revenueFromVoList === undefined), `${c.vo}: only row-less sessions carry the VO-list figure`).toBe(true);
      console.log(`  ${c.vo}: total ${r2(item.totalRevenue)} · oracle ${Api.rowSum(item, acts)} · V2 ${r2(await api.v2Total(c.vo))}`);
      expect(r2(item.totalRevenue)).toBe(c.total);
      expect(Api.rowSum(item, acts)).toBe(c.total);
      expect(r2(await api.v2Total(c.vo))).toBe(c.total);
    }
  });

  test('#4034 AC1/AC5 — a book sample: every VO\'s total equals its counted rows, and the V2 list equals the item', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(1_200_000);
    const total = (await (await reqCtx.get(`${API_BASE}/prescriptions?itemsPerPage=1`, { headers: { Authorization: `Bearer ${api.token}`, Accept: 'application/ld+json' } })).json()).totalItems;
    const last = Math.ceil(total / 30);
    const pages = [...new Set([...[...Array(10)].map((_, i) => Math.floor((i + 0.5) * last / 10) + 1), last - 3, last - 2, last - 1, last])];
    let n = 0; const bad: string[] = []; const v2bad: string[] = []; let uncountedVos = 0; let doubleVos = 0;
    for (const pg of pages) {
      const l = await api.get(`/prescriptions?itemsPerPage=30&page=${pg}`);
      const acts = await api.rowsOf(l.map((p: any) => p.id));
      const by = new Map<number, any[]>(); for (const a of acts) { const k = idOf(a.prescription); by.set(k, [...(by.get(k) ?? []), a]); }
      const v2 = await api.get(`/v2/prescriptions?${l.map((p: any) => `prescriptionId[]=${encodeURIComponent(p.prescriptionId)}`).join('&')}&itemsPerPage=100`);
      const v2by = new Map((Array.isArray(v2) ? v2 : v2.member).map((x: any) => [x.prescriptionId, x.totalRevenue]));
      for (const p of l) {
        const as = by.get(p.id) ?? []; if (!as.length) continue;
        const item = await api.get(`/prescriptions/${p.id}`);
        n++;
        if ((item.uncountedActivityTreatmentIds ?? []).length) uncountedVos++;
        if (as.some((a) => a.doubleTreatment === true)) doubleVos++;
        const rows = Api.rowSum(item, as);
        if (Math.abs(rows - r2(item.totalRevenue ?? 0)) > 0.011) bad.push(`${p.prescriptionId} total ${r2(item.totalRevenue)} rows ${rows}`);
        if (v2by.has(p.prescriptionId) && Math.abs(Number(v2by.get(p.prescriptionId) ?? 0) - Number(item.totalRevenue ?? 0)) > 0.011) v2bad.push(`${p.prescriptionId} v2 ${v2by.get(p.prescriptionId)} item ${item.totalRevenue}`);
      }
    }
    console.log(`  ${n} VOs with sessions over pages ${pages.join(',')}: rows≠total ${bad.length}, V2≠item ${v2bad.length}; VOs with a "Zählt nicht" row ${uncountedVos}, with a Doppelbehandlung ${doubleVos}`);
    for (const b of [...bad, ...v2bad].slice(0, 20)) console.log(`    ${b}`);
    expect(n).toBeGreaterThan(200);
    expect(doubleVos, 'the sample holds Doppelbehandlung VOs (the doubling rule is exercised)').toBeGreaterThan(0);
    expect(bad).toEqual([]);
    expect(v2bad).toEqual([]);
  });

  test('#4034 AC5 — the SQL engine (risk list "Wert") equals the PHP total on a 150-VO sample', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    const risks = await api.get('/kpis/orga/risks?pagination=false');
    const rows: any[] = (Array.isArray(risks) ? risks[0] : risks.member?.[0] ?? risks).rows;
    // Keyed by the VO's id; a VO with no revenue serves `revenue` null (≡ 0).
    const byId = new Map<number, number>(); for (const x of rows) byId.set(Number(x.prescriptionId), Number(x.revenue ?? 0));
    const ids = [...byId.keys()]; const step = Math.max(1, Math.floor(ids.length / 150));
    const sample = ids.filter((_, i) => i % step === 0).slice(0, 150);
    let ok = 0; const bad: string[] = [];
    for (const id of sample) {
      const item = await api.get(`/prescriptions/${id}`);
      if (Math.abs(byId.get(id)! - Number(item.totalRevenue ?? 0)) < 0.011) ok++; else bad.push(`${item.prescriptionId} SQL ${byId.get(id)} PHP ${item.totalRevenue}`);
    }
    console.log(`  risk rows ${rows.length}; sample ${ok + bad.length}: SQL == PHP ${ok}`); for (const b of bad) console.log(`    ${b}`);
    expect(ok + bad.length).toBeGreaterThan(140);
    expect(bad).toEqual([]);
  });

  test('#4037 AC3/AC5 — dry runs on the PM\'s fixtures (nothing written), the PM\'s run on record, and the role gate', {
    tag: ['@SuperAdmin', '@BulkAdd4037', '@ReadOnly'],
  }, async () => {
    // 61313-2 (Blanko PT, treatment count 0): 30.06 holds two sessions, 262093 (carries HB-PT-BV) and 262096.
    const pair = [262093, 262096];
    const before = (await api.rowsOf([28448])).flatMap((a) => (a.activityTreatments ?? []).map(idOf)).sort();
    const neither = await api.bulk(28448, TR.HB_PT, pair, { dryRun: true });
    console.log(`  61313-2 30.06 pair, HB-PT (neither carries it): ${JSON.stringify(neither.body)}`);
    expect(neither.body).toMatchObject({ code: 'HB-PT', added: 1, skipped: 1, prescriptionUnits: 1, addedToPrescription: false });
    const one = await api.bulk(28448, 76 /* HB-PT-BV, listed */, pair, { dryRun: true });
    console.log(`  61313-2 30.06 pair, HB-PT-BV (262093 carries it): ${JSON.stringify(one.body)}`);
    expect(one.body).toMatchObject({ added: 0, skipped: 2, prescriptionUnits: null });
    const after = (await api.rowsOf([28448])).flatMap((a) => (a.activityTreatments ?? []).map(idOf)).sort();
    expect(after, 'a dry run writes nothing').toEqual(before);

    // The PM's run of 21/22 Oct: the VO lines it wrote carry criterion 5's unit counts.
    for (const [id, want] of [[28800, { 'HB-PT': '6', 'AB-P': '1' }], [28448, { 'HB-PT-BV': '5', 'HBH-E-BV': '5' }]] as const) {
      const it = await api.get(`/prescriptions/${id}`);
      const lines = Object.fromEntries(it.prescribedTreatments.map((l: any) => [l.treatment?.code, l.numberOfTreatments]));
      console.log(`  ${it.prescriptionId}: treatment count ${it.totalTreatments}, lines ${JSON.stringify(lines)}`);
      expect(lines).toMatchObject(want);
      if (id === 28800) expect(Object.keys(lines), 'KG/KGM-H/AEB on the sessions did not go onto the VO').not.toEqual(expect.arrayContaining(['KG']));
    }

    // Admins only: a therapist's request (a dry run, so harmless even if it got through) is refused.
    const ther = await api.login(STAGING_CREDENTIALS.therapist);
    const t = await api.bulk(28448, TR.HB_PT, pair, { dryRun: true }, ther);
    console.log(`  therapist → ${t.status}`);
    expect(t.status).toBe(403);
  });

  test('#4037 AC3/AC5/AC9 + #4034 AC1/AC3 — bulk adds on a throw-away VO, with the revenue after each', {
    tag: ['@SuperAdmin', '@BulkAdd4037', '@RevenueRows4034', '@Mutating'],
  }, async () => {
    test.setTimeout(600_000);
    const seed = await api.get(`/prescriptions/${SEED}`);
    const day = (d: number) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
    const c = await api.send('POST', '/prescriptions', {
      date: `${day(-20)}T00:00:00+00:00`, patient: `/patients/${idOf(seed.patient)}`, therapist: `/users/${idOf(seed.therapist)}`,
      practice: `/practices/${idOf(seed.practice)}`, doctor: seed.doctor ? `/doctors/${idOf(seed.doctor)}` : undefined,
      icdCode: seed.icdCode ? `/icd_codes/${idOf(seed.icdCode)}` : undefined, diagnosisCode: seed.diagnosisCode, diagnosisDescription: seed.diagnosisDescription,
      prescribedTreatments: [{ treatment: `/treatments/${TR.KG}`, numberOfTreatments: '6', frequencyPerWeek: '1-2' }],
      insuranceType: 'public', versichertenstatus: '1000', therapyType: 'physiotherapy', mode: 'individual', blankoVO: false,
      entity: `/entities/${idOf(seed.entity)}`, treatmentStatus: 'Aktiv', actionRequired: false,
    });
    expect(c.status, JSON.stringify(c.body).slice(0, 300)).toBe(201);
    vo = { id: c.body.id, prescriptionId: c.body.prescriptionId };
    const th = `/users/${idOf(seed.therapist)}`;
    for (const [d, f] of [[-10, { rejectedTreatment: true, rejectedTreatmentWithSignature: false }], [-8, {}], [-6, {}], [2, { treatmentType: 'planned' }]] as const) {
      const r = await api.send('POST', '/activities/bulk', [{ prescription: `/prescriptions/${vo.id}`, therapist: th, date: `${day(d)}T09:00:00+00:00`, treatmentType: 'done', type: 'notes', notes: `QA #4034/#4037 ${d}`, ...f }]);
      expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(200);
    }
    const sessions = (await api.rowsOf([vo.id])).sort((a, b) => a.date.localeCompare(b.date));
    S = sessions.map((a) => a.id);
    console.log(`  throw-away VO ${vo.prescriptionId} (${vo.id}); sessions ${S.join(', ')} (refused w/o signature, done, done, planned)`);

    const price = (code: string) => api.get(`/treatments/${TR[code as keyof typeof TR]}`).then((t) => Number(t.tariffGkv));
    const P = { KG: await price('KG'), MT: await price('MT'), HB: await price('HB_PT'), AB: await price('AB_P') };
    const state = async (label: string, expected: number) => {
      const item = await api.get(`/prescriptions/${vo!.id}`);
      const acts = await api.rowsOf([vo!.id]);
      const lines = Object.fromEntries(item.prescribedTreatments.map((l: any) => [l.treatment?.code, l.numberOfTreatments]));
      console.log(`  ${label}: total ${r2(item.totalRevenue)} (expected ${r2(expected)}) · uncounted ${item.uncountedActivityTreatmentIds.length} · lines ${JSON.stringify(lines)} · treatment count ${item.totalTreatments}`);
      expect(r2(item.totalRevenue), `${label}: total`).toBe(r2(expected));
      expect(Api.rowSum(item, acts), `${label}: total = counted rows`).toBe(r2(item.totalRevenue));
      expect(r2(await api.v2Total(vo!.prescriptionId)), `${label}: V2 list`).toBe(r2(item.totalRevenue));
      return { item, acts, lines };
    };
    const rowIds = async () => (await api.rowsOf([vo!.id])).flatMap((a) => (a.activityTreatments ?? []).map(idOf)).sort();

    // Start: the refused session's KG adds nothing.
    await state('start', 2 * P.KG);

    // AC9 / server guards: each refusal writes nothing.
    const before = await rowIds();
    const guards = [
      ['fee not on the VO, no answer', await api.bulk(vo.id, TR.HB_PT, S), /fee the VO does not list/],
      ['Heilmittel with "add to the VO"', await api.bulk(vo.id, TR.MT, S, { addToPrescription: true }), /never added to the VO/],
      ['a session of another VO', await api.bulk(vo.id, TR.MT, [...S, 286000]), /must belong to this VO/],
      ['a session that no longer exists', await api.bulk(vo.id, TR.MT, [...S, 99999999]), /no longer exists/],
    ] as const;
    for (const [label, r, msg] of guards) {
      console.log(`  guard — ${label}: ${r.status} ${r.body?.detail}`);
      expect(r.status).toBe(422); expect(String(r.body?.detail)).toMatch(msg);
    }
    expect(await rowIds(), 'nothing written by any refusal').toEqual(before);

    // Dry runs: the unit count the fee dialog shows (AC5: the VO's treatment count, 6), AB-P only on the first session.
    expect((await api.bulk(vo.id, TR.HB_PT, S, { dryRun: true })).body).toMatchObject({ added: 3, skipped: 1, prescriptionUnits: 6 });
    expect((await api.bulk(vo.id, TR.AB_P, S.slice(1), { dryRun: true })).body, 'AB-P: first session not selected → nothing').toMatchObject({ added: 0, skipped: 3, prescriptionUnits: 1 });

    // A Heilmittel the VO does not list (MT): sessions only, planned skipped; VO lines and treatment count unchanged.
    const mt = await api.bulk(vo.id, TR.MT, S);
    console.log(`  MT: ${JSON.stringify(mt.body)}`);
    expect(mt.body).toMatchObject({ code: 'MT', added: 3, skipped: 1, prescriptionUnits: null, addedToPrescription: false });
    let s = await state('after MT', 2 * P.KG + 2 * P.MT);
    expect(s.lines).toEqual({ KG: '6' }); expect(s.item.totalTreatments).toBe(6);

    // A fee the VO does not list, answered "Ja": VO line with 6 units, once per day; the refused session's adds nothing.
    const logsBefore = (await api.get(`/prescription_logs?prescription=${vo.id}&itemsPerPage=200`)).filter((l: any) => l.type === 'heilmittel_added').length;
    const hb = await api.bulk(vo.id, TR.HB_PT, S, { addToPrescription: true });
    console.log(`  HB-PT (Ja): ${JSON.stringify(hb.body)}`);
    expect(hb.body).toMatchObject({ added: 3, skipped: 1, prescriptionUnits: 6, addedToPrescription: true });
    s = await state('after HB-PT', 2 * P.KG + 2 * P.MT + 2 * P.HB);
    expect(s.lines).toEqual({ KG: '6', 'HB-PT': '6' });
    const logsAfter = (await api.get(`/prescription_logs?prescription=${vo.id}&itemsPerPage=200`)).filter((l: any) => l.type === 'heilmittel_added');
    expect(logsAfter.length - logsBefore, 'one "Heilmittel hinzugefügt" entry for the batch').toBe(1);
    // Again, now listed: every session already carries it.
    expect((await api.bulk(vo.id, TR.HB_PT, S)).body).toMatchObject({ added: 0, skipped: 4, prescriptionUnits: null });

    // A one-time fee answered "Ja": only the first session — the refused one. #4034 (PM's option 2): it counts there.
    const ab = await api.bulk(vo.id, TR.AB_P, S, { addToPrescription: true });
    console.log(`  AB-P (Ja): ${JSON.stringify(ab.body)}`);
    expect(ab.body).toMatchObject({ added: 1, skipped: 3, prescriptionUnits: 1, addedToPrescription: true });
    s = await state('after AB-P (only on the refused first session — counts)', 2 * P.KG + 2 * P.MT + 2 * P.HB + P.AB);
    const abRow1 = s.acts.find((a) => a.id === S[0]).activityTreatments.find((r: any) => r.treatment?.code === 'AB-P');
    expect(abRow1, 'AB-P sits on the first session').toBeTruthy();
    expect(s.item.uncountedActivityTreatmentIds, 'the AB-P row counts').not.toContain(idOf(abRow1));
    expect(s.item.uncountedActivityTreatmentIds.length, 'the refused session\'s KG, MT, HB-PT add nothing').toBe(3);

    // #4034 AC3 row 2: AB-P also on a counted session → it counts there; the refused session's copy is "Zählt nicht".
    const single = await api.send('POST', '/activity_treatments', { activity: `/activities/${S[1]}`, treatment: `/treatments/${TR.AB_P}`, prescription: `/prescriptions/${vo.id}` }, api.token, 'application/ld+json');
    expect(single.status).toBe(201);
    s = await state('after AB-P on the first counted session', 2 * P.KG + 2 * P.MT + 2 * P.HB + P.AB);
    expect(s.item.uncountedActivityTreatmentIds).toContain(idOf(abRow1));
    expect(s.item.uncountedActivityTreatmentIds).not.toContain(idOf(single.body));
  });

  test('#4037 AC1/AC4/AC5/AC7 + #4034 AC5 — on screen: tick boxes, the bar, both questions ("Nein" sends nothing, "Ja" adds)', {
    tag: ['@SuperAdmin', '@BulkAdd4037', '@RevenueRows4034', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    test.skip(!vo, 'needs the throw-away VO of the previous test');
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 2000, height: 1300 }, storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    const writes: string[] = [];
    page.on('request', (r) => { if (r.url().startsWith(API_BASE) && !['GET', 'OPTIONS'].includes(r.method()) && /activity_treatments|prescription_treatments|prescriptions\/\d+$/.test(r.url())) writes.push(`${r.method()} ${r.url().slice(API_BASE.length)} ${r.postData() ?? ''}`); });
    try {
      await new SaveRefreshPage(request, page).seedSession();
      await page.goto('/dashboard', { waitUntil: 'commit' });
      await page.getByText('Admin Board').first().waitFor({ timeout: 120_000 });
      await page.goto(`/billing/validate/${vo!.id}`, { waitUntil: 'commit' });
      await page.getByText('Behandlung hinzufügen', { exact: true }).first().waitFor({ timeout: 180_000 });
      await page.getByText('Erneut prüfen', { exact: true }).first().waitFor({ timeout: 120_000 });
      await page.waitForTimeout(6_000);

      const totalShown = async () => (await page.locator('body').innerText()).match(/Gesamt VO Wert:\s*([\d.]+(?:,\d+)?)\s*€/)?.[1];
      const euro = (n: number) => r2(n).toString().replace('.', ',');
      const item = await api.get(`/prescriptions/${vo!.id}`);
      console.log(`  "Gesamt VO Wert" ${await totalShown()} € · API ${r2(item.totalRevenue)}`);
      expect(await totalShown()).toBe(euro(item.totalRevenue));
      const boxes = page.locator('[role="checkbox"]');
      const n = (await boxes.count()) - 1;
      expect(n, 'one tick box per listed session (the counted two), plus the header').toBe(2);

      // AC1: the header tick box selects all; the bar names the count and the action.
      const hdr = boxes.first(); await hdr.scrollIntoViewIfNeeded({ timeout: 10_000 });
      const bb = (await hdr.boundingBox())!; await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
      await expect.poll(() => boxes.evaluateAll((els) => els.map((e) => e.textContent?.codePointAt(0)?.toString(16)))).toEqual(['f0132', 'f0132', 'f0132']);
      await expect(page.getByText(`${n} Behandlungen ausgewählt`, { exact: true })).toBeVisible();
      await expect(page.getByText('Auswahl aufheben', { exact: true })).toBeVisible();

      const pick = async (code: string) => {
        await page.getByText('Heilmittel zur Auswahl hinzufügen', { exact: true }).last().click({ timeout: 15_000 });
        await page.getByText('Nach Code suchen', { exact: true }).last().click({ timeout: 15_000 });
        const box = page.getByPlaceholder('Suchen', { exact: true }).last();
        await box.click({ timeout: 15_000 }); await box.pressSequentially(code, { delay: 80 });
        const opt = page.locator('[role="dialog"]').getByText(code, { exact: true }).first();
        await opt.waitFor({ timeout: 30_000 }); await opt.click({ timeout: 15_000 });
        await page.getByText('Bestätigen', { exact: true }).last().click({ timeout: 15_000 });
      };
      const question = async (start: string) => {
        const q = page.getByText(new RegExp(`^${start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)).last();
        await q.waitFor({ timeout: 60_000 }); return (await q.innerText()).trim();
      };

      // AC4/AC5 fee: HBH-PT is not on the VO → the fee question with the dry run's unit count; "Nein" changes nothing.
      await pick('HBH-PT');
      const feeQ = await question('HBH-PT ist nicht auf dieser VO');
      console.log(`  fee question: "${feeQ}"`);
      expect(feeQ).toBe(`HBH-PT ist nicht auf dieser VO. Zur VO (mit ${item.totalTreatments} Einheiten) und zu den ${n} ausgewählten Behandlungen hinzufügen?`);
      await page.getByText('Nein', { exact: true }).last().click({ timeout: 15_000 });
      await page.waitForTimeout(3_000);
      const sentNo = writes.filter((w) => /activity_treatments\/bulk/.test(w));
      console.log(`  after "Nein": ${JSON.stringify(sentNo)}`);
      expect(sentNo.every((w) => /"dryRun":true/.test(w)), 'only the dry run went out').toBe(true);
      expect(writes.filter((w) => !/"dryRun":true/.test(w))).toEqual([]);

      // AC5 Heilmittel: KMT is not on the VO → the Heilmittel question naming the VO's codes; "Ja" adds to the sessions only.
      const codes = item.treatmentCodes.map((t: any) => t.code).join(', ');
      // the selection survives "Nein"; re-tick if it was cleared
      if (!(await page.getByText(`${n} Behandlungen ausgewählt`, { exact: true }).isVisible())) await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
      await pick('KMT');
      const hmQ = await question('KMT ist nicht auf dieser VO');
      console.log(`  Heilmittel question: "${hmQ}"`);
      expect(hmQ).toBe(`KMT ist nicht auf dieser VO (VO: ${codes}). Nur zu den ${n} ausgewählten Behandlungen hinzufügen? Die VO bleibt unverändert.`);
      await page.getByText('Ja', { exact: true }).last().click({ timeout: 15_000 });
      const toast = page.getByText(/Behandlung(en)? ha(t|ben) KMT erhalten/).last();
      await toast.waitFor({ timeout: 60_000 });
      const toastText = (await toast.innerText()).trim();
      console.log(`  message: "${toastText}"`);
      expect(toastText).toBe(`${n} Behandlungen haben KMT erhalten, 0 wurden übersprungen`);
      const real = writes.filter((w) => /activity_treatments\/bulk/.test(w) && !/"dryRun":true/.test(w));
      expect(real.length, 'one write for the whole selection').toBe(1);
      expect(real[0]).toContain('"addToPrescription":false');

      // The page shows the new total = the API's (#4034), the VO's lines did not change, and the checks are stale (AC7).
      const after = await api.get(`/prescriptions/${vo!.id}`);
      const kmt = await api.get(`/treatments/${TR.KMT}`);
      expect(r2(after.totalRevenue)).toBe(r2(item.totalRevenue + n * Number(kmt.tariffGkv)));
      expect(after.prescribedTreatments.map((l: any) => l.treatment?.code).sort()).toEqual(item.prescribedTreatments.map((l: any) => l.treatment?.code).sort());
      await expect.poll(totalShown, { timeout: 60_000 }).toBe(euro(after.totalRevenue));
      await expect(page.getByText(/^Daten geändert/).first()).toBeVisible({ timeout: 30_000 });
      console.log(`  "Gesamt VO Wert" now ${await totalShown()} € (+${n} × ${kmt.tariffGkv}); "Daten geändert" banner shown`);
    } finally {
      await page.goto('about:blank').catch(() => {});
      await ctx.close();
    }
  });

  test('#4034 AC3 — on screen: 5866-4 marks one 06.07 HBH-PT "Zählt nicht", and the session figures add up to "Gesamt VO Wert"', {
    tag: ['@SuperAdmin', '@RevenueRows4034', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 2000, height: 1300 }, storageState: { cookies: [], origins: [] } });
    const page: Page = await ctx.newPage();
    try {
      await new SaveRefreshPage(request, page).seedSession();
      await page.goto('/dashboard', { waitUntil: 'commit' });
      await page.getByText('Admin Board').first().waitFor({ timeout: 120_000 });
      await page.goto('/billing/validate/29053', { waitUntil: 'commit' });
      await page.getByText('Erneut prüfen', { exact: true }).first().waitFor({ timeout: 180_000 });
      await page.waitForTimeout(6_000);
      const body = await page.locator('body').innerText();
      const start = body.indexOf('Behandlungsverlauf'); const end = body.indexOf('Gesamt VO Wert');
      const umsatz = [...body.slice(start, end).matchAll(/\n([\d.]+(?:,\d+)?) €\n/g)].map((m) => Number(m[1].replace('.', '').replace(',', '.')));
      const total = Number(body.match(/Gesamt VO Wert:\s*([\d.]+(?:,\d+)?)/)![1].replace(',', '.'));
      console.log(`  ${umsatz.length} session figures, sum ${r2(umsatz.reduce((a, b) => a + b, 0))} · "Gesamt VO Wert" ${total}`);
      expect(umsatz.length).toBe(20);
      expect(r2(umsatz.reduce((a, b) => a + b, 0))).toBe(total);
      expect(total).toBe(841.31);
      // Expand each 06.07.2026 session on its own: exactly one shows a "Zählt nicht" row, on its HBH-PT.
      const dates = page.getByText('06.07.2026', { exact: true });
      expect(await dates.count()).toBe(2);
      const rowOf = (i: number) => page.evaluate((y) => [...document.querySelectorAll('div')]
        .filter((e) => e.childElementCount === 0 && (e.textContent ?? '').trim() && Math.abs(e.getBoundingClientRect().y + e.getBoundingClientRect().height / 2 - y) < 12)
        .sort((x, z) => x.getBoundingClientRect().x - z.getBoundingClientRect().x)
        .map((e) => [(e.textContent ?? '').trim(), e.getBoundingClientRect().x + e.getBoundingClientRect().width / 2, e.getBoundingClientRect().y + e.getBoundingClientRect().height / 2] as [string, number, number]), i);
      const toggle = async (i: number) => {
        const d = dates.nth(i); await d.scrollIntoViewIfNeeded({ timeout: 10_000 });
        const bx = (await d.boundingBox())!; const leaves = await rowOf(bx.y + bx.height / 2);
        const chev = leaves.find((l) => l[0] === '\u{F0140}' || l[0] === '\u{F0143}')!;
        await page.mouse.click(chev[1], chev[2]); await page.waitForTimeout(3_000);
        return leaves.map((l) => l[0]).filter((t) => !/^[\u{F0000}-\u{FFFFF}]$/u.test(t));
      };
      const tag = page.getByText('Zählt nicht', { exact: true });
      const seen: { beh: number; tags: number; row: string }[] = [];
      for (let i = 0; i < 2; i++) {
        const leaves = await toggle(i);
        await page.waitForTimeout(2_000);
        const tags = await tag.count();
        const near = tags ? (await tag.first().evaluate((e) => { let p: HTMLElement | null = e as HTMLElement; for (let k = 0; k < 4 && p; k++) p = p.parentElement; return p?.innerText.replace(/\n+/g, ' | ') ?? ''; })) : '';
        seen.push({ beh: Number(leaves[0]), tags, row: near });
        console.log(`  06.07 row "${leaves.join(' · ')}" expanded → "Zählt nicht" ×${tags}${near ? ` in "${near}"` : ''}`);
        await toggle(i); // collapse again
        await expect.poll(() => tag.count(), { timeout: 15_000 }).toBe(0);
      }
      // The engine counts the HBH-PT on the lower-id session (267200, date then id) and marks 267258's.
      // OBSERVATION: the page numbers same-day sessions the other way round — 267258 is "15", 267200 is
      // "16" — so on screen the FIRST 06.07 row reads "Zählt nicht". Totals agree either way.
      expect(seen.map((x) => x.tags).sort(), 'exactly one of the two sessions shows "Zählt nicht"').toEqual([0, 1]);
      const marked = seen.find((x) => x.tags === 1)!;
      expect(marked.row).toMatch(/HBH-PT \| Hausbesuch[^|]*\|[^|]*\|[^|]*\| 13,09 € \| Per-Treatment Fee \| Zählt nicht/);
      expect(marked.row, 'the marked session totals its KG only').toMatch(/Gesamt \|\s+\|\s+\| 29,63 €/);
      console.log(`  marked session is shown as "Beh. #${marked.beh}" (the other as #${seen.find((x) => x.tags === 0)!.beh})`);
    } finally {
      await page.goto('about:blank').catch(() => {});
      await ctx.close();
    }
  });
});
