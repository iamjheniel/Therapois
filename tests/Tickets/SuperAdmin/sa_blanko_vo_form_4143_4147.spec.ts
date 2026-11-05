import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { VoFormDriver } from '../../../Pages/superadmin/sa.vo-line-counts.page';
import { BlankoHeilmittelApi, pickerOptions, catalogueKinds } from '../../../Pages/superadmin/sa.blanko-heilmittel.page';

/**
 * RC 3.17 #4143 (PR #4174) — on the VO form an Ergotherapie VO with "Blanko VO" on offers only the
 * individual Blanko Heilmittel of its Diagnosegruppe (SB1 → MFB-BV; PS3/PS4 → NOB-BV, PFB-BV; any other
 * or none → all three); fee and flat lines stay offered. And #4147 AC1 (PR #4176) — no "Doppelbehandlung"
 * switch on a Blanko VO.
 *
 * READ-ONLY: every write is answered in the browser by `VoFormDriver.block()` (a fake 422 on the context,
 * never an abort), so no VO is created or changed — including the edit of 105100-1 whose save body is
 * inspected for AC2. The option lists are classified by catalogue KIND: the rule narrows `treatment`
 * rows only; fees (`one_time_fee`, `per_treatment_fee`, e.g. THA, HBH-E-BV) and `passiv` (AEB, AEB-BV)
 * are untouched.
 *
 * Trap: a new Ergo VO with ICD S72.10 gets Diagnosegruppe "EX" (a Physiotherapie group) by default, which
 * is exactly AC1's "any other group" row. The Diagnosegruppe picker is disabled until an ICD is set.
 */
const ALLOWED: Record<string, string[]> = {
  SB1: ['MFB-BV'], PS3: ['NOB-BV', 'PFB-BV'], PS4: ['NOB-BV', 'PFB-BV'], EN1: ['MFB-BV', 'NOB-BV', 'PFB-BV'], EX: ['MFB-BV', 'NOB-BV', 'PFB-BV'],
};
const sorted = (a: string[]) => [...a].sort();

async function open(browser: any, request: any): Promise<{ ctx: BrowserContext; p: Page; d: VoFormDriver; close: () => Promise<void> }> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1600, height: 1100 } });
  const p = await ctx.newPage();
  await new SaveRefreshPage(request, p).seedSession();
  const d = new VoFormDriver(p); await d.block();
  return { ctx, p, d, close: async () => { await d.quiesce(); await ctx.close(); } };
}
async function switches(p: Page) {
  return p.getByRole('switch').evaluateAll((es) => Object.fromEntries(es.filter((e) => (e as HTMLElement).getClientRects().length).map((e) => [e.getAttribute('aria-label'), e.getAttribute('aria-checked') === 'true'])));
}
async function heilmittelPanel(p: Page) {
  await p.getByTestId('vo-field-treatmentCodes').locator('[aria-label]').first().click({ timeout: 20_000 });
  const opts = await pickerOptions(p);
  await p.getByText('Fertig', { exact: true }).last().click({ timeout: 10_000 });
  await p.waitForTimeout(800);
  return opts;
}
async function heilmittelList(p: Page): Promise<string[]> {
  await p.getByTestId('vo-field-treatmentCodes').locator('[aria-label]').first().click({ timeout: 20_000 });
  const codes = (await pickerOptions(p)).map((o) => o.code);
  await p.getByText('Fertig', { exact: true }).last().click({ timeout: 10_000 });
  await p.waitForTimeout(800);
  return codes;
}
async function setGroup(p: Page, g: string) {
  await p.getByTestId('vo-field-diagnosisGroup').locator('[aria-label]').first().click({ timeout: 20_000 });
  await p.getByText(new RegExp(`^${g} -- `)).last().click({ timeout: 20_000 });
  await p.waitForTimeout(1200);
}

