import { test, expect, type Page, type BrowserContext, type APIRequestContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE } from '../../../Pages/util/api-token';
import { BlankoHeilmittelApi, openOptions, codesIn, T } from '../../../Pages/superadmin/sa.blanko-heilmittel.page';

/**
 * RC 3.17 epic #4141 — the documentation form: #4142 (an Ergo Blanko VO offers only its own Blanko
 * Heilmittel), #4146 (a PT Blanko entry gets an optional "Ergänzendes Heilmittel"), #4147 AC2 (no
 * Doppelbehandlung checkbox on a Blanko VO) and #4145's Heilmittel 2 row while its switch is off.
 *
 * Driven on the WEB T Board as Super Admin on therapist Karsten Jahns' board (the ticket's fixtures), plus
 * the "Behandlung hinzufügen" entry on the billing validation page. Every write the page sends is
 * answered in the browser on the CONTEXT (a fake 422 — never an abort, see sa.vo-line-counts.page.ts), so
 * NOTHING is documented. #4142's table rows that no staging VO has are throw-away VOs created through the
 * API for the PM's patient 9597 in `beforeAll` and soft-deleted in `afterAll`.
 *
 * Reading a list: the leaves an open list ADDS to the page are its options (`openOptions`), so the reader
 * does not depend on the picker's markup.
 */
const OWN = {
  '105100-1': ['MFB-BV', 'PFB-BV'], // the ticket's own: PFB-BV, MFB-BV
  '105100-2': ['MFB-BV'],
  '105100-3': ['NOB-BV'],
  '99825-1': ['NOB-BV', 'PFB-BV'], // plus fee and flat lines AB-E-BV, VBP-BV, HBH-E-BV → not offered
} as const;
const NOTE_NO_HEILMITTEL = 'Auf dieser VO ist noch kein Heilmittel eingetragen. Bitte zuerst in der VO ergänzen.';
const SUPPLEMENTARY = ['HL-BV', 'HR-BV', 'KÄL-BV', 'WPN-BV'];
const sorted = (a: readonly string[]) => [...a].sort();

type Harness = { ctx: BrowserContext; page: Page; b: RunningVosBlock; doku: DokuModalPage; bodies: any[]; close: () => Promise<void> };

async function setup(browser: any, api: APIRequestContext, mode: 'refuse' | 'fake-success' = 'refuse'): Promise<Harness> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  await new SaveRefreshPage(api, page).seedSession();
  const bodies: any[] = [];
  await ctx.route(`${API_BASE}/**`, async (r) => {
    const q = r.request();
    if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|check-overlap|\/search/.test(q.url())) return r.fallback();
    if (/activities\/bulk/.test(q.url())) {
      const sent = JSON.parse(q.postData() || '[]'); bodies.push(sent);
      if (mode === 'fake-success') {
        const rows = (Array.isArray(sent) ? sent : []).map((a: any, i: number) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
        return r.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(rows) });
      }
    }
    if (mode === 'fake-success' && /organizer\/bulk/.test(q.url())) return r.fulfill({ status: 200, contentType: 'application/json', body: '{"count":0}' });
    return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ 'hydra:description': 'QA: intercepted', violations: [] }) });
  });
  const b = new RunningVosBlock(page);
  await b.open('Karsten Jahns', 1440, 1000);
  return { ctx, page, b, doku: new DokuModalPage(page), bodies,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

/** Searches the VO, ticks its row and opens "Doku erfassen" (lets Formik settle — #3996). */
async function openDoku(h: Harness, vo: string) {
  await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 3_000 }).catch(() => {});
  await h.b.search(vo);
  const i = (await h.b.rows()).findIndex((r) => r.vo === vo);
  expect(i, `${vo} is on Karsten Jahns' board`).toBeGreaterThanOrEqual(0);
  await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  await h.doku.open();
  await h.doku.noteField().waitFor({ timeout: 20_000 });
  await h.page.waitForTimeout(3000);
}
async function closeDoku(h: Harness) {
  await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
  if (await h.doku.modal().isVisible().catch(() => false)) await h.page.keyboard.press('Escape');
  await h.page.waitForTimeout(800);
  const v = h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true });
  if (await v.count()) await v.click();
  await expect(h.doku.modal()).toBeHidden({ timeout: 10_000 });
}
/** The options the n-th "Heilmittel suchen" trigger of the dialog offers (closed again afterwards). */
async function fieldOptions(h: Harness, n = 0): Promise<string[]> {
  const opts = await openOptions(h.page, () => h.doku.modal().getByText('Heilmittel suchen', { exact: true }).nth(n).click({ timeout: 10_000 }));
  await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
  return codesIn(opts);
}
async function modalText(h: Harness) { return h.doku.modal().innerText(); }

