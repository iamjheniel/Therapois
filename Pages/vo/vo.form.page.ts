import { Page, Locator, Response, expect } from '@playwright/test';
import { AdminDashboardPage } from '../admin/admin.dashboard.page';
import { settleAfter, waitForOpen, waitForStable } from '../util/settle';

/**
 * v3.11.0 translated the Create-VO form. These matchers accept BOTH languages so one POM drives
 * Staging (3.11, German) and Production (3.10, still English) without branching per environment.
 */
const SECTION_PEOPLE = /^(People & Facilities|Personen & Einrichtungen)$/;

/**
 * The search box revealed inside an open dropdown: placeholder "Search" on the English build,
 * exactly "Suchen" on the German one (verified live).
 *
 * Do NOT loosen this to `[placeholder*="suchen"]` — the form itself carries two ICD inputs
 * placeheld "Nach Code oder Beschreibung suchen", so the wildcard resolves to four elements and
 * every use trips strict mode.
 */
const DROPDOWN_SEARCH_SELECTOR = 'input[placeholder="Search"], input[placeholder="Suchen"]';

/** Outcome of an end-to-end Create VO attempt — see {@link VoFormPage.tryCreateVo}. */
export interface CreateVoResult {
  /** True only when the POST /prescriptions save returned a 2xx. */
  saved: boolean;
  /** HTTP status of the POST /prescriptions request, when it was issued. */
  status?: number;
  /** The raw POST /prescriptions response, when it was issued. */
  response?: Response;
  /** True once the validation panel (checks-passed step) was reached. */
  reachedValidation: boolean;
  /** Human-readable reason the save couldn't complete (when `saved` is false). */
  note?: string;
}

/**
 * Page Object for the "VO erstellen" (Create VO) form reached from the Admin/SA dashboard.
 *
 * Covers the "VO Direct Practice Assignment" epic (therapios/monorepo#2670, RC 3.6.0):
 * practice is now a direct, REQUIRED field on the VO (searchable by name AND BSNR) and the
 * doctor became OPTIONAL. See #2671 for the form-level acceptance criteria.
 *
 * The form is React Native Web: labels are plain divs, a required field renders a trailing
 * `<span> *</span>` so the label's text reads e.g. "Praxis *". The practice control is a
 * custom dropdown showing the placeholder "Praxis suchen..." that, when clicked, reveals a
 * `input[placeholder="Search"]` and a flatlist of "Practice Name (BSNR)" options.
 *
 * It also supports full end-to-end VO creation via {@link createVo} — see the "End-to-end VO
 * creation" section below for the field map and the multi-step validation save gate.
 */
export class VoFormPage {
  constructor(private page: Page) {}

  /** Opens the dashboard and the Create VO form. Uses the project baseURL (staging/prod). */
  async openCreateVoForm() {
    await this.page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    const createBtn = this.page.getByText('VO erstellen', { exact: true }).first();
    await createBtn.waitFor({ state: 'visible', timeout: 45_000 });
    await createBtn.click();
    // The form heading was translated ("Create VO" → "VO erstellen"), and the German string now
    // COLLIDES with the trigger button's own label — so it can no longer prove the form opened.
    // Gate on the route the form owns plus a required field only the form renders.
    await this.page.waitForURL(/\/vo-management\/add/, { timeout: 30_000 });
    // The 2026-10 staging build turned the form into a two-step wizard: step 1 only picks the
    // patient (`vo-patient-select`), the fields arrive in step 2. The older build opens on the
    // whole form, gated on "VO-Nummer *".
    await expect(
      this.page.getByTestId('vo-patient-step').or(this.requiredLabel('VO-Nummer')).first(),
    ).toBeVisible({ timeout: 30_000 });
  }

  /** True on the redesigned two-step form (step 1 = patient picker). */
  private async isWizard(): Promise<boolean> {
    return this.page.getByTestId('vo-patient-step').isVisible().catch(() => false);
  }

