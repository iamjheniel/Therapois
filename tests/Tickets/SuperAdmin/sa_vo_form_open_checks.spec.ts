import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';

/**
 * RC 3.16 #3957 (commit `b306ec94be1` on `release/3.16.0`, "Ref #3957") — the VO form explains a blocked
 * Save while creation checks are open, keeps checks passed by hand passed when the checks re-run, the scan
 * banner counts right, and the patient form only shows the Anrede error once it applies.
 *
 * Fixtures are the ticket's own: VO 99961-1 (creation "Zur Korrektur", 8 of 15 checks passed) and
 * 99963-1. What this file WRITES, all on those fixtures: AC3 marks one open check "Bestanden" through
 * the panel (exactly the ticket's QA step) and AC4 presses "Zur Korrektur speichern" on 99961-1, which
 * is already "Zur Korrektur". The patient forms are never saved: any `POST /patients` is aborted in the
 * browser.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const SCAN_WITH_INSURER = 14180; // pending-review scan whose extraction found an insurer (DKV)

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' };
  const get = async (path: string): Promise<any> => {
    const r = await request.get(`${API}${path}`, { headers: H, timeout: 120_000 });
    expect(r.status(), `GET ${path}`).toBe(200);
    return r.json();
  };
  const vo = async (n: string) => (await get(`/prescriptions?itemsPerPage=1&prescriptionId[]=${n}`)).member[0];
  return { get, vo };
}

/** Records the API writes a page sends (method + path + status). */
function writes(page: Page) {
  const out: string[] = [];
  page.on('response', (r) => {
    const q = r.request();
    if (q.url().startsWith(API) && q.method() !== 'GET' && !q.url().endsWith('/token/refresh')) out.push(`${q.method()} ${new URL(q.url()).pathname} ${r.status()}`);
  });
  return out;
}
const bodyText = (page: Page) => page.evaluate(() => document.body.innerText);
/**
 * Every rendered text leaf's own textContent, one per line: `innerText` drops the "1" that follows the
 * footer's "!" icon, and the footer is `position: fixed`, so an `offsetParent` filter would skip it.
 */
const leafText = (page: Page) => page.evaluate(() => [...document.querySelectorAll('#root *')]
  .filter((e) => e.childElementCount === 0 && e.getClientRects().length > 0).map((e) => (e.textContent || '').trim()).filter(Boolean).join('\n'));
