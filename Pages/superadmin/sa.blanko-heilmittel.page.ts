import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { STAGING_CREDENTIALS } from '../util/api-token';

/**
 * RC 3.17 epic #4141 "Blanko VOs -- Heilmittel Choice and Two Heilmittel per Session" and its six
 * sub-tickets (#4142 doc-form list = the VO's own Heilmittel, #4143 VO-form list by Diagnosegruppe,
 * #4144 one documentation unit per Ergo Blanko appointment, #4145 Heilmittel 2 with its own minutes,
 * #4146 PT supplementary Heilmittel, #4147 no Doppelbehandlung on Blanko VOs).
 *
 * API half. Everything is read through the ordinary collections; the one write shape is a throw-away
 * Ergo Blanko VO for the PM's patient 9597 ("Blanko Zwei FT3642T", the patient of 105100-1), given one
 * session per case through `POST /activities/bulk` (the Doku modal's own endpoint) and soft-deleted again
 * (`PATCH /prescriptions/{id}/delete`, restorable for 30 days, #3671).
 *
 * TRAPS (all measured 2026-10-22):
 *  - `/prescriptions?blankoVO=` is SILENTLY IGNORED (returns the whole ergo book), so the Ergo Blanko
 *    population is found through `/activity_treatments?treatment=<id>` per time-based Ergo Blanko code.
 *    `treatment=53` (MFB-H-BV, retired, the largest) answers 504 — its sessions are still read when the
 *    VO carries another code, so the census is a lower bound, not a guess.
 *  - The activity's embedded `treatment` carries no `area`/`bv`; classify rows by catalogue id.
 *  - `/activities/{id}` answers 404 — read a session through `/activities?prescription[]=`.
 *  - Heilmittel 2 is sent as `secondHeilmittel` (IRI) + `secondHeilmittelDuration` (int minutes) beside
 *    `treatment`. The API accepts it whether the switch `ERGO_SECOND_HEILMITTEL_ENABLED` is on or off; the
 *    switch only decides whether VO reads say `ergoSecondHeilmittel: true`, which is what makes the form
 *    show the row. On staging it is OFF on 2026-10-22, so the form shows no Heilmittel 2 yet.
 */
export const API = 'https://api.staging.therapios.de';

/** Time-based Ergo Blanko catalogue rows (kind `treatment`, area ERGO, bv) — #4144's "rows that have minutes". */
export const ERGO_TIME = new Map<number, string>([
  [99, 'MFB-BV'], [100, 'NOB-BV'], [101, 'PFB-BV'],
  [51, 'MFB-2-H-BV'], [52, 'MFB-G-H-BV'], [56, 'NOB-2-H-BV'], [57, 'NOB-G-H-BV'], [59, 'PFB-2-H-BV'], [60, 'PFB-G-H-BV'],
  [53, 'MFB-H-BV'], [58, 'NOB-H-BV'], [61, 'PFB-H-BV'], // retired (#4033)
]);
export const T = (id: number) => `/treatments/${id}`;
export const SEED_VO = '105100-1'; // the PM's Ergo Blanko VO; its patient, therapist, practice, doctor, ICD and entity are reused

export type Row = { id: number; code: string; tid: number; override: number | null; tariff: number; calc: number; quantity: number };
export type Session = { id: number; duration: number | null; calcMinutes: number | null; notes: string; rows: Row[]; all: any };

const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());

/**
 * #4144 + #4145's rule, ported. Per session: the time rows (lowest id first — "Heilmittel 1" is the first
 * time row saved), each counting its own minutes or the session's Dauer; total = their sum. A row bills
 * `minutes / 15` units (a row with 0 minutes bills 1, unchanged); the FIRST time row adds the one
 * documentation unit when total ≥ 30. Price = units × resolved tariff × quantity.
 * Calculated minutes: the sum when the session has more than one time row, else the Dauer.
 */