/**
 * "Behandlung hinzufügen" on the billing validation page of one VO. Used for the throw-away VOs: the T Board
 * hides a newer running VO of the same ICD / therapy type / Diagnosegruppe behind the older one (#4009's
 * "waiting follow-up"), and these all share 105100's pair, so the board cannot reach them.
 */
async function addTreatmentDialog(browser: any, request: APIRequestContext, voId: number) {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 2000, height: 1200 } });
  const page = await ctx.newPage();
  await new SaveRefreshPage(request, page).seedSession();
  const writes: string[] = [];
  await ctx.route(`${API_BASE}/**`, (r) => {
    const q = r.request();
    if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|check-overlap|\/search\b|check-billing|check-creation/.test(q.url())) return r.fallback();
    writes.push(`${q.method()} ${q.url()}`);
    return r.fulfill({ status: 422, contentType: 'application/json', body: '{"violations":[]}' });
  });
  await page.goto(`/billing/validate/${voId}`, { waitUntil: 'commit', timeout: 120_000 });
  const add = page.getByText('Behandlung hinzufügen', { exact: true }).first();
  await add.waitFor({ timeout: 180_000 });
  await page.waitForTimeout(2000);
  await add.click();
  const surface = page.getByTestId('modal-surface').last();
  await surface.getByText(/^Heilmittel/).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  return { ctx, page, surface, writes, close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1200); await ctx.close(); } };
}