/** Footer numbers: "Prüfung: P von T bestanden" and "N Prüfung(en) offen - …". */
async function footer(page: Page) {
  const t = await leafText(page);
  const pt = t.match(/Prüfung:\s+(\d+)\s+von\s+(\d+)\s+bestanden/);
  const open = t.match(/(\d+)\s+Prüfung(?:en)?\s+offen\s+-\s+speichern\s+mit\s+.Zur Korrektur speichern./) // spaces may be non-breaking;
  return { passed: pt ? +pt[1] : null, total: pt ? +pt[2] : null, open: open ? +open[1] : null, ready: /Bereit zum Speichern/.test(t), line: open?.[0] ?? null };
}
async function openEdit(page: Page, id: number, v1 = false) {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`/${v1 ? 'v1/' : ''}vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 120_000 });
  // The count paints before the status line; wait for the status line itself (open count or "ready").
  if (!v1) await expect.poll(async () => { const f = await footer(page); return f.total !== null && (f.open !== null || f.ready); }, { timeout: 90_000, message: 'the checks and the footer status loaded' }).toBe(true);
  else await page.waitForTimeout(10_000);
}

test.describe('#3957 — VO form: open checks explained, manual passes kept; scan banner; Anrede error timing', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 — with checks open the footer says how many and points to "Zur Korrektur speichern" (open = total − passed, manual review included)', {
    tag: ['@SuperAdmin', '@VoFormOpenChecks', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    for (const n of ['99961-1', '7121-6']) {
      const vo = await a.vo(n);
      await openEdit(page, vo.id);
      const f = await footer(page);
      console.log(`  ${n}: "Prüfung: ${f.passed} von ${f.total} bestanden" · "${f.line}" · "Bereit zum Speichern" shown: ${f.ready}`);
      expect(f.open, `${n}: open = total − passed`).toBe(f.total! - f.passed!);
      expect(f.ready, `${n}: no "Bereit zum Speichern" while checks are open`).toBe(false);
    }
    // Control: a VO whose checks all pass keeps "Bereit zum Speichern".
    const ok = await a.vo('7121-3');
    await openEdit(page, ok.id);
    const f = await footer(page);
    console.log(`  control 7121-3: ${f.passed} von ${f.total}, open line ${JSON.stringify(f.line)}, "Bereit zum Speichern" ${f.ready}`);
    expect(f.ready).toBe(true);
  });

  test('AC2/AC4 — current form: "Speichern" with checks open says why and saves nothing (twice); the v1 form is never silent either', {
    tag: ['@SuperAdmin', '@VoFormOpenChecks', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(400_000);
    const a = await api(request);
    const vo = await a.vo('99961-1');
    const w = writes(page);
    await openEdit(page, vo.id);
    const f = await footer(page);
    const save = page.getByTestId('vo-save');
    const msg = `Speichern nicht möglich, solange ${f.open} Prüfung${f.open === 1 ? ' offen ist' : 'en offen sind'}. Nutzen Sie „Zur Korrektur speichern“.`;
    for (const click of [1, 2]) {
      const mark = w.length;
      await save.click({ timeout: 15_000 });
      await expect(page.getByText(msg).first(), `click ${click}: the message`).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(3_000);
      const sent = w.slice(mark);
      console.log(`  click ${click} on Speichern: "${msg}" shown; writes ${JSON.stringify(sent)}`);
      expect(sent.filter((x) => /^(PATCH|PUT) \/prescriptions\/\d+ /.test(x)), `click ${click}: AC4 — nothing saved`).toEqual([]);
      await page.waitForTimeout(4_000);
    }
    expect((await a.vo('99961-1')).updatedAt, 'the VO was not saved').toBe(vo.updatedAt);

    // The v1 form: no footer, so the button must explain itself or the click must.
    const v1w = writes(page);
    await openEdit(page, vo.id, true);
    const v1save = page.getByText('Speichern', { exact: true }).last();
    const disabled = await v1save.evaluate((el) => !!el.closest('[aria-disabled="true"]'));
    if (!disabled) await v1save.click({ timeout: 15_000 });
    await page.waitForTimeout(5_000);
    const t = await bodyText(page);
    const v1msg = t.match(/Speichern nicht möglich[^\n]*/)?.[0] ?? null;
    console.log(`  v1 form: Speichern disabled ${disabled}; message ${JSON.stringify(v1msg)}; writes ${JSON.stringify(v1w)}`);
    expect(disabled || v1msg !== null, 'AC2 (v1): disabled with a reason, or a message').toBe(true);
    expect(v1w.filter((x) => /^(PATCH|PUT) \/prescriptions\/\d+ /.test(x)), 'AC4 (v1): nothing saved').toEqual([]);
  });

  test('AC3 — a check passed by hand stays passed when "Speichern" re-runs the checks', {
    tag: ['@SuperAdmin', '@VoFormOpenChecks', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(400_000);
    const a = await api(request);
    const vo = await a.vo('99963-1');
    const w = writes(page);
    await openEdit(page, vo.id);
    const before = await footer(page);
    test.skip(!before.open, '99963-1 has no open check left to pass by hand');
    // Open the panel and press the first "Bestanden" on an open check.
    await page.getByText('Prüfungen anzeigen').first().click({ timeout: 15_000 }).catch(() => {});
    const pass = page.locator('text="Bestanden" >> visible=true').first();
    await pass.click({ timeout: 30_000 });
    await expect.poll(async () => (await footer(page)).passed, { timeout: 30_000 }).toBe(before.passed! + 1);
    const afterPass = await footer(page);
    await page.getByTestId('vo-save').click({ timeout: 15_000 });
    await page.waitForTimeout(10_000);
    const afterSave = await footer(page);
    console.log(`  99963-1: ${before.passed}/${before.total} → pass by hand → ${afterPass.passed}/${afterPass.total} → Speichern (re-run) → ${afterSave.passed}/${afterSave.total}; writes ${JSON.stringify(w)}`);
    expect(afterSave.passed, 'the hand-passed check stays passed; the count does not drop').toBeGreaterThanOrEqual(afterPass.passed!);
  });

  test('AC4 — "Zur Korrektur speichern" still saves (99961-1, already "Zur Korrektur")', {
    tag: ['@SuperAdmin', '@VoFormOpenChecks', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const vo = await a.vo('99961-1');
    const w = writes(page);
    await openEdit(page, vo.id);
    await page.getByTestId('vo-save-for-fixing').click({ timeout: 15_000 });
    // "Speichern bestätigen" — "Zur Prüfung — N bestanden, M nicht bestanden" — confirms with its own "Speichern".
    const title = page.getByText('Speichern bestätigen', { exact: true });
    await title.waitFor({ timeout: 30_000 });
    const summary = (await bodyText(page)).match(/Zur Prüfung — (\d+) bestanden, (\d+) nicht bestanden/);
    const f = await footer(page);
    console.log(`  window: "${summary?.[0]}"; footer: ${f.passed} von ${f.total} bestanden, ${f.open} offen`);
    expect(summary ? +summary[2] : null, 'the window and the footer count the same open checks').toBe(f.open);
    const tb = (await title.boundingBox())!;
    const saves = page.locator('text="Speichern" >> visible=true');
    let best = 0; let dist = Infinity;
    for (let i = 0; i < (await saves.count()); i++) { const b = await saves.nth(i).boundingBox(); if (b && b.y > tb.y && b.y - tb.y < dist) { dist = b.y - tb.y; best = i; } }
    await saves.nth(best).click({ timeout: 15_000 });
    await expect.poll(() => w.filter((x) => /^(PATCH|PUT) \/prescriptions\/\d+ 2\d\d/.test(x)).length, { timeout: 60_000, message: 'the save went out' }).toBeGreaterThan(0);
    const after = await a.vo('99961-1');
    console.log(`  writes ${JSON.stringify(w)}; creationValidationStatus ${after.creationValidationStatus}`);
    expect(after.creationValidationStatus).toBe('for_fixing');
  });

  test('AC5 — the scan banner: "N von M Feldern extrahiert" with M = 20 and N ≤ M on a scan whose insurer was found', {
    tag: ['@SuperAdmin', '@VoFormOpenChecks', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    const w = writes(page);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`/vo-management/add?imageId=${SCAN_WITH_INSURER}`, { waitUntil: 'domcontentloaded' });
    await expect.poll(async () => (await bodyText(page)).match(/(\d+) von (\d+) Feldern extrahiert/)?.[0] ?? null, { timeout: 180_000 }).not.toBeNull();
    const m = (await bodyText(page)).match(/(\d+) von (\d+) Feldern extrahiert/)!;
    console.log(`  scan ${SCAN_WITH_INSURER}: "${m[0]}"`);
    expect(+m[2], 'the total counts every field a scan can fill (19 + the insurer)').toBe(20);
    expect(+m[1], 'never more extracted than the total').toBeLessThanOrEqual(+m[2]);
    expect(w.filter((x) => x.startsWith('POST /prescriptions ') || x.startsWith('PATCH')), 'nothing saved').toEqual([]);
  });

  test('AC6 — "Patient hinzufügen": no Anrede error on open; shown after touching it empty and on a save attempt (no patient created)', {
    tag: ['@SuperAdmin', '@VoFormOpenChecks', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    const ERR = 'Anrede ist erforderlich.';
    const creates: string[] = [];
    await page.route(/\/patients$/, (r) => { if (r.request().method() === 'POST') { creates.push('POST /patients'); return r.abort(); } return r.continue(); });
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto('/patient-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Vorname').waitFor({ timeout: 120_000 });
    await page.waitForTimeout(3_000);
    const onOpen = await page.getByText(ERR).count();
    // Touch Anrede: open its dropdown and leave it without choosing.
    const anrede = page.getByText('z.B. Herr, Frau', { exact: true }).first();
    await anrede.click({ timeout: 15_000 });
    await page.waitForTimeout(800);
    await page.keyboard.press('Escape');
    await page.getByPlaceholder('Vorname').click();
    await page.waitForTimeout(1_500);
    const afterTouch = await page.getByText(ERR).count();
    // Reload for a clean form, then try to save straight away.
    await page.goto('/patient-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Vorname').waitFor({ timeout: 120_000 });
    await page.waitForTimeout(2_000);
    const beforeSave = await page.getByText(ERR).count();
    await page.getByText('Patient anlegen', { exact: true }).last().click({ timeout: 15_000 });
    await page.waitForTimeout(2_000);
    const afterSave = await page.getByText(ERR).count();
    console.log(`  Anrede error — on open ${onOpen}, after touching it empty ${afterTouch}, fresh form ${beforeSave}, after "Patient anlegen" ${afterSave}; patient creations sent ${creates.length}`);
    expect(onOpen, 'not shown when the form has just opened').toBe(0);
    expect(afterTouch, 'shown after the field was touched and left empty').toBeGreaterThan(0);
    expect(beforeSave).toBe(0);
    expect(afterSave, 'shown on a save attempt with Anrede empty').toBeGreaterThan(0);
    expect(creates, 'no patient was created').toEqual([]);
  });
});
