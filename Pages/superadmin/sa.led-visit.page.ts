import { expect, type APIRequestContext } from '@playwright/test';
import { STAGING_CREDENTIALS } from '../util/api-token';

/**
 * RC 3.17 epic #4114 "L-ED -- Documented as Its Own Visit, With Same-Day and Double-Billing Checks":
 * #4097 (L-ED visit, PR #4132), #4115 (same-day refusal, PR #4140), #4116 (repeat L-ED within 6 months,
 * PR #4133, check 58), #4117 (third diagnostic unit per calendar year, PR #4135, check 57), #4118 (VO lists
 * L-ED but none documented, PR #4150, check 59).
 *
 * The API shape (measured 2026-10-22):
 *  - An L-ED visit is `POST /activities/bulk` with `visitKind: 'l_ed'` and no Heilmittel; the server
 *    attaches L-ED (+ HB-L when the VO lists it). `activity.visitKind` is `treatment` | `l_ed`.
 *  - `ledVisitAvailable` is served on the ITEM read (`/prescriptions/{id}`), not the collection.
 *  - Refusals: `ACTIVITY_LED_VISIT_UNAVAILABLE` (dialog would not offer it) and
 *    `ACTIVITY_LED_TREATMENT_SAME_DAY` with `message` = `controls.activity.led_same_day_led_visit` |
 *    `…_treatment` and `payload: {date, voNumber}` naming the entry in the way.
 *  - "Heilmittel hinzufügen": `POST /activity_treatments {activity, treatment, prescription, durationOverride}`;
 *    the bulk add `POST /activity_treatments/bulk {prescription, treatment, activities, addToPrescription, dryRun}`
 *    — `dryRun: true` writes nothing and answers `{added, skipped}` exactly as the write would.
 *  - A billing check re-runs on `POST /prescriptions/{id}/check-billing-validation` (what opening the
 *    validation page does) and its verdict is `/prescription_validations?prescription=&validation=`.
 *
 * Fixtures are throw-away speech VOs shaped from the PM's 6430-5 (therapist, doctor, practice, ICD
 * G21.4, Gesellschaft Curano Rhein-Ruhr), on QA patients that hold no speech VO, and are SOFT-DELETED
 * after each test. A deleted VO counts for none of the three warnings, so cleanup also neutralises them.
 */
export const API = 'https://api.staging.therapios.de';
export const TR = { LED: 37, LBD: 27, LE30H: 28, HBL: 12, ABL: 68 } as const;
export const CHECK = { UNITS_PER_YEAR: 57, REPEAT_LED: 58, LED_DOCUMENTED: 59, START_DEADLINE: 11, INTERRUPTION: 26, FREQUENCY: 36 } as const;
export const SEED_VO_ID = 32473; // 6430-5
export const T = (id: number) => `/treatments/${id}`;
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());

export type Vo = { id: number; prescriptionId: string; label: string; [k: string]: any };

export class LedVisitApi {
  private token = '';
  private seed: any = null;
  readonly created: number[] = [];
  constructor(private request: APIRequestContext) {}

