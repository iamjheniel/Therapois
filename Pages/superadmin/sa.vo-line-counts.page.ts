import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { STAGING_CREDENTIALS } from '../util/api-token';

/**
 * RC 3.16 #4014 (fix `4b66312f0`, "keep each VO line's count to its kind when the count changes") — every
 * Heilmittel line of a VO keeps its own treatment count.
 *
 * The VO form shows the lines as chips with no count, so the evidence is the SAVE REQUEST the form sends
 * (`prescribedTreatments[].numberOfTreatments`). Every save here is answered by `page.route` with an abort
 * in the browser, so it never reaches the server: no VO is created or changed. Lines are mapped from their
 * treatment IRI to code and kind through `/treatments` (the catalogue the rule reads).
 *
 * Shipped rule, ported from the served bundle (`useVoForm.ts`):
 *  - new line (create, or added on edit): `blankoVO || kind ∉ {one_time_fee, passiv}` → the form's count, else 1
 *  - existing line on edit: its STORED count, unless `!blanko && countChanged && kind ∉ {one_time_fee, passiv}`
 *  - the field opens on the first `treatment`-kind line's count (`[0]` only when there is none)
 */
export const API = 'https://api.staging.therapios.de';
const KEEPS = new Set(['one_time_fee', 'passiv']);
export const followsCount = (kind: string | null | undefined) => !KEEPS.has(kind ?? '');

/** The shipped create rule (`buildPayload`). */
export function createCount(kind: string | null | undefined, count: number, blanko: boolean): number {
  return blanko || followsCount(kind) ? count : 1;
}
/** The shipped edit rule for a line already on the VO (`filterNewPrescribedTreatments`). */
export function editCount(kind: string | null | undefined, stored: number, newCount: number, countChanged: boolean, blanko: boolean): number {
  return !blanko && countChanged && followsCount(kind) ? newCount : stored;
}

export type Line = { code: string; kind: string; count: number; isNew: boolean };

export class VoLineCounts {
  private token = '';
  private catalog = new Map<string, { code: string; kind: string }>();
  /** `api` defaults to staging; the production spec passes `https://api.app.therapios.de` (GETs only there). */
  constructor(private request: APIRequestContext, private api: string = API) {}