export function expectedRows(s: { duration: number | null; rows: Row[] }) {
  const time = s.rows.filter((r) => ERGO_TIME.has(r.tid)).sort((a, b) => a.id - b.id);
  const eff = (r: Row) => r.override ?? s.duration ?? 0;
  const total = time.reduce((n, r) => n + eff(r), 0);
  return {
    total,
    rows: time.map((r, i) => {
      const units = (eff(r) > 0 ? eff(r) / 15 : 1) + (i === 0 && total >= 30 ? 1 : 0);
      return { id: r.id, code: r.code, units, amount: +(units * r.tariff * r.quantity).toFixed(2) };
    }),
  };
}

/**
 * #4145 AC6's minutes, as the API serves `calculatedTreatmentDuration` — fitted to all 16,570 Ergo Blanko
 * sessions on staging (2026-10-22, 0 mismatches). More than one time row: the sum of each row's own
 * minutes, else the Dauer (else the catalogue's 15). One row: the Dauer, else its own minutes, else 15.
 * Pre-existing modifiers: refused without signature → 0; a legacy V1 Doppelbehandlung tick → doubled.
 */
export function expectedMinutes(s: { duration: number | null; rows: Row[]; all: any }, voDoubleV2 = false): number {
  const time = s.rows.filter((r) => ERGO_TIME.has(r.tid));
  const d = s.duration && s.duration > 0 ? s.duration : null;
  let m = time.length > 1 ? time.reduce((n, r) => n + (r.override ?? d ?? 15), 0) : (d ?? time[0]?.override ?? 15);
  if (s.all?.rejectedTreatment && !s.all?.rejectedTreatmentWithSignature) m = 0;
  else if (s.all?.doubleTreatment === true && !voDoubleV2) m *= 2;
  return m;
}

export class BlankoHeilmittelApi {
  private token = '';
  constructor(private request: APIRequestContext) {}

