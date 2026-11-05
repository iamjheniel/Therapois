import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — two tickets verified on staging first:
 *   #3957 the VO form explains a blocked Save while creation checks are open; scan banner; Anrede error timing
 *         (staging: sa_vo_form_open_checks.spec.ts)
 *   #3981 an unsent Vorabinformation is cancelled when its GKV VO moves to a facility without automatic letters
 *         (staging: sa_vorabinfo_cancel_on_move_3981.spec.ts)
 *
 * STRICTLY READ-ONLY. API calls are GETs plus `/auth`. In the browser EVERY non-GET API request is answered
 * inside the browser (`route.fulfill`, never `abort`) and recorded — the form's check requests included:
 * `check-creation-validation` (which would re-run and STORE the VO's creation checks) is answered with an
 * empty result list, so the form judges from the VO's stored verdicts, re-read by a GET. Every fixture VO's
 * `updatedAt` is re-read afterwards.
 *
 * NO PATIENT DATA is logged: VO numbers, counts and facility names only.
 *
 * Not checkable without a write, and therefore staging's: #3957 AC3 (passing a check by hand stores a
 * verdict); #3981's cancellation itself (moving a VO). #3981 is instead read from the RECORD of the moves
 * production users made since the deploy (3.16 reached production overnight 19→20 Oct; every VO created
 * from 20 Oct 07:03 carries #4014's fix).
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const DEPLOYED = '2026-10-20T07:03:00Z';
const CONTROL = '11336-1'; // all 18 creation checks pass → "Bereit zum Speichern"

let token = '';
async function login() {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (!r || r.status === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status).toBe(200);
    return (await r.json()) as { token: string; refresh_token: string };
  }
  throw new Error('no login');
}
async function get(path: string): Promise<any> {
  if (!token) token = (await login()).token;
  for (let i = 0; ; i++) {
    const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } }).catch(() => null);
    if ((!r || r.status >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4_000 * (i + 1))); continue; }
    expect(r!.status, `GET ${path}`).toBe(200);
    return r!.json();
  }
}
const vo = async (n: string) => (await get(`/prescriptions?itemsPerPage=1&prescriptionId[]=${encodeURIComponent(n)}`)).member[0];

/** A fresh browser; every non-GET API request is answered in the browser and recorded. */
async function guarded(browser: Browser, width = 1920, height = 1080) {
  const ctx = await browser.newContext({ viewport: { width, height }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const sent: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request(); const path = new URL(r.url()).pathname;
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || /\/(auth|token\/refresh)$/.test(path)) return route.continue();
    sent.push(`${r.method()} ${path}`);
    if (/\/(check-creation-validation|preview-creation-validation)$/.test(path)) return route.fulfill({ status: 200, contentType: 'application/ld+json', body: JSON.stringify({ results: [], lhbBvbStatus: null }) });
    if (/\/detect-lhb-bvb$/.test(path)) return route.fulfill({ status: 200, contentType: 'application/ld+json', body: JSON.stringify({ lhbBvbStatus: null }) });
    return route.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'ConstraintViolationList', 'hydra:description': 'QA: answered in the browser', violations: [{ propertyPath: '', message: 'QA: answered in the browser' }] }) });
  });
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await login()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  const saves = () => sent.filter((s) => /^(PATCH|PUT|POST) \/prescriptions(\/\d+)?$/.test(s) || /^POST \/patients$/.test(s));
  return { page, sent, saves, close: async () => { await page.goto('about:blank').catch(() => {}); await ctx.close(); } };
}

const bodyText = (page: Page) => page.evaluate(() => document.body.innerText);
const leafText = (page: Page) => page.evaluate(() => [...document.querySelectorAll('#root *')]
  .filter((e) => e.childElementCount === 0 && e.getClientRects().length > 0).map((e) => (e.textContent || '').trim()).filter(Boolean).join('\n'));