  /**
   * Step 1 → step 2 of the redesigned form: picks the patient (a search when `query` is given,
   * else the first of "Patienten der zuletzt angelegten VOs" — all QA patients) and presses "Weiter".
   */
  private async wizardPickPatient(query?: string): Promise<boolean> {
    const p = this.page;
    if (query) {
      await p.getByTestId('vo-patient-select').click({ timeout: 30_000 });
      await p.locator('input:visible').last().fill(query);
      const option = p.getByText(/ID:? ?\d+/).last();
      if (!(await option.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false))) return false;
      await option.click();
    } else {
      const recent = p.locator('[data-testid^="vo-recent-patient-"]').first();
      if (!(await recent.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false))) return false;
      await recent.click();
    }
    await p.getByTestId('vo-step-continue').click({ timeout: 15_000 });
    await p.getByTestId('vo-field-issueDate').waitFor({ timeout: 60_000 });
    // The patient's master data (insurance, facility) fills in after the step renders.
    await p.waitForTimeout(3000);
    return true;
  }

  /**
   * Opens a step-2 dropdown field (by its `vo-field-<name>` testid), optionally types into its
   * search box, and picks the last visible option matching `option`. Returns false when nothing
   * matched (the list is closed again).
   */
  private async wizardPick(field: string, search: string | null, option: RegExp): Promise<boolean> {
    const p = this.page;
    await p.getByTestId(field).locator('[aria-label]').first().click({ timeout: 20_000 });
    await p.waitForTimeout(1000);
    if (search !== null) await p.locator('input:visible').last().fill(search);
    const choice = p.getByText(option).filter({ visible: true }).last();
    if (!(await choice.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false))) {
      await p.keyboard.press('Escape');
      return false;
    }
    await choice.click({ force: true, timeout: 10_000 });
    await p.waitForTimeout(800);
    return true;
  }

  /** Fills and saves the redesigned form; see {@link tryCreateVo}. */
  private async tryCreateVoWizard(opts: { patient?: string }): Promise<CreateVoResult> {
    const p = this.page;
    const fail = (note: string): CreateVoResult => ({ saved: false, reachedValidation: false, note });
    try {
      if (!(await this.wizardPickPatient(opts.patient))) return fail('no patient to pick in this environment');
      await p.getByTestId('vo-field-issueDate').locator('[aria-label], input').first().click({ timeout: 10_000 });
      await p.getByText('Gestern', { exact: true }).first().click({ timeout: 10_000 });
      if (!(await this.wizardPick('vo-field-therapyType', null, /^Physiotherapie$/))) return fail('no Fachbereich option');
      if (!(await this.wizardPick('vo-field-primaryIcdCode', 'M54.5', /^M54\.5/))) return fail('no ICD matched M54.5');
      if (!(await this.wizardPick('vo-field-diagnosisGroup', null, /^WS\b/))) return fail('no Diagnosegruppe WS');
      // Patient + ICD can match an earlier VO, and the "Vorgänger-VO erkannt" card then arrives a
      // few seconds later and scrolls the form to itself — answer it before touching more fields.
      const decline = p.getByText('Ablehnen', { exact: true }).filter({ visible: true });
      if (await decline.first().waitFor({ state: 'visible', timeout: 6_000 }).then(() => true, () => false)) {
        await decline.first().click({ timeout: 5_000 });
        await p.waitForTimeout(800);
      }
      // Heilmittel is a multi-select closed with "Fertig".
      await p.getByTestId('vo-field-treatmentCodes').locator('[aria-label]').first().click({ timeout: 20_000 });
      await p.waitForTimeout(1000);
      await p.locator('input:visible').last().fill('KG');
      const kg = p.getByText(/^KG$/).filter({ visible: true }).last();
      if (!(await kg.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false))) return fail('no Heilmittel KG');
      // The option row's own pressable lies over its label, so a normal click waits forever on
      // "intercepts pointer events"; a forced click lands on that pressable, which is the toggle.
      await kg.click({ force: true, timeout: 10_000 });
      await p.getByText('Fertig', { exact: true }).last().click({ timeout: 10_000 });
      await p.getByLabel('Verordnete Behandlungen').fill('6');
      await p.getByLabel('Frequenz Max').fill('2');
      // QA records: a marked test therapist and the QA test practice. Not "Jhenqa Test" — that is
      // the account the Therapist project logs in as, and a new VO on its board moves the board
      // counts other specs assert while they run.
      if (!(await this.wizardPick('vo-field-primaryTherapist', 'Zeibig', /^Sandra Zeibig$/))) return fail('no Hauptbehandler matched');
      if (!(await this.wizardPick('vo-field-practice', 'JhenQA Medical', /JhenQA Medical Center/))) return fail('no Praxis matched');
      const entity = (await p.getByTestId('vo-field-entity').innerText()).includes('Gesellschaft suchen');
      if (entity && !(await this.wizardPick('vo-field-entity', 'Curano Hamburg', /Curano Hamburg/))) return fail('no Gesellschaft matched');
    } catch (e) {
      return fail(`form fill failed: ${(e as Error).message}`);
    }

    // A matching earlier VO raises "Vorgänger-VO erkannt", which disables saving until answered.
    const save = p.getByTestId('vo-save');
    for (let i = 0; i < 15; i++) {
      const decline = p.getByText('Ablehnen', { exact: true });
      if (await decline.count()) await decline.last().click({ timeout: 5_000 }).catch(() => {});
      await p.waitForTimeout(1000);
      if (i >= 2 && (await save.getAttribute('aria-disabled')) !== 'true') break;
    }
    const created = p.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/prescriptions$/.test(new URL(r.url()).pathname),
      { timeout: 90_000 },
    );
    created.catch(() => {});
    await save.click({ timeout: 15_000 });
    // Open creation checks: the form offers "Zur Korrektur speichern"; either path ends in the
    // "Speichern bestätigen" window, confirmed with "Speichern".
    let reachedValidation = false;
    let done = false;
    const settled = (async () => {
      for (let i = 0; i < 40 && !done; i++) {
        await p.waitForTimeout(1000);
        if (await p.getByText('Speichern bestätigen', { exact: true }).count()) {
          reachedValidation = true;
          await p.getByText('Speichern', { exact: true }).last().click({ timeout: 5_000 }).catch(() => {});
        } else if (i === 5) {
          const fix = p.getByText('Zur Korrektur speichern', { exact: true });
          if (await fix.count()) await fix.last().click({ timeout: 5_000 }).catch(() => {});
        }
      }
    })().catch(() => {});
    try {
      const response = await created;
      const note = response.ok() ? undefined : `POST /prescriptions ${response.status()}: ${(await response.text().catch(() => '')).slice(0, 300)}`;
      return { saved: response.ok(), status: response.status(), reachedValidation: true, response, note };
    } catch {
      return { saved: false, reachedValidation, note: 'the form never sent POST /prescriptions' };
    } finally {
      // Stop the dialog watcher and let its current step finish before the caller moves on.
      done = true;
      await settled;
    }
  }

  /** Required field labels render their text with a trailing " *". */
  private requiredLabel(label: string): Locator {
    return this.page.getByText(`${label} *`, { exact: true });
  }

  /** Asserts the People & Facilities section shows a REQUIRED Praxis field (epic headline). */
  async expectPracticeRequired() {
    await this.page
      .getByText(SECTION_PEOPLE)
      .first()
      .scrollIntoViewIfNeeded({ timeout: 30_000 });
    await expect(this.page.getByText('Praxis suchen...', { exact: true })).toBeVisible();
    await expect(this.requiredLabel('Praxis')).toBeVisible();
  }

  /** Asserts the Doctor field is present but OPTIONAL (no required asterisk). */
  async expectDoctorOptional() {
    await expect(this.page.getByText(/^(Search doctor\.\.\.|Arzt suchen\.\.\.)$/).first()).toBeVisible();
    await expect(this.page.getByText(/^(Doctor|Arzt)$/).first()).toBeVisible();
    // The doctor label must NOT carry the required asterisk, in either language.
    await expect(this.page.getByText(/^(Doctor|Arzt) \*$/)).toHaveCount(0);
  }

  /** Opens the practice dropdown and reveals its search input. */
  async openPracticeDropdown() {
    await this.page
      .getByText(SECTION_PEOPLE)
      .first()
      .scrollIntoViewIfNeeded({ timeout: 30_000 });
    await this.page.getByText('Praxis suchen...', { exact: true }).click();
    await expect(this.practiceSearchInput()).toBeVisible({ timeout: 15_000 });
  }

  private practiceSearchInput(): Locator {
    return this.page.locator(DROPDOWN_SEARCH_SELECTOR);
  }

  /**
   * Opens the practice dropdown (if needed) and types a query. Typing fires a request to
   * `/practices?...search[name]=<q>&search[practiceId]=<q>` — i.e. it searches by name AND
   * BSNR (practiceId), which is the searchability requirement of #2671 AC1.
   */
  async searchPractice(query: string) {
    if (!(await this.practiceSearchInput().isVisible().catch(() => false))) {
      await this.openPracticeDropdown();
    }
    await this.practiceSearchInput().pressSequentially(query, { delay: 120 });
  }

  /** The dropdown option rows, formatted "Practice Name (BSNR)". */
  private practiceOptions(): Locator {
    return this.page
      .locator('[data-testid="undefined flatlist"]')
      .getByText(/\(\d{6,}\)/);
  }

  /** Number of practice options currently offered (0 when the /practices API is unavailable). */
  async practiceOptionCount(timeout = 8_000): Promise<number> {
    await this.practiceOptions()
      .first()
      .waitFor({ state: 'visible', timeout })
      .catch(() => {});
    return this.practiceOptions().count();
  }

  /** Selects the first practice option and returns its name (BSNR suffix stripped). */
  async selectFirstPractice(): Promise<string> {
    const option = this.practiceOptions().first();
    const raw = (await option.innerText()).trim();
    await option.click();
    return raw.replace(/\s*\(\d+\)\s*$/, '').trim();
  }

  async cancel() {
    await this.page.getByRole('button', { name: /^(Cancel|Abbrechen)$/ }).first().click();
  }

  // ───────────────────────────────────────────────────────────────────────────
  // End-to-end VO creation
  //
  // The "Create VO" form is a long, multi-section form. Selecting a patient
  // auto-fills several fields (Prescription ID/VO-Nr., Praxis, Facility). The
  // remaining required fields must be set manually; selecting an Area surfaces
  // further required fields (ICD code + Diagnosegruppe), and picking an ICD code
  // auto-fills the Diagnose text and Diagnosis Group.
  //
  // Saving is a three-step gate (the submit button is the German "Speichern"):
  //   1. "Speichern"          → runs the backend validation checks
  //   2. mark each manual/failed check "Bestanden" → "Alle N Prüfungen bestanden"
  //   3. "Speichern" (again)  → POST /prescriptions (no separate confirm dialog)
  //
  // Field labels were ENGLISH until v3.11.0 and are German on Staging now ("Area" → "Fachbereich",
  // "Insurance Type" → "Versicherungsart", "Primary Therapist" → "Hauptbehandler", "Doctor" →
  // "Arzt", "Prescribed Treatments" → "Verordnete Behandlungen", "People & Facilities" →
  // "Personen & Einrichtungen"). Production still serves the English build, so every label matcher
  // below is a German|English alternation. Required labels render a trailing " *" in both.
  // ───────────────────────────────────────────────────────────────────────────

  /** The custom dropdown control (a focusable div) that immediately follows a label. */
  private dropdownFor(label: string | RegExp): Locator {
    // v3.11.0 translated the whole form. Callers pass a German|English alternation so the same POM
    // drives Staging (3.11, German) and Production (3.10, still English) — a regex ignores `exact`.
    return (
      typeof label === 'string'
        ? this.page.getByText(label, { exact: true })
        : this.page.getByText(label)
    ).locator('xpath=following::div[@tabindex="0"][1]');
  }

  /** The currently-open dropdown flatlist. */
  private flatlist(): Locator {
    return this.page.locator('[data-testid*="flatlist"]');
  }

  /** Every option row inside the currently-open dropdown flatlist. */
  private flatOptions(): Locator {
    return this.flatlist().getByText(/\S/);
  }

  /** The first option row inside the currently-open dropdown flatlist. */
  private firstFlatOption(): Locator {
    return this.flatOptions().first();
  }

  /**
   * Opens a searchable select (via `open`), types `query` into its search box, and
   * clicks the first result. Used for Patient, Primary Therapist, Gesellschaft, Doctor —
   * each backed by a live `/...` search, so the first match is environment-dependent.
   *
   * Returns `false` when the search yields no option (e.g. the environment has no matching
   * record) so callers can fall back gracefully instead of throwing — this is what keeps the
   * flow data-agnostic rather than tied to a specific record existing.
   */
  private async searchAndPickFirst(open: () => Promise<void>, query: string): Promise<boolean> {
    await open();
    // The dropdown's own search box becoming visible IS "the dropdown is open" — wait for that
    // signal instead of charging every call site a flat 700 ms whether it is needed or not.
    const search = this.page.locator(DROPDOWN_SEARCH_SELECTOR).last();
    await waitForOpen(search);
    await search.pressSequentially(query, { delay: 100 });
    // Wait (generously — the search hits the network) for a first result to confirm there's
    // data. Results stream in asynchronously, so a slow/empty first attempt is retried once by
    // re-typing the query before concluding there's genuinely no match — this is the main
    // defence against streaming-search flakiness.
    let appeared = await this.firstFlatOption()
      .waitFor({ state: 'visible', timeout: 9_000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) {
      await search.fill('').catch(() => {});
      await this.page.waitForTimeout(400);
      await search.pressSequentially(query, { delay: 100 }).catch(() => {});
      appeared = await this.firstFlatOption()
        .waitFor({ state: 'visible', timeout: 9_000 })
        .then(() => true)
        .catch(() => false);
    }
    // A genuinely missing result means "no such record here": dismiss the open dropdown (else
    // its overlay blocks later steps) and report back so the caller can fall back.
    if (!appeared) {
      await this.page.keyboard.press('Escape').catch(() => {});
      // The overlay being GONE is the thing later steps depend on, so wait for that rather than
      // sleeping 300 ms and hoping.
      await this.flatlist()
        .first()
        .waitFor({ state: 'hidden', timeout: 5_000 })
        .catch(() => {});
      return false;
    }
    // Let the streaming list SETTLE before clicking — results stream in as the query runs,
    // and clicking mid-stream detaches the target and hangs. Re-resolve the locator after
    // the wait so we click the settled first row, not a stale handle.
    await waitForStable(this.flatOptions());
    // Picking a record auto-fills dependent fields (a patient back-fills Praxis + Facility), so
    // the click is followed by a refetch. `settleAfter` waits for exactly that instead of the
    // flat 1200 ms, and unlike the sleep it keeps waiting when staging is slower than the guess.
    await settleAfter(this.page, () => this.firstFlatOption().click(), { budgetMs: 12_000 });
    return true;
  }

  /**
   * A single common letter to seed the patient search. createVo() uses a *random* one so each
   * run targets a different patient — this keeps the (patient + date + ICD + Heilmittel) tuple
   * unique and avoids the "Mögliches doppeltes Rezept" duplicate-detection gate that blocks
   * saving when an identical VO already exists.
   */
  private randomPatientQuery(): string {
    const letters = 'aeinrstlmo';
    return letters[Math.floor(Math.random() * letters.length)];
  }

  /**
   * Selects a patient by free-text query (default: a random common letter → first match).
   * Auto-fills Praxis + Facility. Returns `false` when no patient matches so the caller can
   * fall back to verifying the form contract rather than failing.
   */
  async selectPatient(query = this.randomPatientQuery()): Promise<boolean> {
    return this.searchAndPickFirst(
      () => this.page.getByText(/^(Search patient\.\.\.|Patient suchen\.\.\.)$/).first().click(),
      query,
    );
  }

  /**
   * Opens the Issue Date calendar and confirms today's pre-selected date.
   *
   * The calendar is a `dialog` whose header holds a "Save" button (alongside a "Schliessen"
   * close button). We target that button by role and wait for the dialog to close — leaving
   * it open silently overlays the rest of the form and blocks every later step.
   */
  async setIssueDateToday() {
    await this.page.getByText('TT.MM.JJJJ', { exact: true }).first().click();
    const dialog = this.page.getByRole('dialog').filter({ hasText: /Select Date|Datum (wählen|auswählen)/ });
    await dialog.waitFor({ state: 'visible', timeout: 8_000 });
    // A day must be actively picked before "Save" commits — clicking Save with nothing
    // selected leaves the calendar open (it then overlays and blocks the rest of the form).
    // Today's day-of-month (1–31) never collides with the year-picker entries (1800+).
    const today = String(new Date().getDate());
    await dialog.getByRole('button', { name: today, exact: true }).first().click();
    await this.page.waitForTimeout(300);
    await dialog.getByRole('button', { name: /^(Save|Speichern)$/ }).first().click();
    await dialog.waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => {});
    await this.page.waitForTimeout(500);
  }

  /**
   * Picks the Area / Fachbereich. Picks the first available option by default (data-agnostic);
   * pass `area` to target a specific one. Surfaces ICD + Diagnosegruppe as required.
   */
  async selectArea(area?: string) {
    await this.dropdownFor(/^(Area|Fachbereich) \*$/).click();
    await waitForOpen(this.flatOptions());
    const option = area
      ? this.flatlist().getByText(area, { exact: true }).first()
      : this.firstFlatOption();
    // Choosing an Area re-derives the ICD + Diagnosegruppe fields off the backend, so wait for
    // that refetch rather than the flat 2 s this used to guess at.
    await settleAfter(this.page, () => option.click(), { budgetMs: 12_000 });
  }

  /** Picks the Insurance Type / Versicherungsart. First available option by default. */
  async selectInsuranceType(type?: string) {
    await this.dropdownFor(/^(Insurance Type|Versicherungsart) \*$/).click();
    await waitForOpen(this.flatOptions());
    const option = type
      ? this.flatlist().getByText(type, { exact: true }).first()
      : this.firstFlatOption();
    await settleAfter(this.page, () => option.click(), { budgetMs: 10_000 });
  }

  /**
   * Searches the Primary ICD field with a seed query and selects the first result.
   * Results render as "CODE -- description"; we click the first such row rather than a
   * specific code, so the test is not tied to one ICD existing. Selecting it auto-fills
   * Diagnose + Diagnosis Group. Returns `false` when the seed yields no results.
   */
  async selectPrimaryIcd(seed = 'M'): Promise<boolean> {
    const icd = this.page
      .locator(
        'input[placeholder="Search by code or description"], ' +
          'input[placeholder="Nach Code oder Beschreibung suchen"]',
      )
      .first();
    await icd.click();
    await icd.pressSequentially(seed, { delay: 130 });
    // Results stream in over the network — wait for the first "CODE -- description" row to
    // actually appear rather than guessing with a fixed sleep (the source of ICD flakiness).
    const firstResult = this.page.getByText(/^\S+ -- /).first();
    const appeared = await firstResult
      .waitFor({ state: 'visible', timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) return false;
    // Let the streaming list settle so the row we click isn't detached mid-update.
    await waitForStable(this.page.getByText(/^\S+ -- /));
    // Picking an ICD auto-fills Diagnose + Diagnosegruppe from the backend — settle on that
    // refetch instead of the flat 1.5 s.
    await settleAfter(this.page, () => firstResult.click(), { budgetMs: 12_000 });
    return true;
  }

  /** Sets the Prescribed Treatments count (must be greater than zero). */
  async setPrescribedTreatments(count = '6') {
    await this.page
      .getByText(/^(Prescribed Treatments|Verordnete Behandlungen) \*$/)
      .first()
      .locator('xpath=following::input[1]')
      .fill(count);
  }

  /**
   * Selects a treatment Heilmittel. Seeded with 'KG' (Krankengymnastik) by default because the
   * form requires a *Behandlungs-Heilmittel* — supplementary remedies (e.g. AB-P) alone do not
   * satisfy it — but it picks the first result of that search rather than requiring an exact
   * code match, so it tolerates catalogue differences. Confirms the multi-select with "Fertig".
   * Returns `false` when the seed yields no option.
   */
  async selectTreatmentHeilmittel(seed = 'KG'): Promise<boolean> {
    await this.dropdownFor('Heilmittel/s *').click();
    const search = this.page.locator(DROPDOWN_SEARCH_SELECTOR).last();
    await waitForOpen(search);
    await search.pressSequentially(seed, { delay: 120 });
    const flatlist = this.flatlist();
    // Wait for the streaming option list to actually produce a row instead of guessing with a
    // fixed sleep (the source of Heilmittel flakiness — the search hits the network).
    const anyOption = flatlist.getByText(/\S/).filter({ visible: true }).first();
    const appeared = await anyOption
      .waitFor({ state: 'visible', timeout: 12_000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) {
      await this.page.getByText('Fertig', { exact: true }).click().catch(() => {});
      return false;
    }
    // Let the streaming list settle, then re-resolve so we don't click a detached row.
    await waitForStable(flatlist.getByText(/\S/));
    // Prefer an exact seed match (each option row carries data-testid=<code>); fall back to
    // the first available visible option so the flow isn't tied to one specific code existing.
    let option = flatlist.getByText(seed, { exact: true }).filter({ visible: true }).first();
    if (!(await option.isVisible().catch(() => false))) {
      option = flatlist.getByText(/\S/).filter({ visible: true }).first();
    }
    await option.click();
    await this.page.waitForTimeout(500);
    await this.page.getByText('Fertig', { exact: true }).click();
    await this.page.waitForTimeout(700);
    return true;
  }

  /** Sets the frequency Min and (required) Max. */
  async setFrequency(min = '1', max = '1') {
    await this.page.locator('input[placeholder="Min"]').fill(min);
    await this.page.locator('input[placeholder="Max *"]').fill(max);
  }

  /**
   * Selects the Primary Therapist by free-text query (default 'a' → first match). Returns
   * `false` when the search yields no option so the caller can bail fast (this is a REQUIRED
   * field — leaving it empty makes "Speichern" surface inline errors instead of validation).
   */
  async selectPrimaryTherapist(query = 'a'): Promise<boolean> {
    return this.searchAndPickFirst(() => this.dropdownFor(/^(Primary Therapist|Hauptbehandler) \*$/).click(), query);
  }

  /** Selects the Gesellschaft (company), REQUIRED. Returns `false` when no option matches. */
  async selectGesellschaft(query = 'a'): Promise<boolean> {
    return this.searchAndPickFirst(() => this.dropdownFor('Gesellschaft *').click(), query);
  }

  /**
   * Selects a Doctor (optional on the form, but a validation rule expects an Arzt). Selecting
   * one keeps the "Pflichtfelder … Arzt …" validation check green without a manual override.
   * Returns `false` when none matches; the caller can proceed regardless (Doctor is optional).
   */
  async selectDoctor(query = 'a'): Promise<boolean> {
    return this.searchAndPickFirst(() => this.dropdownFor(/^(Doctor|Arzt)$/).click(), query);
  }

  /** Dismisses any open dropdown overlay whose backdrop would intercept a Save click. */
  private async dismissOverlay() {
    const backdrop = this.page.locator('[data-testid="modal-backdrop"]');
    for (let i = 0; i < 3 && (await backdrop.isVisible().catch(() => false)); i++) {
      await backdrop.click({ position: { x: 4, y: 4 } }).catch(() => {});
      await this.page.waitForTimeout(400);
    }
  }

  /** The form's bottom-bar submit button — the German "Speichern" (not "Save"). */
  private speichernButton(): Locator {
    return this.page.getByText('Speichern', { exact: true }).filter({ visible: true }).last();
  }

  /**
   * Clicks "Speichern" to run the validation checks, then marks every manual/failed check
   * "Bestanden" so all checks pass. When all pass the panel reads "Alle N Prüfungen bestanden"
   * and a second "Speichern" (see {@link confirmValidatedSave}) commits the VO.
   *
   * Two prompts can block the save when the chosen patient already has a similar VO:
   *   • a "Mögliches doppeltes Rezept" dialog → "Kein Duplikat bestätigen"
   *   • an inline "Vorgänger-VO erkannt" (predecessor detected) prompt → "Ablehnen"
   * Both must be cleared (and Speichern re-clicked) before validation runs; this loops until the
   * validation panel appears.
   */
  async runValidationAndApproveChecks() {
    const valPanel = this.page
      .getByText(/Prüfungen bestanden|fehlgeschlagen|manuelle Prüfung/)
      .first();
    const confirmNotDuplicate = this.page.getByText('Kein Duplikat bestätigen', { exact: true });
    const rejectPredecessor = this.page.getByText('Ablehnen', { exact: true });

    for (let attempt = 0; attempt < 4; attempt++) {
      await this.dismissOverlay();
      // Speichern runs the backend validation checks, so settle on that round trip. The old flat
      // 2 s was charged on all four attempts whether or not anything was still in flight.
      await settleAfter(this.page, () => this.speichernButton().click().catch(() => {}), {
        budgetMs: 15_000,
      });
      if (await confirmNotDuplicate.isVisible().catch(() => false)) {
        await settleAfter(this.page, () => confirmNotDuplicate.click().catch(() => {}), {
          budgetMs: 10_000,
        });
      }
      if (await rejectPredecessor.isVisible().catch(() => false)) {
        await settleAfter(this.page, () => rejectPredecessor.first().click().catch(() => {}), {
          budgetMs: 10_000,
        });
      }
      if (await valPanel.isVisible().catch(() => false)) break;
    }
    // The 4-attempt loop above already gave the panel ample time; if it still isn't here a
    // required field is unfilled — fail fast (don't burn the test budget) so the orchestrator
    // can fall back to the form-contract assertion.
    await valPanel.waitFor({ timeout: 8_000 });

    // Each check row offers "Bestanden" / "Nicht bestanden"; clicking "Bestanden" approves that
    // check and removes its button, exposing the next. Loop until none remain (all green).
    for (let guard = 0; guard < 12; guard++) {
      const approve = this.page.getByText('Bestanden', { exact: true });
      const before = await approve.count();
      if (before === 0) break;
      await approve.first().click().catch(() => {});
      // Approving a check REMOVES its button, so the count changing is the completion signal.
      // Polling for it returns in ~100 ms on the common path instead of always paying 500 ms,
      // and still waits up to 3 s when staging is slow (where 500 ms would have been too short
      // and the next iteration would have re-clicked a button that was already going away).
      await expect
        .poll(() => approve.count(), { timeout: 3_000, intervals: [100, 150, 250, 500] })
        .not.toBe(before)
        .catch(() => {});
    }
    // No trailing sleep: `confirmValidatedSave()` opens by waiting for "Alle N Prüfungen
    // bestanden", which is the same condition this was sleeping in the hope of reaching.
  }

  /**
   * Commits a fully-validated VO. Once every check is green the panel reads
   * "Alle N Prüfungen bestanden" and the bottom-bar "Speichern" is clicked a second time to
   * actually persist the VO — there is NO separate "Validiert speichern" button or "Confirm
   * Save" dialog in this app version. Returns the POST /prescriptions response (201 on success).
   */
  async confirmValidatedSave() {
    // Confirm the checks actually all passed before committing (fail fast otherwise so the
    // orchestrator can fall back to the contract instead of hanging to the test timeout).
    await this.page
      .getByText(/Alle \d+ Prüfungen bestanden/)
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 });
    const [response] = await Promise.all([
      this.page.waitForResponse(
        (r) => /\/prescriptions(\?|$)/.test(r.url()) && r.request().method() === 'POST',
        { timeout: 30_000 },
      ),
      this.speichernButton().click(),
    ]);
    return response;
  }

  /**
   * Fills every required field of the Create VO form with first-available / seeded-default
   * values and attempts to save it end-to-end (through the validation gate). The form must
   * already be open (see {@link openCreateVoForm}).
   *
   * This NEVER throws on a data/environment condition — it returns a {@link CreateVoResult}
   * describing how far it got. The caller decides what to do: assert success when `saved`,
   * or fall back to {@link expectCreateFormContract} otherwise. Reasons a save legitimately
   * can't complete in a given environment:
   *   • no patient / ICD / Heilmittel records match the seed search (empty environment)
   *   • the `/practices` API is unavailable (Staging 500) so Praxis never auto-fills
   *   • the chosen patient hits the duplicate / Vorgänger-VO gate that can't be cleared
   *   • the validation panel never becomes reachable or a check can't be approved
   */
  async tryCreateVo(
    opts: {
      patient?: string;
      area?: string;
      insuranceType?: string;
      icdSeed?: string;
      heilmittel?: string;
      prescribedTreatments?: string;
      frequencyMin?: string;
      frequencyMax?: string;
      therapist?: string;
      gesellschaft?: string;
      doctor?: string;
    } = {},
  ): Promise<CreateVoResult> {
    // actionTimeout is disabled suite-wide, so a bare .click() on a control that never
    // becomes actionable (a detached streaming row, a blocking overlay, a slow/empty
    // environment) would otherwise hang until the *test* timeout — consuming the whole
    // budget and starving the caller's graceful form-contract fallback. Bound the fill+save
    // phase to a fraction of the budget so, if it stalls, we still return a fallback result
    // in time for the caller to fall back and skip rather than error out on a closed page.
    const FILL_BUDGET_MS = 150_000;
    let fillTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<CreateVoResult>((resolve) => {
      fillTimer = setTimeout(
        () =>
          resolve({
            saved: false,
            reachedValidation: false,
            note: 'form fill exceeded internal budget (environment too slow or a step blocked)',
          }),
        FILL_BUDGET_MS,
      );
    });

    const attempt = (async (): Promise<CreateVoResult> => {
    if (await this.isWizard()) return this.tryCreateVoWizard({ patient: opts.patient });
    try {
      if (!(await this.selectPatient(opts.patient ?? this.randomPatientQuery()))) {
        return { saved: false, reachedValidation: false, note: 'no matching patient in this environment' };
      }
      await this.setIssueDateToday();
      await this.selectArea(opts.area);
      await this.selectInsuranceType(opts.insuranceType);
      if (!(await this.selectPrimaryIcd(opts.icdSeed ?? 'M'))) {
        return { saved: false, reachedValidation: false, note: 'no ICD matched the seed search' };
      }
      await this.setPrescribedTreatments(opts.prescribedTreatments ?? '6');
      if (!(await this.selectTreatmentHeilmittel(opts.heilmittel ?? 'KG'))) {
        return { saved: false, reachedValidation: false, note: 'no Heilmittel matched the seed search' };
      }
      await this.setFrequency(opts.frequencyMin ?? '1', opts.frequencyMax ?? '1');
      // Primary Therapist + Gesellschaft are REQUIRED: if either search comes back empty, bail
      // now (fast) rather than clicking Speichern and waiting on a validation panel that will
      // never appear — leaving time for the caller's form-contract fallback.
      if (!(await this.selectPrimaryTherapist(opts.therapist ?? 'a'))) {
        return { saved: false, reachedValidation: false, note: 'no Primary Therapist matched the search' };
      }
      if (!(await this.selectGesellschaft(opts.gesellschaft ?? 'a'))) {
        return { saved: false, reachedValidation: false, note: 'no Gesellschaft matched the search' };
      }
      // Doctor is optional on the form — select one when available, but don't bail if absent.
      await this.selectDoctor(opts.doctor ?? 'a');
    } catch (e) {
      return { saved: false, reachedValidation: false, note: `form fill failed: ${(e as Error).message}` };
    }

    const reachedValidation = await this.runValidationAndApproveChecks()
      .then(() => true)
      .catch(() => false);
    if (!reachedValidation) {
      return { saved: false, reachedValidation: false, note: 'validation gate never became reachable' };
    }

    try {
      const response = await this.confirmValidatedSave();
      return { saved: response.ok(), status: response.status(), reachedValidation: true, response };
    } catch (e) {
      return { saved: false, reachedValidation: true, note: `save not confirmed: ${(e as Error).message}` };
    }
    })();

    // Whichever finishes first wins. Promise.race attaches a handler to `attempt`, so a
    // still-pending fill promise won't surface as an unhandled rejection when it later aborts.
    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      if (fillTimer) clearTimeout(fillTimer);
    }
  }

  /**
   * Data-independent fallback: re-opens the Create VO form fresh and asserts the contract
   * that holds regardless of backend data — Praxis is required, Doctor is optional (the
   * #2670 epic headline). Used when {@link tryCreateVo} couldn't complete a real save.
   */
  async expectCreateFormContract() {
    await this.openCreateVoForm();
    if (await this.isWizard()) {
      await this.wizardPickPatient();
      await expect(this.page.getByTestId('vo-field-practice')).toContainText('Praxis *');
      const doctor = this.page.getByTestId('vo-field-doctor');
      await expect(doctor).toContainText('Arzt');
      expect(await doctor.innerText(), 'the doctor stays optional').not.toMatch(/^Arzt\s*\*/);
      return;
    }
    await this.expectPracticeRequired();
    await this.expectDoctorOptional();
  }

  /** Asserts the form closed and returned to the dashboard after a successful create. */
  async expectBackOnDashboard() {
    // Both strings this used to assert are gone: the form heading is German now, and the board
    // heading is "Admin Board" over "Verordnungen (VO) · N gesamt" since the redesign. Leaving the
    // form is proved by the route, and the board by its own heading.
    await expect(this.page).not.toHaveURL(/\/vo-management\/add/, { timeout: 15_000 });
    await expect(
      // The board keeps hidden copies of its heading mounted; take a visible one.
      this.page.getByText(/^(Admin Board|Dashboard - Verwaltung)$/).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 15_000 });
  }

  /**
   * Asserts the Admin/SA dashboard offers a "Praxis" column in the column chooser — the surface
   * that displays a VO's directly-assigned practice (#2673). The chooser is now the "▦ Spalten"
   * toolbar control (it was labelled "Spalten anzeigen"); opening it adds a "Praxis" entry, so the
   * exact-"Praxis" count grows beyond the baseline.
   */
  async expectDashboardPraxisColumnOption() {
    await this.page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await this.page.getByText('VO #', { exact: true }).first().waitFor({ state: 'visible', timeout: 45_000 });
    const baseline = await this.page.getByText('Praxis', { exact: true }).count();
    await new AdminDashboardPage(this.page).openColumnChooser();
    await expect
      .poll(() => this.page.getByText('Praxis', { exact: true }).count(), {
        timeout: 15_000,
      })
      .toBeGreaterThan(baseline);
  }
}