test.describe('#4142 / #4146 / #4147 — the documentation form on Blanko VOs (web T Board, nothing saved)', () => {
  let api: BlankoHeilmittelApi;
  const made: Record<string, any> = {};

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    const ctx = await playwright.request.newContext();
    api = new BlankoHeilmittelApi(ctx);
    // #4142 AC1 rows no staging VO has (written; soft-deleted in afterAll).
    made.three = await api.createVo('#4142 NOB+PFB+MFB-2-H', [100, 101, 51]);
    made.retired = await api.createVo('#4142 NOB+retired PFB-H', [100, 61]);
    made.nonBlanko = await api.createVo('#4142 NOB+MFB-E', [100, 81]);
    made.none = await api.createVo('#4142 MFB-E+AB-E-BV+HBH-E-BV', [81, 67, 66]);
    console.log(`  throw-away VOs: ${Object.entries(made).map(([k, v]) => `${k}=${v.prescriptionId}`).join(', ')}`);
  });
  test.afterAll(async () => {
    for (const v of Object.values(made)) await api.softDelete(v.id, 'QA #4141 throw-away fixture (#4142 lists)');
  });

  test('#4142 AC1 rows 1-3 — on the T Board an Ergo Blanko VO offers exactly its own Blanko Heilmittel, typing narrows', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const h = await setup(browser, request);
    try {
      for (const [vo, codes] of Object.entries(OWN)) {
        await openDoku(h, vo);
        const got = await fieldOptions(h);
        console.log(`  T Board ${vo}: offers ${got.join(', ')}`);
        expect(sorted(got), `${vo}: the field offers exactly the VO's own Blanko Heilmittel`).toEqual(sorted(codes));
        expect(await modalText(h), `${vo}: one Heilmittel field (no Heilmittel 2 while the switch is off)`).not.toMatch(/Heilmittel 2/);
        await closeDoku(h);
      }
      // Typing narrows the list: 99825-1, "PF".
      await openDoku(h, '99825-1');
      const narrowed = await openOptions(h.page, async () => {
        await h.doku.modal().getByText('Heilmittel suchen', { exact: true }).first().click({ timeout: 10_000 });
        await h.page.getByPlaceholder('Heilmittel suchen', { exact: true }).last().fill('PF');
      });
      expect(codesIn(narrowed), 'typing "PF" narrows to PFB-BV').toEqual(['PFB-BV']);
      await h.page.keyboard.press('Escape');
      await closeDoku(h);
      expect(h.bodies, 'nothing was sent').toEqual([]);
    } finally { await h.close(); }
  });

  test('#4142 AC1 rows 4-7 + AC4 + AC3 — throw-away VOs through "Behandlung hinzufügen" on the billing validation page', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const rows: [any, string[] | null][] = [
      [made.three, ['MFB-2-H-BV', 'NOB-BV', 'PFB-BV']],
      [made.retired, ['NOB-BV']],
      [made.nonBlanko, ['NOB-BV']],
      [made.none, null], // AC4
    ];
    for (const [vo, codes] of rows) {
      const d = await addTreatmentDialog(browser, request, vo.id);
      try {
        const text = await d.surface.innerText();
        if (codes) {
          const got = codesIn(await openOptions(d.page, () => d.surface.getByText('Heilmittel suchen', { exact: true }).first().click({ timeout: 10_000 })));
          console.log(`  ${vo.prescriptionId} (${vo.label}): offers ${got.join(', ')}`);
          expect(sorted(got), `${vo.prescriptionId}: exactly the VO's own Blanko Heilmittel`).toEqual(sorted(codes));
        } else {
          console.log(`  ${vo.prescriptionId} (${vo.label}): note shown = ${text.includes(NOTE_NO_HEILMITTEL)}`);
          expect(text, 'AC4: the note').toContain(NOTE_NO_HEILMITTEL);
          const save = d.surface.getByRole('button', { name: 'Speichern', exact: true });
          await d.surface.locator('textarea').first().fill('QA #4142 AC4').catch(() => {});
          expect(await save.isDisabled().catch(() => true), 'AC4: Speichern stays disabled').toBe(true);
        }
        expect(d.writes, 'nothing was sent').toEqual([]);
      } finally { await d.close(); }
      await new Promise((z) => setTimeout(z, 15_000)); // each context logs in; /auth is 5/min (#3462)
    }
  });

  test('#4142 AC6 — "Zuletzt: … Übernehmen" takes over only a code the list offers (last session carries retired PFB-H-BV)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const h = await setup(browser, request);
    try {
      for (const vo of ['99825-1', '99834-1']) {
        await openDoku(h, vo);
        const before = await modalText(h);
        const hint = before.match(/Zuletzt: [^\n]*/)?.[0] ?? '(no hint)';
        const take = h.doku.modal().getByText('Übernehmen', { exact: true });
        const hasTake = await take.count() > 0 && await take.first().isVisible().catch(() => false);
        if (hasTake) { await take.first().click({ timeout: 10_000 }); await h.page.waitForTimeout(1500); }
        const after = await modalText(h);
        // The field is what follows the hint's "Übernehmen" (the hint line itself still names the code).
        const field = after.slice(after.indexOf('Übernehmen') + 'Übernehmen'.length, after.indexOf('Dauer (Minuten)'));
        console.log(`  ${vo}: hint "${hint}", Übernehmen shown=${hasTake}; Heilmittel field after: ${field.replace(/\n+/g, ' | ')}`);
        expect(field, `${vo}: the retired PFB-H-BV is not put into the field`).not.toMatch(/PFB-H-BV/);
        expect(field, `${vo}: the field stays empty`).toMatch(/Heilmittel suchen/);
        await closeDoku(h);
      }
      expect(h.bodies).toEqual([]);
    } finally { await h.close(); }
  });

  test('#4146 AC1/AC2/AC4 + #4145 — PT Blanko 99827-1: H1 + H2 keep #4033\'s list, a third field "Ergänzendes Heilmittel" offers the four', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const h = await setup(browser, request, 'fake-success');
    try {
      await openDoku(h, '99827-1');
      const text = await modalText(h);
      expect(text).toMatch(/Heilmittel 1 \*/);
      expect(text).toMatch(/Heilmittel 2(?! \*)/);
      expect(text, 'AC1: the new field, after Heilmittel 2').toMatch(/Heilmittel 2[\s\S]*Ergänzendes Heilmittel/);
      expect(text, 'AC1: optional — no required mark').not.toMatch(/Ergänzendes Heilmittel \*/);
      const h1 = await fieldOptions(h, 0); const h2 = await fieldOptions(h, 1); const sup = await fieldOptions(h, 2);
      console.log(`  H1: ${h1.join(', ')}\n  H2: ${h2.join(', ')}\n  Ergänzendes Heilmittel: ${sup.join(', ')}`);
      expect(sorted(sup), 'AC2: exactly the four supplementary codes').toEqual(SUPPLEMENTARY);
      expect(h1, 'AC4: H1 keeps its list, HR-BV included').toContain('HR-BV');
      expect(h2).toEqual(h1);
      expect(h1.filter((c) => /-H-BV$/.test(c)), 'no retired code (#4033)').toEqual([]);
      // Save with H1 = KG-BV and WPN-BV: the body carries supplementaryTreatment (answered in the browser).
      await h.doku.noteField().fill('QA #4146 payload', { timeout: 10_000 });
      await h.doku.modal().getByText('Heilmittel suchen', { exact: true }).nth(0).click();
      await h.page.getByText('KG-BV', { exact: true }).last().click({ timeout: 10_000 });
      await h.page.waitForTimeout(800);
      await h.doku.modal().getByText('Heilmittel suchen', { exact: true }).last().click();
      await h.page.getByText('WPN-BV', { exact: true }).last().click({ timeout: 10_000 });
      await h.page.waitForTimeout(800);
      const outcome = await h.doku.save();
      console.log(`  save outcome ${outcome}; body ${JSON.stringify(h.bodies[0]?.[0] ?? null).slice(0, 300)}`);
      expect(h.bodies.length, 'the save went out (answered in the browser)').toBeGreaterThan(0);
      const entry = h.bodies[0][0];
      expect(entry.treatment).toBe(T(95));
      expect(entry.supplementaryTreatment, 'AC3: the supplementary Heilmittel is sent with the entry').toBe(T(89));
    } finally { await h.close(); }
  });

  test('#4147 AC2 — no Doppelbehandlung checkbox on a Blanko VO even with the switch still on; a non-Blanko VO keeps it', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const h = await setup(browser, request);
    try {
      for (const vo of ['99991-1', '99834-1', '99833-1', '99837-1']) {
        await openDoku(h, vo);
        const text = await modalText(h);
        console.log(`  ${vo} (Blanko, VO switch on): checkbox shown = ${/Doppelbehandlung/.test(text)}`);
        expect(text, `${vo}: no Doppelbehandlung checkbox`).not.toMatch(/Doppelbehandlung/);
        await closeDoku(h);
      }
      await openDoku(h, '99646-1');
      const ctrl = await modalText(h);
      console.log(`  control 99646-1 (non-Blanko, switch on): checkbox shown = ${/Doppelbehandlung/.test(ctrl)}`);
      expect(ctrl, 'control: a non-Blanko VO with the switch keeps the checkbox').toMatch(/Doppelbehandlung/);
      await closeDoku(h);
    } finally { await h.close(); }
  });

  test('#4142 AC3 — "Behandlung hinzufügen" on the billing validation page offers the VO\'s own list (105100-1)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4141', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 2000, height: 1200 } });
    const page = await ctx.newPage();
    await new SaveRefreshPage(request, page).seedSession();
    await ctx.route(`${API_BASE}/**`, (r) => (['GET', 'OPTIONS'].includes(r.request().method()) || /\/auth$|token\/refresh|check-overlap|\/search|check-billing|check-creation/.test(r.request().url())) ? r.fallback() : r.fulfill({ status: 422, contentType: 'application/json', body: '{"violations":[]}' }));
    try {
      const vo = await new BlankoHeilmittelApi(request).vo('105100-1');
      await page.goto(`/billing/validate/${vo.id}`, { waitUntil: 'commit', timeout: 120_000 });
      const add = page.getByText('Behandlung hinzufügen', { exact: true }).first();
      await add.waitFor({ timeout: 180_000 });
      // #4144 AC4 on this screen: "Gesamt VO Wert" equals the API's totalRevenue.
      await expect(page.getByText(/^Gesamt VO Wert:/)).toBeVisible({ timeout: 60_000 });
      const total = (await page.locator('body').innerText()).match(/Gesamt VO Wert:\s*([\d.]+,\d\d)\s*€/)?.[1];
      console.log(`  105100-1: Gesamt VO Wert ${total} € vs API ${vo.totalRevenue}`);
      expect(Number(total?.replace(/\./g, '').replace(',', '.')), '#4144 AC4: Gesamt VO Wert = totalRevenue').toBeCloseTo(vo.totalRevenue, 2);
      await add.click();
      const surface = page.getByTestId('modal-surface').last();
      await surface.getByText('Heilmittel suchen', { exact: true }).first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(2500);
      const opts = codesIn(await openOptions(page, () => surface.getByText('Heilmittel suchen', { exact: true }).first().click()));
      console.log(`  Behandlung hinzufügen on 105100-1 offers ${opts.join(', ')}`);
      expect(sorted(opts)).toEqual(sorted(OWN['105100-1']));
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });
});