async function footer(page: Page) {
  const t = await leafText(page);
  const pt = t.match(/Prüfung:\s+(\d+)\s+von\s+(\d+)\s+bestanden/);
  const open = t.match(/(\d+)\s+Prüfung(?:en)?\s+offen\s+-\s+speichern\s+mit\s+.Zur Korrektur speichern./);
  return { passed: pt ? +pt[1] : null, total: pt ? +pt[2] : null, open: open ? +open[1] : null, ready: /Bereit zum Speichern/.test(t), line: open?.[0] ?? null };
}
async function openEdit(page: Page, id: number, v1 = false) {
  await page.goto(`/${v1 ? 'v1/' : ''}vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 180_000 });
  if (!v1) await expect.poll(async () => { const f = await footer(page); return f.total !== null && (f.open !== null || f.ready); }, { timeout: 90_000, message: 'the checks and the footer status loaded' }).toBe(true);
  else await page.waitForTimeout(10_000);
}

// ═══════════════════════════════ #3957 ═══════════════════════════════

test.describe('RC 3.16 on production — #3957 VO form: open checks explained (no write reaches production)', () => {
  test.describe.configure({ mode: 'serial' });
  let fixtures: { n: string; id: number; updatedAt: string }[] = [];

  test.beforeAll(async () => {
    // Open VOs whose creation validation is "Zur Korrektur" — the ticket's situation.
    const m = (await get('/prescriptions?itemsPerPage=6&creationValidationStatus=for_fixing&treatmentStatus=Aktiv')).member;
    fixtures = m.slice(0, 3).map((v: any) => ({ n: v.prescriptionId, id: v.id, updatedAt: v.updatedAt }));
    const c = await vo(CONTROL);
    fixtures.push({ n: CONTROL, id: c.id, updatedAt: c.updatedAt });
    console.log(`[#3957] fixtures (Aktiv, creation "Zur Korrektur"): ${fixtures.slice(0, -1).map((f) => f.n).join(', ')}; control ${CONTROL}`);
  });
  test.afterAll(async () => {
    const moved = [];
    for (const f of fixtures) if ((await vo(f.n)).updatedAt !== f.updatedAt) moved.push(f.n);
    console.log(`[#3957] leak guard: fixtures changed ${JSON.stringify(moved)}`);
    expect(moved, 'no fixture was written').toEqual([]);
  });

  test('AC1 — with checks open the footer says how many (open = total − passed) and points to "Zur Korrektur speichern"; all passed → "Bereit zum Speichern"', {
    tag: ['@SuperAdmin', '@ProdOpenChecks3957', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const { page, saves, close } = await guarded(browser);
    let withOpen = 0;
    for (const f of fixtures) {
      await openEdit(page, f.id);
      const x = await footer(page);
      console.log(`  ${f.n}: "Prüfung: ${x.passed} von ${x.total} bestanden" · ${x.line ? `"${x.line}"` : '(no open line)'} · "Bereit zum Speichern" ${x.ready}`);
      if (f.n === CONTROL) { expect(x.ready, 'control: all passed → ready').toBe(true); expect(x.open).toBeNull(); continue; }
      if (x.open !== null) { withOpen++; expect(x.open, `${f.n}: open = total − passed`).toBe(x.total! - x.passed!); expect(x.ready).toBe(false); }
      else expect(x.passed, `${f.n}: no open line means every check passed`).toBe(x.total);
    }
    expect(withOpen, 'at least one fixture has open checks').toBeGreaterThan(0);
    expect(saves(), 'nothing saved').toEqual([]);
    await close();
  });

  test('AC2/AC4 — "Speichern" with checks open says why and sends no save (twice); "Zur Korrektur speichern" counts the same open checks and sends its save; the v1 form explains itself too', {
    tag: ['@SuperAdmin', '@ProdOpenChecks3957', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const { page, sent, saves, close } = await guarded(browser);
    let f: { n: string; id: number } | null = null; let x: Awaited<ReturnType<typeof footer>> | null = null;
    for (const c of fixtures.filter((y) => y.n !== CONTROL)) { await openEdit(page, c.id); x = await footer(page); if (x.open) { f = c; break; } }
    expect(f, 'a fixture with open checks').toBeTruthy();
    const msg = `Speichern nicht möglich, solange ${x!.open} Prüfung${x!.open === 1 ? ' offen ist' : 'en offen sind'}. Nutzen Sie „Zur Korrektur speichern“.`;
    for (const click of [1, 2]) {
      const mark = sent.length;
      await page.getByTestId('vo-save').click({ timeout: 15_000 });
      await expect(page.getByText(msg).first(), `click ${click}: the message`).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(3_000);
      console.log(`  ${f!.n} click ${click} on Speichern: "${msg}"; requests (answered in the browser) ${JSON.stringify(sent.slice(mark))}`);
      expect(saves(), `click ${click}: no save sent`).toEqual([]);
      await page.waitForTimeout(3_000);
    }
    // AC4: "Zur Korrektur speichern" → "Speichern bestätigen" counts the same open checks; its "Speichern" sends the save.
    await page.getByTestId('vo-save-for-fixing').click({ timeout: 15_000 });
    const title = page.getByText('Speichern bestätigen', { exact: true });
    await title.waitFor({ timeout: 30_000 });
    const summary = (await bodyText(page)).match(/Zur Prüfung — (\d+) bestanden, (\d+) nicht bestanden/);
    console.log(`  window: "${summary?.[0]}"; footer: ${x!.passed} von ${x!.total} bestanden, ${x!.open} offen`);
    expect(summary ? +summary[2] : null, 'the window and the footer count the same open checks').toBe(x!.open);
    const tb = (await title.boundingBox())!;
    const buttons = page.locator('text="Speichern" >> visible=true');
    let best = 0; let dist = Infinity;
    for (let i = 0; i < (await buttons.count()); i++) { const b = await buttons.nth(i).boundingBox(); if (b && b.y > tb.y && b.y - tb.y < dist) { dist = b.y - tb.y; best = i; } }
    await buttons.nth(best).click({ timeout: 15_000 });
    await expect.poll(() => saves().filter((s) => /^(PATCH|PUT) \/prescriptions\/\d+$/.test(s)).length, { timeout: 60_000, message: 'AC4: the save went out (answered in the browser)' }).toBeGreaterThan(0);
    console.log(`  "Zur Korrektur speichern" sent ${JSON.stringify(saves())} — answered in the browser`);

    // v1 form: no footer, so the button must explain itself or the click must.
    const mark = saves().length;
    await openEdit(page, f!.id, true);
    const v1save = page.getByText('Speichern', { exact: true }).last();
    const disabled = await v1save.evaluate((el) => !!el.closest('[aria-disabled="true"]'));
    // Watch for the message from BEFORE the click: a toast can come and go within seconds.
    const seenMsg = page.getByText(/Speichern nicht möglich/).first().waitFor({ state: 'visible', timeout: 20_000 }).then(async () => (await page.getByText(/Speichern nicht möglich/).first().innerText()).trim()).catch(() => null);
    const markAll = sent.length;
    if (!disabled) await v1save.click({ timeout: 15_000 });
    const v1msg = await seenMsg;
    await page.waitForTimeout(3_000);
    console.log(`  v1 form: Speichern disabled ${disabled}; message ${JSON.stringify(v1msg)}; requests after the click ${JSON.stringify(sent.slice(markAll))}; saves ${JSON.stringify(saves().slice(mark))}`);
    if (!v1msg && !disabled) await page.screenshot({ path: test.info().outputPath('v1-after-click.png') });
    expect(disabled || v1msg !== null, 'AC2 (v1): disabled with a reason, or a message').toBe(true);
    expect(saves().slice(mark), 'AC4 (v1): no save sent').toEqual([]);
    await close();
  });

  test('AC5 — the scan banner reads "N von 20 Feldern extrahiert", N ≤ 20, on a pending scan whose insurer was found', {
    tag: ['@SuperAdmin', '@ProdOpenChecks3957', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const pending = (await get('/prescription_images?itemsPerPage=20&status=pending_review&order[id]=desc')).member as any[];
    let scan: any = null;
    for (const i of pending.filter((p) => !p.prescription)) {
      const e = (await get(`/prescription_images/${i.id}`)).extractedData ?? {};
      const insurer = e.insuranceCompanyName?.value ?? e.insurerIk?.value;
      if (insurer) { scan = i; break; }
    }
    expect(scan, 'a pending, unlinked scan with an insurer').toBeTruthy();
    const { page, saves, close } = await guarded(browser);
    await page.goto(`/vo-management/add?imageId=${scan.id}`, { waitUntil: 'domcontentloaded' });
    await expect.poll(async () => (await bodyText(page)).match(/(\d+) von (\d+) Feldern extrahiert/)?.[0] ?? null, { timeout: 180_000 }).not.toBeNull();
    const m = (await bodyText(page)).match(/(\d+) von (\d+) Feldern extrahiert/)!;
    console.log(`  scan ${scan.uploadId} (id ${scan.id}): "${m[0]}"`);
    expect(+m[2], 'the total counts every field a scan can fill (19 + the insurer)').toBe(20);
    expect(+m[1]).toBeLessThanOrEqual(+m[2]);
    expect(saves(), 'nothing saved').toEqual([]);
    await close();
  });

  test('AC6 — "Patient hinzufügen": no Anrede error on open; shown after touching it empty and on a save attempt (no patient created)', {
    tag: ['@SuperAdmin', '@ProdOpenChecks3957', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const ERR = 'Anrede ist erforderlich.';
    const { page, saves, close } = await guarded(browser, 1600, 1000);
    await page.goto('/patient-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Vorname').waitFor({ timeout: 120_000 });
    await page.waitForTimeout(3_000);
    const onOpen = await page.getByText(ERR).count();
    await page.getByText('z.B. Herr, Frau', { exact: true }).first().click({ timeout: 15_000 });
    await page.waitForTimeout(800);
    await page.keyboard.press('Escape');
    await page.getByPlaceholder('Vorname').click();
    await page.waitForTimeout(1_500);
    const afterTouch = await page.getByText(ERR).count();
    await page.goto('/patient-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Vorname').waitFor({ timeout: 120_000 });
    await page.waitForTimeout(2_000);
    const beforeSave = await page.getByText(ERR).count();
    await page.getByText('Patient anlegen', { exact: true }).last().click({ timeout: 15_000 });
    await page.waitForTimeout(2_000);
    const afterSave = await page.getByText(ERR).count();
    console.log(`  Anrede error — on open ${onOpen}, after touching it empty ${afterTouch}, fresh form ${beforeSave}, after "Patient anlegen" ${afterSave}; creations sent ${saves().length}`);
    expect(onOpen).toBe(0);
    expect(afterTouch).toBeGreaterThan(0);
    expect(beforeSave).toBe(0);
    expect(afterSave).toBeGreaterThan(0);
    expect(saves(), 'no patient creation sent').toEqual([]);
    await close();
  });
});

// ═══════════════════════════════ #3981 ═══════════════════════════════

test.describe('RC 3.16 on production — #3981 Vorabinformation cancelled on a move to a practice (read from the record)', () => {
  type Move = { at: string; voId: number; from: string; to: string; how: string };
  const types = new Map<string, string>();
  const facilityType = async (name: string) => {
    if (!types.has(name)) {
      const m = ((await get(`/elderly_care_homes?name=${encodeURIComponent(name.trim())}&itemsPerPage=20`)).member ?? []).find((x: any) => x.name.trim() === name.trim());
      types.set(name, m?.type ?? 'unknown');
    }
    return types.get(name)!;
  };
  /** Every facility move logged since `since` (newest first), from the VO change log. */
  async function movesSince(since: string): Promise<Move[]> {
    const out: Move[] = [];
    for (let p = 1; p <= 60; p++) {
      const m = ((await get(`/prescription_logs?type=field_change&order[createdAt]=desc&itemsPerPage=200&page=${p}`)).member ?? []) as any[];
      for (const l of m) if (l.meta?.field === 'elderlyCareHome' && l.createdAt >= since) out.push({ at: l.createdAt, voId: Number(String(l.prescription?.['@id'] ?? l.prescription).match(/(\d+)$/)?.[1]), from: String(l.oldValue ?? ''), to: String(l.newValue ?? ''), how: String(l.meta?.type ?? '') });
      if (!m.length || m.at(-1).createdAt < since) break;
    }
    return out;
  }
  const near = (a: string, b: string, s = 10) => Math.abs(Date.parse(a) - Date.parse(b)) <= s * 1000;
  const OPEN_EXCLUDED = ['Abgerechnet', 'Archiviert', 'Abgelaufen', 'Abgebrochen'];

  /** What happened to the patient's letters at one move, and what the rule says should have. */
  async function judge(mv: Move) {
    const v = await get(`/prescriptions/${mv.voId}`);
    const patientId = Number(String(v.patient?.['@id'] ?? v.patient).match(/(\d+)$/)?.[1]);
    const toType = await facilityType(mv.to); const fromType = await facilityType(mv.from);
    const letters = ((await get(`/pre_treatment_notices?patient=${patientId}&itemsPerPage=50`)).member ?? []) as any[];
    const details = await Promise.all(letters.map((l) => get(`/pre_treatment_notices/${l.id}`)));
    const unsentBefore = details.filter((l) => l.createdAt < mv.at && !l.sentDate && (l.status === 'not_sent' || (l.archivedDate && l.archivedDate >= mv.at.slice(0, 19))));
    const archivedAtMove = details.filter((l) => l.archivedDate && near(l.archivedDate, mv.at));
    const sentLetters = details.filter((l) => l.sentDate);
    const siblings = ((await get(`/prescriptions?patient.id=${patientId}&itemsPerPage=50`)).member ?? []) as any[];
    const otherOpenAtCare: string[] = [];
    for (const s of siblings.filter((x) => x.id !== v.id && x.insuranceType === 'public' && x.therapyType === v.therapyType && !OPEN_EXCLUDED.includes(x.treatmentStatus))) {
      const name = s.elderlyCareHome?.name ?? (s.elderlyCareHome ? (await get(String(s.elderlyCareHome['@id'] ?? s.elderlyCareHome))).name : null);
      if (name && (await facilityType(name)) === 'care_home') otherOpenAtCare.push(s.prescriptionId);
    }
    const ruleCancels = v.insuranceType === 'public' && toType !== 'care_home' && otherOpenAtCare.length === 0 && unsentBefore.length > 0;
    return { v, toType, fromType, unsentBefore, archivedAtMove, sentLetters, otherOpenAtCare, ruleCancels };
  }

  test('AC1/AC2/AC3 — every move since the deploy left the letters exactly as the rule says (cancel on a move to a practice; unchanged otherwise; a sent letter never)', {
    tag: ['@SuperAdmin', '@ProdVorabinfoMove3981', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const moves = await movesSince(DEPLOYED);
    console.log(`[#3981] facility moves since ${DEPLOYED}: ${moves.length}`);
    let toPractice = 0; let cancelled = 0;
    for (const mv of moves) {
      const j = await judge(mv);
      if (j.toType !== 'care_home') toPractice++;
      console.log(`  ${mv.at.slice(0, 16)} ${j.v.prescriptionId} (${j.v.insuranceType}, ${j.v.therapyType}, ${mv.how}): "${mv.from}" (${j.fromType}) → "${mv.to}" (${j.toType}); unsent letters before ${j.unsentBefore.length}, other open VO at a care facility ${j.otherOpenAtCare.join(', ') || 'none'} → rule ${j.ruleCancels ? 'CANCEL' : 'keep'}; archived at the move ${j.archivedAtMove.map((l) => `#${l.id}`).join(', ') || 'none'}`);
      if (j.ruleCancels) { expect(j.archivedAtMove.length, `${j.v.prescriptionId}: the unsent letter is archived`).toBeGreaterThan(0); cancelled++; }
      else expect(j.archivedAtMove.length, `${j.v.prescriptionId}: no letter archived`).toBe(0);
      expect(j.archivedAtMove.filter((l) => l.sentDate), 'AC2: a sent letter is never cancelled').toEqual([]);
    }
    console.log(`[#3981] moves to a facility without automatic letters since the deploy: ${toPractice}; cancellations the rule called for: ${cancelled}`);
    expect(moves.length, 'there are moves since the deploy to read').toBeGreaterThan(0);
    if (!toPractice) console.log('[#3981] no move to a practice since the deploy yet — the cancelling case is armed, not yet exercised on production');
  });

  test('before the deploy — the moves to a practice on 19 Oct left their letters (the behaviour #3981 changes)', {
    tag: ['@SuperAdmin', '@ProdVorabinfoMove3981', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const before = (await movesSince('2026-10-13T00:00:00Z')).filter((m) => m.at < '2026-10-19T23:59:59Z');
    let practiceMoves = 0; let wouldCancel = 0; let archived = 0;
    for (const mv of before) {
      const j = await judge(mv);
      if (j.toType === 'care_home') continue;
      practiceMoves++;
      if (j.ruleCancels) wouldCancel++;
      if (j.archivedAtMove.length) archived++;
      console.log(`  ${mv.at.slice(0, 16)} ${j.v.prescriptionId} (${j.v.insuranceType}): "${mv.from}" → "${mv.to}" (${j.toType}); unsent letters before ${j.unsentBefore.length}; rule today: ${j.ruleCancels ? 'CANCEL' : 'keep'}; archived at the move: ${j.archivedAtMove.length ? 'yes' : 'no'}`);
    }
    console.log(`[#3981] pre-deploy moves to a practice: ${practiceMoves}; ones today's rule would cancel: ${wouldCancel}; archived then: ${archived}`);
    expect(archived, 'before the fix no move archived a letter').toBe(0);
  });
});