  private async auth() {
    for (let i = 0; i < 6 && !this.token; i++) {
      const r = await this.request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) this.token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
    }
    expect(this.token, 'logged in as Super Admin').toBeTruthy();
  }

  /** GET (JSON, bare arrays for collections), retrying a 5xx or a transport error. */
  async get(path: string, accept = 'application/json'): Promise<any> {
    await this.auth();
    for (let i = 0; ; i++) {
      const r = await this.request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: accept }, timeout: 180_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 6) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r?.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  }
  /** GET that tolerates a 5xx (returns null) — for the census, where one code's read can time out. */
  async tryGet(path: string): Promise<any | null> {
    await this.auth();
    for (let i = 0; i < 3; i++) {
      const r = await this.request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' }, timeout: 180_000 }).catch(() => null);
      if (r?.ok()) return r.json();
      await new Promise((z) => setTimeout(z, 5_000));
    }
    return null;
  }
  async send(method: 'post' | 'patch', path: string, data: unknown, contentType = 'application/json') {
    await this.auth();
    const r = await this.request.fetch(`${API}${path}`, { method: method.toUpperCase(), headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': contentType, Accept: 'application/ld+json' }, data: JSON.stringify(data), timeout: 180_000 });
    const text = await r.text();
    let body: any = text; try { body = JSON.parse(text); } catch { /* raw */ }
    return { status: r.status(), body };
  }

  async vo(n: string): Promise<any> {
    const v = (await this.get(`/prescriptions?prescriptionId[]=${encodeURIComponent(n)}&itemsPerPage=5`)).find((x: any) => x.prescriptionId === n);
    expect(v, `VO ${n} exists`).toBeTruthy();
    return v;
  }
  async voById(id: number): Promise<any> { return this.get(`/prescriptions/${id}`); }

  static session(a: any): Session {
    return {
      id: a.id, duration: a.duration ?? null, calcMinutes: a.calculatedTreatmentDuration ?? null, notes: a.notes ?? '', all: a,
      rows: (a.activityTreatments ?? []).map((r: any) => ({
        id: r.id, code: r.treatment?.code, tid: idOf(r.treatment), override: r.durationOverride ?? null,
        tariff: Number(r.resolvedTariff ?? 0), calc: Number(r.calculatedTariff ?? 0), quantity: Number(r.quantity ?? 1),
      })).sort((x: Row, y: Row) => x.id - y.id),
    };
  }
  async sessions(voIds: number[]): Promise<Session[]> {
    const out: Session[] = [];
    for (let i = 0; i < voIds.length; i += 25) {
      const q = voIds.slice(i, i + 25).map((x) => `prescription[]=${x}`).join('&');
      out.push(...(await this.get(`/activities?${q}&itemsPerPage=2000`)).map(BlankoHeilmittelApi.session));
    }
    return out;
  }

  /**
   * Every Ergo Blanko VO that holds a time-based Ergo Blanko row, with all its sessions. Read-only.
   * Returns the VOs by id and the sessions; the codes whose list could not be read are reported.
   */
  async ergoBlankoCensus(): Promise<{ vos: Map<number, any>; sessions: (Session & { vo: any })[]; unread: string[] }> {
    const ids = new Set<number>(); const unread: string[] = [];
    for (const [tid, code] of ERGO_TIME) {
      for (let p = 1; ; p++) {
        const page = await this.tryGet(`/activity_treatments?treatment=${tid}&itemsPerPage=500&page=${p}`);
        if (!page) { unread.push(code); break; }
        for (const r of page) ids.add(idOf(r.prescription));
        if (page.length < 500) break;
      }
    }
    const vos = new Map<number, any>();
    const list = [...ids];
    const B = 10;
    for (let i = 0; i < list.length; i += B) {
      for (const v of await this.get(`/prescriptions?${list.slice(i, i + B).map((x) => `id[]=${x}`).join('&')}&itemsPerPage=50`)) vos.set(v.id, v);
    }
    const sessions: (Session & { vo: any })[] = [];
    for (let i = 0; i < list.length; i += B) {
      const q = list.slice(i, i + B).map((x) => `prescription[]=${x}`).join('&');
      for (const a of await this.get(`/activities?${q}&itemsPerPage=3000`)) sessions.push({ ...BlankoHeilmittelApi.session(a), vo: vos.get(idOf(a.prescription)) });
    }
    return { vos, sessions, unread };
  }

  // ───────────────────────────── throw-away fixtures ─────────────────────────────

  /** A new Ergo (or PT) Blanko VO shaped from the seed VO. `extra` overrides any field. */
  async createVo(label: string, treatmentIds: number[], extra: Record<string, unknown> = {}): Promise<any> {
    const seed = await this.voById((await this.vo(SEED_VO)).id);
    const day = (d: number) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
    const r = await this.send('post', '/prescriptions', {
      date: `${day(-20)}T00:00:00+00:00`, patient: `/patients/${idOf(seed.patient)}`, therapist: `/users/${idOf(seed.therapist)}`,
      practice: `/practices/${idOf(seed.practice)}`, doctor: seed.doctor ? `/doctors/${idOf(seed.doctor)}` : undefined,
      icdCode: seed.icdCode ? `/icd_codes/${idOf(seed.icdCode)}` : undefined, diagnosisCode: seed.diagnosisCode, diagnosisDescription: seed.diagnosisDescription,
      prescribedTreatments: treatmentIds.map((t) => ({ treatment: T(t), numberOfTreatments: '0', frequencyPerWeek: '1-2' })),
      insuranceType: 'public', versichertenstatus: '1000', therapyType: 'ergotherapy', mode: 'individual', blankoVO: true,
      entity: `/entities/${idOf(seed.entity)}`, elderlyCareHome: seed.elderlyCareHome ? `/elderly_care_homes/${idOf(seed.elderlyCareHome)}` : undefined,
      treatmentStatus: 'Aktiv', actionRequired: false, ...extra,
    });
    expect(r.status, `${label}: VO created — ${JSON.stringify(r.body).slice(0, 300)}`).toBe(201);
    return { ...r.body, label, therapistIri: `/users/${idOf(seed.therapist)}` };
  }

  /** One session through the Doku modal's endpoint. Returns the status and the body. */
  async document(vo: any, daysAgo: number, fields: Record<string, unknown>, label: string) {
    const date = new Date(Date.now() - daysAgo * 864e5).toISOString().slice(0, 10) + 'T09:00:00+00:00';
    return this.send('post', '/activities/bulk', [{ prescription: `/prescriptions/${vo.id}`, therapist: vo.therapistIri, date, treatmentType: 'done', type: 'notes', notes: `QA #4141 ${label}`, ...fields }]);
  }

  /** Soft delete (#3671): restorable for 30 days, and it frees nothing a later run needs. */
  async softDelete(id: number, note: string) {
    const r = await this.send('patch', `/prescriptions/${id}/delete`, { reason: 'other', note, parentChoice: 'unchanged' }, 'application/merge-patch+json');
    console.log(`  cleanup: VO ${id} soft-deleted → ${r.status}`);
    return r.status;
  }
}

// ─────────────────────────────── the screens ───────────────────────────────

/** The leaves an open option list adds to the page: what the list offers, in screen order. */
export async function openOptions(page: Page, open: () => Promise<void>): Promise<string[]> {
  const snap = () => page.evaluate(() => [...document.querySelectorAll('body *')]
    .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim())
    .map((e) => { const r = e.getBoundingClientRect(); return `${Math.round(r.x)}|${Math.round(r.y)}|${(e.textContent || '').trim()}`; }));
  const before = new Set(await snap());
  await open();
  let last = ''; let added: string[] = [];
  await expect.poll(async () => {
    added = (await snap()).filter((l) => !before.has(l));
    const k = added.join('\n'); const stable = k === last && added.length > 0; last = k; return stable;
  }, { timeout: 20_000, intervals: [700] }).toBe(true);
  return added.map((l) => l.split('|')).sort((a, b) => +a[1] - +b[1]).map((l) => l[2]);
}

