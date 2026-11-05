import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext, type Browser } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * PRODUCTION — RC 3.17 #4116 (repeat L-ED within 6 months, check 58) and #4117 (third diagnostic unit in a
 * calendar year, check 57); staging: sa_led_visit_epic_4114.spec.ts (every AC table row on throw-away VOs).
 *
 * STRICTLY READ-ONLY. Every API call is a GET plus the `/auth` login. The billing validation page is NOT opened:
 * opening it re-runs the checks (`POST …/check-billing-validation`), which writes verdict rows. What a read can show:
 *  - the two checks are registered as the ACs say (amber warning, Plausibilität, GKV + Privat Basis, speech);
 *  - the Validierungskonfiguration screen lists them under their German names (a context that blocks every write);
 *  - both rules re-derived over EVERY L-ED / L-BD row on production, so the VOs that will warn are known;
 *  - ARMED: every stored verdict of checks 57/58 must agree with that re-derivation and carry the note it predicts.
 *    Production held 0 such verdicts on 2026-11-03 (3.17.0 went live 2 Nov 23:40 UTC), so this bites once
 *    the billing team validates a speech VO.
 * NO PATIENT DATA is logged: VO numbers and counts only.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const TR = { LED: 37, LBD: 27 } as const;
const CHECK = { UNITS: 57, REPEAT: 58 } as const;
const SCOPE = ['public', 'privat_basis'];

let rq: APIRequestContext; let tok = '';
async function get(path: string): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 180_000 }).catch(() => null);
    if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
    expect(r!.status(), `GET ${path}`).toBe(200);
    return r!.json();
  }
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x).split('/').pop());
const day = (s: string) => s.slice(0, 10);
const de = (d: string) => d.split('-').reverse().join('.');
/** Delivered = not planned and not refused without the patient's signature. */
const delivered = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true);
const minus6Months = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() - 6); return x.toISOString().slice(0, 10); };

type Unit = { code: 'L-ED' | 'L-BD'; date: string; activity: number; vo: any };
type Model = { vos: Map<number, any>; units: Unit[]; repeat: Map<number, string[]>; third: Map<number, string[]> };
let model: Model;

/** Both rules, ported from the ACs and checked against staging's AC tables (sa_led_visit_epic_4114). */
async function buildModel(): Promise<Model> {
  const rows: any[] = [];
  for (const t of [TR.LED, TR.LBD]) for (let p = 1; ; p++) { const b = await get(`/activity_treatments?treatment=${t}&itemsPerPage=200&page=${p}`); rows.push(...b.member); if (b.member.length < 200) break; }
  const voIds = [...new Set(rows.map((r) => idOf(r.prescription)))];
  const vos = new Map<number, any>(); const acts = new Map<number, any>();
  for (let i = 0; i < voIds.length; i += 40) {
    const ids = voIds.slice(i, i + 40);
    for (const v of (await get(`/prescriptions?${ids.map((x) => `id[]=${x}`).join('&')}&itemsPerPage=40`)).member) vos.set(v.id, v); // deleted VOs are not served
    for (const a of (await get(`/activities?${ids.map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=2000`)).member) acts.set(a.id, a);
  }
  const units: Unit[] = [];
  for (const r of rows) {
    const vo = vos.get(idOf(r.prescription)); const a = acts.get(idOf(r.activity));
    if (!vo || !a || !delivered(a) || vo.therapyType !== 'speech_therapy' || !SCOPE.includes(vo.insuranceType)) continue;
    units.push({ code: r.treatment.code, date: day(a.date), activity: a.id, vo });
  }
  units.sort((x, y) => x.date.localeCompare(y.date) || x.activity - y.activity);
  const pat = (v: any) => idOf(v.patient);

  // #4116: this VO has a delivered L-ED and another (or the same) VO of the patient has one, same ICD code and
  // Gesellschaft, issued on or before this VO and less than 6 months before it.
  const repeat = new Map<number, string[]>();
  const leds = units.filter((u) => u.code === 'L-ED');
  for (const v of new Set(leds.map((u) => u.vo))) {
    const own = leds.filter((u) => u.vo === v);
    const lines: string[] = [];
    for (const o of new Set(leds.map((u) => u.vo))) {
      if (o === v) continue;
      const same = pat(o) === pat(v) && o.icdCode?.code === v.icdCode?.code && o.entity?.id === v.entity?.id;
      const issued = day(o.date); const mine = day(v.date);
      if (same && issued <= mine && issued > minus6Months(mine)) for (const u of leds.filter((x) => x.vo === o)) lines.push(`L-ED bereits auf VO ${o.prescriptionId} am ${de(u.date)}`);
    }
    if (own.length >= 2) lines.push(`L-ED bereits auf VO ${v.prescriptionId} am ${de(own[0].date)}`);
    if (lines.length) repeat.set(v.id, lines);
  }

  // #4117: units per patient and calendar year, all GKV/Privat Basis speech VOs; the VO carrying the 3rd+ warns,
  // its note listing every earlier unit of that year.
  const third = new Map<number, string[]>();
  const groups = new Map<string, Unit[]>();
  for (const u of units) { const k = `${pat(u.vo)}|${u.date.slice(0, 4)}`; groups.set(k, [...(groups.get(k) ?? []), u]); }
  for (const g of groups.values()) g.forEach((u, i) => {
    if (i < 2) return;
    third.set(u.vo.id, g.slice(0, i).map((e) => `Frühere Einheit: ${e.code} am ${de(e.date)} auf VO ${e.vo.prescriptionId}`));
  });
  return { vos, units, repeat, third };
}