test.describe('#4143 / #4147 AC1 — the VO form on Ergo Blanko VOs (nothing saved)', () => {
  let kinds: Map<string, string>;
  test.beforeAll(async ({ playwright }) => { test.setTimeout(180_000); kinds = await catalogueKinds(new BlankoHeilmittelApi(await playwright.request.newContext())); });
  const treatmentsIn = (codes: string[]) => codes.filter((c) => kinds.get(c) === 'treatment');

  test('#4143 AC1 + #4147 AC1 — new Ergo VO: Blanko on hides Doppelbehandlung, and Heilmittel/s follows the Diagnosegruppe', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const h = await open(browser, request);
    const { p } = h;
    try {
      await p.goto('/vo-management/add', { waitUntil: 'commit', timeout: 120_000 });
      await p.getByTestId('vo-patient-select').click({ timeout: 120_000 });
      await p.locator('input:visible').last().fill('Blanko Zwei');
      for (let i = 0; i < 10 && !(await p.getByText(/ID:? ?105100\b/).first().isVisible().catch(() => false)); i++) {
        const r = p.getByRole('button', { name: 'Erneut versuchen' }); if (await r.isVisible().catch(() => false)) await r.click();
        await p.waitForTimeout(5000);
      }
      await p.getByText(/ID:? ?105100\b/).first().click({ timeout: 60_000 });
      await p.getByTestId('vo-step-continue').click({ timeout: 30_000 });
      await p.getByTestId('vo-field-issueDate').waitFor({ timeout: 60_000 }); await p.waitForTimeout(3000);
      await p.getByTestId('vo-field-therapyType').locator('[aria-label]').first().click(); await p.waitForTimeout(1000);
      await p.getByText(/^Ergotherapie$/).last().click(); await p.waitForTimeout(1500);
      await p.getByTestId('vo-field-primaryIcdCode').locator('[aria-label]').first().click({ timeout: 20_000 }); await p.waitForTimeout(1000);
      await p.locator('input:visible').last().fill('S72.10'); await p.waitForTimeout(3000);
      await p.getByText(/S72\.10/).last().click({ timeout: 20_000 }); await p.waitForTimeout(2000);

      // Blanko off: the switch is there, and the list is the full Ergo list (the control).
      const off = await switches(p);
      expect(off, '#4147 AC1 control: the switch stays for VOs that are not Blanko').toHaveProperty('Doppelbehandlung');
      const full = await heilmittelList(p);
      console.log(`  Blanko off (${full.length}): ${full.join(', ')}`);
      expect(treatmentsIn(full).filter((c) => !/-BV$/.test(c)).length, 'control: without Blanko, non-Blanko Heilmittel are offered').toBeGreaterThan(0);

      // Turn Doppelbehandlung on, then Blanko on → the switch is gone (and saved off — #4147 AC4, API spec).
      await p.getByRole('switch', { name: 'Doppelbehandlung' }).click(); await p.waitForTimeout(800);
      await p.getByRole('switch', { name: 'Blanko VO' }).click(); await p.waitForTimeout(1500);
      const ok = p.getByText(/^(Ja|OK|Bestätigen|Fortfahren)$/).filter({ visible: true }); if (await ok.count()) await ok.last().click();
      const on = await switches(p);
      console.log(`  switches with Blanko on: ${JSON.stringify(on)}`);
      expect(on['Blanko VO']).toBe(true);
      expect(on, '#4147 AC1: no Doppelbehandlung switch on a Blanko VO').not.toHaveProperty('Doppelbehandlung');

      const group = (await p.getByTestId('vo-field-diagnosisGroup').innerText()).match(/\b([A-Z]{2}\d?)\b/)?.[1] ?? '';
      for (const g of [group, 'SB1', 'PS3', 'PS4', 'EN1']) {
        if (g !== group) await setGroup(p, g);
        const list = await heilmittelList(p);
        const t = treatmentsIn(list);
        console.log(`  Diagnosegruppe ${g}: treatment codes ${t.join(', ')} | fees/passiv ${list.filter((c) => kinds.get(c) !== 'treatment').join(', ')}`);
        expect(sorted(t), `#4143 AC1 ${g}: the individual Blanko Heilmittel of the group, nothing else`).toEqual(sorted(ALLOWED[g] ?? ALLOWED.EX));
        expect(list, `${g}: fee and flat lines stay offered`).toEqual(expect.arrayContaining(['AB-E-BV', 'VBP-BV', 'HBH-E-BV', 'AEB-BV']));
        expect(list.filter((c) => /-(2|G)-H-BV$/.test(c) || c === 'MFB-E'), `${g}: no group/two-person/non-Blanko codes`).toEqual([]);
      }
      expect(h.d.saves, 'nothing was saved').toEqual([]);
    } finally { await h.close(); }
  });

  test('#4143 AC2 — existing SB1 VO 105100-1 keeps PFB-BV + MFB-BV through a Diagnosegruppe change and a save (save intercepted)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const api = new BlankoHeilmittelApi(request);
    const vo = await api.vo('105100-1');
    expect(vo.diagnosisGroup?.code ?? vo.diagnosisGroup ?? (await api.voById(vo.id)).diagnosisGroup?.code).toBeTruthy();
    const h = await open(browser, request);
    const { p } = h;
    try {
      await h.d.openEdit('', vo.id);
      const field = async () => (await p.getByTestId('vo-field-treatmentCodes').innerText()).replace(/\s+/g, ' ');
      expect(await field(), 'both chosen Heilmittel are counted').toMatch(/2 ausgewählt/);
      let panel = await heilmittelPanel(p);
      const sb1 = treatmentsIn(panel.map((o) => o.code));
      console.log(`  105100-1 (SB1): field "${await field()}"; offers ${sb1.join(', ')}; ticked ${panel.filter((o) => o.checked).map((o) => o.code).join(', ')}`);
      expect(sb1, 'AC1 SB1: MFB-BV is the only treatment code offered').toEqual(['MFB-BV']);
      expect(panel.filter((o) => o.checked).map((o) => o.code), 'MFB-BV is shown ticked').toContain('MFB-BV');
      await setGroup(p, 'PS4');
      expect(await field(), 'AC2: a Diagnosegruppe change removes nothing').toMatch(/2 ausgewählt/);
      panel = await heilmittelPanel(p);
      console.log(`  after PS4: offers ${treatmentsIn(panel.map((o) => o.code)).join(', ')}; ticked ${panel.filter((o) => o.checked).map((o) => o.code).join(', ')}; field "${await field()}"`);
      expect(sorted(treatmentsIn(panel.map((o) => o.code))), 'AC1 PS4 on the edit form').toEqual(['NOB-BV', 'PFB-BV']);
      const body = await h.d.saveForFixing();
      const sent = (body?.prescribedTreatments ?? []).map((x: any) => x.treatment ?? x);
      console.log(`  save body (intercepted): diagnosisGroup ${JSON.stringify(body?.diagnosisGroup)}; prescribedTreatments ${JSON.stringify(sent)}`);
      // The edit sends the VO's lines unchanged (or omits them): it never drops a chosen Heilmittel.
      if (body?.prescribedTreatments) expect(body.prescribedTreatments.length, 'AC2: both lines are still sent').toBeGreaterThanOrEqual(2);
    } finally { await h.close(); }
    const after = await api.voById(vo.id);
    expect(after.prescribedTreatments.map((x: any) => x.treatment.code).sort(), 'the VO itself is unchanged').toEqual(['MFB-BV', 'PFB-BV']);
  });

  test('#4147 AC1 — edit form: Blanko 99991-1 (switch stored on) shows no Doppelbehandlung switch; non-Blanko 99646-1 does', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(1_500_000);
    // One context per VO: the form does not remount between two edit URLs in one tab (#3535). Each context
    // logs in (POST /auth is throttled at 5/min per user, #3462), so they are paced 25 s apart.
    const fixtures = [['99991-1', 35461, true, true], ['99834-1', 35385, true, true], ['99646-1', 34297, false, true]] as const;
    for (const [n, id, blanko] of fixtures) {
      if (n !== fixtures[0][0]) await new Promise((z) => setTimeout(z, 15_000));
      const h = await open(browser, request);
      try {
        // Not `openEdit`: a VO with missing required fields (99834-1) has no "Zur Korrektur speichern".
        await h.p.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
        await h.p.getByText(`VO bearbeiten [${n}]`, { exact: true }).waitFor({ timeout: 180_000 });
        await h.p.getByRole('switch', { name: 'Blanko VO' }).waitFor({ timeout: 60_000 });
        await h.p.waitForTimeout(4000);
        const sw = await switches(h.p);
        console.log(`  ${n} (stored doubleTreatment on): ${JSON.stringify(sw)}`);
        if (blanko) expect(sw, `${n}: no switch on a Blanko VO`).not.toHaveProperty('Doppelbehandlung');
        else expect(sw['Doppelbehandlung'], `${n}: non-Blanko keeps the switch, on`).toBe(true);
        expect(h.d.saves).toEqual([]);
      } finally { await h.close(); }
    }
  });
});