/** Catalogue codes (Blanko and non-Blanko) out of a list of leaves. */
export const codesIn = (leaves: string[]) => leaves.filter((l) => /^[A-ZÄÖÜ][A-ZÄÖÜ0-9]*(-[A-ZÄÖÜ0-9]+)*$/.test(l) && l.length <= 14 && /[-]|^[A-Z]{2,}$/.test(l));

/**
 * The VO form's open "Heilmittel/s" panel: a `[role=dialog]` holding a "Fertig" button and one
 * `[role=checkbox]` per option (scrolled ones included). Returns every option with whether it is ticked.
 * The field itself paints "N ausgewählt", not the codes, so the chosen ones are read here.
 */
export async function pickerOptions(page: Page): Promise<{ code: string; checked: boolean }[]> {
  let last = ''; let out: { code: string; checked: boolean }[] = [];
  await expect.poll(async () => {
    out = await page.evaluate(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((d) => (d as HTMLElement).getClientRects().length
        && [...d.querySelectorAll('*')].some((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Fertig'));
      const d = dialogs[dialogs.length - 1];
      if (!d) return [];
      return [...d.querySelectorAll('[role="checkbox"]')].map((c) => ({
        code: (c.textContent || '').replace(/[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}]/gu, '').trim(),
        checked: c.getAttribute('aria-checked') === 'true',
      })).filter((o) => o.code);
    });
    const k = JSON.stringify(out); const ok = k === last && out.length > 0; last = k; return ok;
  }, { timeout: 30_000, intervals: [800] }).toBe(true);
  return out;
}

/** code → kind, from the catalogue. */
export async function catalogueKinds(api: BlankoHeilmittelApi): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (let p = 1; p < 10; p++) {
    const page = await api.get(`/treatments?itemsPerPage=100&page=${p}`);
    for (const t of page) m.set(t.code, t.kind ?? '');
    if (page.length < 100) break;
  }
  return m;
}