  private async auth() {
    for (let i = 0; i < 6 && !this.token; i++) {
      const r = await this.request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) this.token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
    }
    expect(this.token, 'logged in as Super Admin').toBeTruthy();
  }
  async get(path: string): Promise<any> {
    await this.auth();
    for (let i = 0; ; i++) {
      const r = await this.request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, timeout: 180_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 6) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r?.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  }
  async send(method: 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown, contentType = 'application/json') {
    await this.auth();
    for (let i = 0; ; i++) {
      const r = await this.request.fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': contentType, Accept: 'application/ld+json' }, data: data === undefined ? undefined : JSON.stringify(data), timeout: 180_000 }).catch(() => null);
      if (!r && i < 3) { await new Promise((z) => setTimeout(z, 5_000)); continue; }
      const text = await r!.text();
      let body: any = text; try { body = JSON.parse(text); } catch { /* raw */ }
      return { status: r!.status(), body };
    }
  }

  /** A throw-away speech VO. `issued` is an ISO date. Lines default to L-E30H ×10, L-ED, HB-L. */
  async vo(label: string, o: { patient: number; issued: string; ins?: string; icd?: number; entity?: number; doctor?: number; lines?: [number, string][]; status?: string }): Promise<Vo> {
    this.seed ??= await this.get(`/prescriptions/${SEED_VO_ID}`);
    const s = this.seed;
    const lines = o.lines ?? [[TR.LE30H, '10'], [TR.LED, '1'], [TR.HBL, '10']];
    const r = await this.send('POST', '/prescriptions', {
      date: `${o.issued}T00:00:00+00:00`, patient: `/patients/${o.patient}`, therapist: `/users/${idOf(s.therapist)}`,
      practice: `/practices/${idOf(s.practice)}`, doctor: `/doctors/${o.doctor ?? idOf(s.doctor)}`,
      icdCode: `/icd_codes/${o.icd ?? idOf(s.icdCode)}`, diagnosisCode: s.diagnosisCode, diagnosisDescription: s.diagnosisDescription,
      prescribedTreatments: lines.map(([id, n]) => ({ treatment: T(id), numberOfTreatments: n, frequencyPerWeek: '1-2' })),
      insuranceType: o.ins ?? 'public', versichertenstatus: '1000', therapyType: 'speech_therapy', mode: 'individual',
      entity: `/entities/${o.entity ?? idOf(s.entity)}`, treatmentStatus: o.status ?? 'Aktiv', actionRequired: false,
    });
    expect(r.status, `${label}: VO created — ${JSON.stringify(r.body).slice(0, 300)}`).toBe(201);
    this.created.push(r.body.id);
    return { ...r.body, label };
  }
  get therapistIri() { return `/users/${idOf(this.seed.therapist)}`; }

  /** One or more entries in ONE save. `kind: 'visit'` = an L-ED visit; otherwise a L-E30H treatment unless `fields` says. */
  async save(entries: { vo: Vo; date: string; kind?: 'visit' | 'treatment'; fields?: Record<string, unknown> }[]) {
    this.seed ??= await this.get(`/prescriptions/${SEED_VO_ID}`);
    return this.send('POST', '/activities/bulk', entries.map((e) => ({
      prescription: `/prescriptions/${e.vo.id}`, therapist: this.therapistIri, date: `${e.date}T09:00:00+00:00`, treatmentType: 'done', type: 'notes',
      notes: `QA #4114 ${e.kind ?? 'treatment'} ${e.date}`,
      // `treatments` (a list): a VO listing two treatment Heilmittel refuses a bare `treatment` (HEILMITTEL_REQUIRED).
      ...(e.kind === 'visit' ? { visitKind: 'l_ed' } : { treatments: [T(TR.LE30H)], duration: 30 }), ...e.fields,
    })));
  }
  async visit(vo: Vo, date: string, fields: Record<string, unknown> = {}) { return this.save([{ vo, date, kind: 'visit', fields }]); }
  async treatment(vo: Vo, date: string, fields: Record<string, unknown> = {}) { return this.save([{ vo, date, kind: 'treatment', fields }]); }

  async item(id: number) { return this.get(`/prescriptions/${id}`); }
  async sessions(id: number): Promise<any[]> {
    return (await this.get(`/activities?prescription[]=${id}&itemsPerPage=300`)).sort((a: any, b: any) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  }
  static rows(a: any) { return (a.activityTreatments ?? []).map((r: any) => r.treatment.code).sort(); }

  /** Re-runs the billing checks (as opening the validation page does) and returns one check's verdict. */
  async verdict(voId: number, check: number): Promise<{ passed: boolean | null; note: string | null } | null> {
    const r = await this.send('POST', `/prescriptions/${voId}/check-billing-validation`, {});
    expect(r.status, `check-billing-validation ${voId}: ${JSON.stringify(r.body).slice(0, 200)}`).toBeLessThan(300);
    const v = (await this.get(`/prescription_validations?prescription=${voId}&validation=${check}&itemsPerPage=5`))[0];
    return v ? { passed: v.passed ?? null, note: v.autoNote ?? null } : null;
  }

  async cleanup() {
    for (const id of this.created.splice(0)) {
      const r = await this.send('PATCH', `/prescriptions/${id}/delete`, { reason: 'other', note: 'QA #4114 throw-away fixture', parentChoice: 'unchanged' }, 'application/merge-patch+json');
      console.log(`  cleanup: VO ${id} soft-deleted → ${r.status}`);
    }
  }
}

/** ISO date `months` before/after `iso` (same day of month; last day of a shorter month). */
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