  private async auth() {
    for (let i = 0; i < 6 && !this.token; i++) {
      const r = await this.request.post(`${this.api}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) this.token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
    }
  }
  async get(path: string): Promise<any> {
    await this.auth();
    for (let i = 0; ; i++) {
      const r = await this.request.get(`${this.api}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  }
  async loadCatalog() {
    if (this.catalog.size) return;
    for (let p = 1; p < 10; p++) {
      const m = (await this.get(`/treatments?itemsPerPage=100&page=${p}`)).member ?? [];
      for (const t of m) this.catalog.set(`/treatments/${t.id}`, { code: t.code, kind: t.kind ?? '' });
      if (m.length < 100) break;
    }
  }
  async vo(n: string) { return (await this.get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0]; }
  /** A VO's stored lines: code → { kind, count }. */
  async stored(n: string): Promise<{ id: number; blanko: boolean; lines: Line[] }> {
    const v = await this.vo(n);
    return {
      id: v.id, blanko: !!v.blankoVO,
      lines: (v.prescribedTreatments ?? []).map((p: any) => ({ code: p.treatment.code, kind: p.treatment.kind ?? '', count: Number(p.numberOfTreatments), isNew: false })),
    };
  }
  /** The save body's lines, by code. */
  linesOf(body: any): Line[] {
    return (body?.prescribedTreatments ?? []).map((p: any) => {
      const t = this.catalog.get(p.treatment) ?? { code: p.treatment, kind: '?' };
      return { code: t.code, kind: t.kind, count: Number(p.numberOfTreatments), isNew: !p.id };
    });
  }
}

export const fmt = (lines: Line[]) => lines.map((l) => `${l.code}${l.isNew ? '(new)' : ''} ${l.count}`).join(', ');
export const byCode = (lines: Line[]) => Object.fromEntries(lines.map((l) => [l.code, l.count]));

// ─────────────────────────────── the form ───────────────────────────────

/** Read-only harness: every mutating API call is aborted in the browser; the save body is captured. */
export class VoFormDriver {
  saves: { method: string; url: string; body: any }[] = [];
  /** Every other non-GET the form sent (answered in the browser too). */
  others: string[] = [];
  /**
   * `api` defaults to staging. `strict` (production) answers EVERY non-GET in the browser, the compute-only
   * POSTs included — only `/auth` and `/token/refresh` go through.
   */
  constructor(private page: Page, private api: string = API, private strict = false) {}

  /**
   * Answers every write with a FAKE 422 in the browser — never a network abort. An aborted save is a
   * network error, which the app RETRIES, and a retry still in flight when the context closes can slip
   * out as the route handlers are torn down: that is how an earlier version of this harness created
   * VOs 9652-5/-6/-7 and added two lines to 115950-1 on 14 Oct (all cleaned up). A 4xx is final — the
   * app shows its error and sends nothing more. The route is on the CONTEXT, so every page and worker
   * of it is covered, and `close()` navigates to about:blank before the context goes.
   */
  async block() {
    await this.page.context().route(`${this.api}/**`, (r) => {
      const q = r.request();
      // Reads that go out as POST and write nothing (#3576 / #3826) are let through — except in `strict` mode.
      // Lists now search through POST `…/search` (patients, doctors, …); refusing them empties every picker.
      const passes = this.strict ? /\/auth$|token\/refresh/ : /\/auth$|token\/refresh|\/search\b|preview-creation|detect-lhb|duplicate-check|insurance-number-check/;
      if (['PATCH', 'POST', 'PUT', 'DELETE'].includes(q.method()) && !passes.test(q.url())) {
        if (!/\/prescriptions(\/\d+)?$/.test(q.url())) this.others.push(`${q.method()} ${new URL(q.url()).pathname}`);
        // Strict mode answers the form's check requests itself, so none reaches the server: an empty result
        // list makes the form decide from the VO's STORED verdicts (re-read by a GET), exactly as when the
        // re-run finds nothing new; `check-creation-validation` would otherwise re-run and store them.
        if (this.strict && /\/(check-creation-validation|preview-creation-validation)$/.test(q.url())) return r.fulfill({ status: 200, contentType: 'application/ld+json', body: JSON.stringify({ results: [], lhbBvbStatus: null }) });
        if (this.strict && /\/detect-lhb-bvb$/.test(q.url())) return r.fulfill({ status: 200, contentType: 'application/ld+json', body: JSON.stringify({ lhbBvbStatus: null }) });
        if (/\/prescriptions(\/\d+)?$/.test(q.url())) { let b: any = q.postData(); try { b = JSON.parse(b ?? ''); } catch { /* raw */ } this.saves.push({ method: q.method(), url: q.url(), body: b }); }
        return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'ConstraintViolationList', 'hydra:description': 'QA: save intercepted in the browser', violations: [{ propertyPath: '', message: 'QA: save intercepted in the browser' }] }) });
      }
      return r.fallback();
    });
  }

  /** Leaves the app before the context is closed, so no request of it can be in flight at teardown. */
  async quiesce() {
    await this.page.goto('about:blank').catch(() => {});
    await this.page.waitForTimeout(1500);
  }

  async openEdit(form: '' | '/v1', id: number) {
    this.saves = [];
    await this.page.goto(`${form}/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
    await this.page.getByText('Zur Korrektur speichern', { exact: true }).first().waitFor({ timeout: 180_000 });
    await this.page.waitForTimeout(6000);
  }

  countInput(form: '' | '/v1') {
    return form ? this.page.locator('input[placeholder="0"]:visible').first() : this.page.getByLabel('Verordnete Behandlungen');
  }
  async countValue(form: '' | '/v1') { return this.countInput(form).inputValue(); }

  async setCount(form: '' | '/v1', n: number) {
    const i = this.countInput(form);
    await i.click({ timeout: 10_000 });
    await i.fill('', { timeout: 10_000 });
    await i.fill(String(n), { timeout: 10_000 });
    await this.page.keyboard.press('Tab');
  }

  async setFreqMax(form: '' | '/v1', n: number) {
    const i = form ? this.page.locator('input[placeholder^="Max"]:visible').first() : this.page.getByLabel('Frequenz Max');
    await i.fill(String(n), { timeout: 15_000 });
    await this.page.keyboard.press('Tab');
  }

  /** Current form: issue date → "Gestern". */
  async dateYesterday() {
    await this.page.locator('[aria-label^="Ausstellungsdatum:"]').first().click({ timeout: 20_000 });
    await this.page.getByText('Gestern', { exact: true }).first().click({ timeout: 20_000 });
  }

  /** Current form: ticks codes in the multi-select Heilmittel picker ("Fertig" closes it). */
  async addCodes(codes: string[]) {
    for (const c of codes) {
      await this.page.getByTestId('vo-field-treatmentCodes').locator('[aria-label]').first().click({ timeout: 20_000 });
      await this.page.waitForTimeout(1200);
      await this.page.locator('input:visible').last().fill(c);
      await this.page.waitForTimeout(3000);
      await this.page.getByText(new RegExp(`^${c.replace(/[-]/g, '\\-')}$`)).last().click({ timeout: 20_000 });
      await this.page.getByText('Fertig', { exact: true }).last().click({ timeout: 10_000 });
      await this.page.waitForTimeout(1200);
    }
  }

  /** "Zur Korrektur speichern" → (predecessor "Ablehnen", date "Bestätigen") → confirm "Speichern"; returns the aborted save body. */
  async saveForFixing(): Promise<any> {
    const p = this.page;
    const dismiss = async () => {
      for (const label of ['Ablehnen', 'Bestätigen']) {
        const b = p.getByText(label, { exact: true });
        if (await b.count() && await b.last().isVisible().catch(() => false)) await b.last().click({ timeout: 5_000 }).catch(() => {});
      }
    };
    // The predecessor card ("Vorgänger-VO erkannt") can arrive seconds after a date change and keeps the
    // save buttons disabled until it is answered — poll until the button is enabled.
    const korr = p.getByText('Zur Korrektur speichern', { exact: true }).last();
    const disabled = () => korr.evaluate((e) => { let n: any = e; while (n && n.tagName !== 'BUTTON' && n.tagName !== 'BODY') n = n.parentElement; return n?.getAttribute?.('aria-disabled') === 'true' || n?.disabled === true; });
    for (let i = 0; i < 30; i++) {
      await dismiss();
      await p.waitForTimeout(1000);
      if (i >= 3 && !(await disabled())) break;
    }
    await korr.click({ timeout: 30_000 });
    for (let i = 0; i < 30 && !this.saves.length; i++) {
      await p.waitForTimeout(1000);
      await dismiss();
      if (await p.getByText('Speichern bestätigen', { exact: true }).count()) await p.getByText('Speichern', { exact: true }).last().click({ timeout: 5_000 }).catch(() => {});
    }
    if (!this.saves.length) await p.screenshot({ path: `/private/tmp/claude-501/-Users-jhenielguardiana-Documents-Therapois/95a5e746-b181-4230-80c5-8c13f16b260f/scratchpad/nosave-${Date.now()}.png`, fullPage: true }).catch(() => {});
    expect(this.saves.length, 'the form sent its save (aborted in the browser)').toBeGreaterThan(0);
    return this.saves[0].body;
  }

  /** Create form (current): patient → "Weiter" → required fields; saves with "Speichern"; returns the aborted POST body. */
  async create(o: { patient: string; patientId: number; therapy: RegExp; icd: [string, RegExp]; group: RegExp; codes: string[]; count?: number; blankoSwitch?: boolean; homeVisit?: boolean; therapist: [string, RegExp]; practice: [string, RegExp]; entity: [string, RegExp] }) {
    const p = this.page;
    this.saves = [];
    await p.goto('/vo-management/add', { waitUntil: 'domcontentloaded' });
    await p.getByTestId('vo-patient-select').click({ timeout: 120_000 });
    await p.locator('input:visible').last().fill(o.patient);
    await p.getByText(new RegExp(`ID:? ?${o.patientId}\\b`)).first().click({ timeout: 60_000 });
    await p.getByTestId('vo-step-continue').click({ timeout: 30_000 });
    await p.getByTestId('vo-field-issueDate').waitFor({ timeout: 60_000 });
    await p.waitForTimeout(4000);
    const pick = async (field: string, search: string | null, option: RegExp) => {
      await p.getByTestId(field).locator('[aria-label]').first().click({ timeout: 20_000 });
      await p.waitForTimeout(1200);
      if (search !== null) { await p.locator('input:visible').last().fill(search); await p.waitForTimeout(3000); }
      await p.getByText(option).last().click({ timeout: 20_000 });
      await p.waitForTimeout(1200);
    };
    await p.getByTestId('vo-field-issueDate').locator('[aria-label], input').first().click({ timeout: 10_000 });
    await p.getByText('Gestern', { exact: true }).first().click({ timeout: 10_000 });
    await pick('vo-field-therapyType', null, o.therapy);
    await pick('vo-field-primaryIcdCode', o.icd[0], o.icd[1]);
    await pick('vo-field-diagnosisGroup', null, o.group);
    // The toggles are `role="switch"` named by their label — a click on the label text does nothing.
    if (o.blankoSwitch) { await p.getByRole('switch', { name: 'Blanko VO' }).click({ timeout: 10_000 }); await p.waitForTimeout(1200); }
    await this.addCodes(o.codes);
    if (o.homeVisit) await p.getByRole('switch', { name: 'Hausbesuch' }).click({ timeout: 10_000 });
    await p.waitForTimeout(1200);
    if (o.count !== undefined) { await p.getByLabel('Verordnete Behandlungen').fill(String(o.count)); }
    await p.getByLabel('Frequenz Max').fill('2');
    await pick('vo-field-primaryTherapist', o.therapist[0], o.therapist[1]);
    await pick('vo-field-practice', o.practice[0], o.practice[1]);
    await pick('vo-field-entity', o.entity[0], o.entity[1]);
    const chips = await p.getByTestId('vo-field-treatmentCodes').innerText();
    const countField = await p.getByTestId('vo-field-prescribedTreatments').innerText();
    // A matching earlier VO raises the "Vorgänger-VO erkannt" card, which disables saving until answered.
    const save = p.getByTestId('vo-save');
    for (let i = 0; i < 20; i++) {
      const abl = p.getByText('Ablehnen', { exact: true });
      if (await abl.count()) await abl.last().click({ timeout: 5_000 }).catch(() => {});
      await p.waitForTimeout(1000);
      if (i >= 2 && (await save.getAttribute('aria-disabled')) !== 'true') break;
    }
    await save.click({ timeout: 15_000 });
    for (let i = 0; i < 30 && !this.saves.length; i++) {
      await p.waitForTimeout(1000);
      const k = p.getByText('Zur Korrektur speichern', { exact: true });
      if (i === 4 && await k.count()) await k.last().click({ timeout: 5_000 }).catch(() => {});
      if (await p.getByText('Speichern bestätigen', { exact: true }).count()) await p.getByText('Speichern', { exact: true }).last().click({ timeout: 5_000 }).catch(() => {});
    }
    expect(this.saves.length, 'the create form sent its POST (aborted in the browser)').toBeGreaterThan(0);
    return { body: this.saves[0].body, chips, countField };
  }
}