test.describe('PRODUCTION #4116 / #4117 L-ED billing warnings (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
    model = await buildModel();
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC4/AC5 — both checks are registered: amber warning, Plausibilität, GKV + Privat Basis only, speech therapy', {
    tag: ['@SuperAdmin', '@LedWarnings4116', '@ReadOnly'],
  }, async () => {
    const v = (await get('/validations?itemsPerPage=200')).member as any[];
    for (const [id, desc] of [[CHECK.REPEAT, 'repeat_l_ed_within_6_months'], [CHECK.UNITS, 'diagnostic_units_per_calendar_year']] as const) {
      const c = v.find((x) => x.description === desc);
      console.log(`  ${desc}: ${JSON.stringify(c && { id: c.id, timing: c.timing, severity: c.severity, category: c.category, scope: c.scope, ins: c.applicableInsuranceTypes, areas: c.applicableTherapyAreas, kinds: c.applicableVoKinds })}`);
      expect(c, desc).toBeTruthy();
      expect(c.id).toBe(id);
      expect(c.timing).toBe('billing');
      expect(c.severity, 'amber, never red').toBe('warning');
      expect(c.category).toBe('plausibility');
      expect([...c.applicableInsuranceTypes].sort()).toEqual([...SCOPE].sort());
      expect(c.applicableTherapyAreas).toEqual(['speech_therapy']);
      expect(c.isAutoCheck).toBe(true);
    }
  });

  test('Validierungskonfiguration lists both checks under their German names (screen, no write)', {
    tag: ['@SuperAdmin', '@LedWarnings4116', '@ReadOnly'],
  }, async ({ browser }) => {
    const ctx = await (browser as Browser).newContext({ viewport: { width: 1600, height: 1000 }, baseURL: 'https://app.therapios.de', storageState: { cookies: [], origins: [] } });
    const blocked: string[] = [];
    await ctx.route(`${API}/**`, async (route) => {
      const r = route.request(); const path = new URL(r.url()).pathname;
      if (r.method() === 'GET' || r.method() === 'OPTIONS' || /\/(auth|token\/refresh)$/.test(path)) return route.continue();
      blocked.push(`${r.method()} ${path}`);
      return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
    });
    try {
      const page = await ctx.newPage();
      const lr = await rq.post(`${API}/auth`, { data: SA });
      await seedRefreshToken(page, (await lr.json()).refresh_token, { once: true });
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
      await page.goto('/validation-config', { waitUntil: 'domcontentloaded' });
      for (const name of ['Wiederholte L-ED innerhalb von 6 Monaten', 'Diagnostik-Einheiten pro Kalenderjahr']) {
        await expect(page.getByText(name).first(), name).toBeAttached({ timeout: 120_000 });
      }
      const text = await page.evaluate(() => document.body.innerText);
      const lines = text.split('\n').filter((l) => /L-ED|Diagnostik/.test(l)).slice(0, 8);
      console.log(`  config lines: ${JSON.stringify(lines)}`);
      expect(blocked, 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('re-derivation over every production L-ED / L-BD: which VOs will warn (#4116 AC1–AC4/AC6, #4117 AC1–AC3/AC5)', {
    tag: ['@SuperAdmin', '@LedWarnings4116', '@ReadOnly'],
  }, async () => {
    const { units, repeat, third, vos } = model;
    const byIns = units.reduce<Record<string, number>>((m, u) => ({ ...m, [`${u.code} ${u.vo.insuranceType}`]: (m[`${u.code} ${u.vo.insuranceType}`] ?? 0) + 1 }), {});
    console.log(`  ${vos.size} VOs carry an L-ED/L-BD row; delivered units on GKV/Privat Basis speech VOs: ${units.length} ${JSON.stringify(byIns)}`);
    console.log(`  #4116 would warn on ${repeat.size} VO(s): ${[...repeat].map(([id, l]) => `${vos.get(id).prescriptionId} [${l.join(' / ')}]`).join('; ') || 'none'}`);
    console.log(`  #4117 would warn on ${third.size} VO(s): ${[...third].map(([id, l]) => `${vos.get(id).prescriptionId} [${l.length} earlier]`).join('; ') || 'none'}`);
    expect(units.length, 'production has delivered L-EDs to reason about').toBeGreaterThan(0);
  });

  test('ARMED — every stored verdict of checks 57 and 58 agrees with the re-derivation, note line for line', {
    tag: ['@SuperAdmin', '@LedWarnings4116', '@ReadOnly'],
  }, async () => {
    // A verdict row does not carry its VO, so it is read per VO (`prescription=` + `validation=`).
    const bad: string[] = []; let seen = 0; const counts: Record<number, number[]> = { 57: [0, 0], 58: [0, 0] };
    const total57 = (await get(`/prescription_validations?validation=${CHECK.UNITS}&itemsPerPage=1`)).totalItems;
    const total58 = (await get(`/prescription_validations?validation=${CHECK.REPEAT}&itemsPerPage=1`)).totalItems;
    if (total57 + total58 > 0) {
      for (const vo of model.vos.values()) {
        for (const [check, expected] of [[CHECK.REPEAT, model.repeat], [CHECK.UNITS, model.third]] as const) {
          const r = (await get(`/prescription_validations?prescription=${vo.id}&validation=${check}&itemsPerPage=5`)).member[0];
          if (!r) continue;
          seen++; counts[check][r.passed === false ? 1 : 0]++;
          const want = expected.get(vo.id); const note = r.autoNote ?? r.note ?? '';
          if ((r.passed === false) !== !!want) bad.push(`check ${check} VO ${vo.prescriptionId}: stored ${r.passed ? 'pass' : 'WARN'}, predicted ${want ? 'WARN' : 'pass'}`);
          else if (want && [...note.split('\n')].sort().join('|') !== [...want].sort().join('|')) bad.push(`check ${check} VO ${vo.prescriptionId}: note "${note}" vs predicted "${want.join(' / ')}"`);
        }
      }
    }
    console.log(`  stored verdicts book-wide: check 57 ${total57}, check 58 ${total58}; on L-ED/L-BD VOs: ${JSON.stringify(counts)} [pass, warn]`);
    if (!seen) test.info().annotations.push({ type: 'armed', description: 'no stored verdict yet — no speech VO billing-validated since 3.17.0 went live' });
    expect(bad, 'stored verdicts match the rules').toEqual([]);
  });
});
