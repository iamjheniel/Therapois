import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_APP, prodLogin, prodGet, signedInReadOnly, servedAppJs } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { openOptions, codesIn } from '../../../Pages/superadmin/sa.blanko-heilmittel.page';

/**
 * PRODUCTION — RC 3.17, the "Doku erfassen" window on the web T Board:
 *  #4108 when every ticked VO is refused as a same-day duplicate, the red message names each VO ("Nicht gespeichert:
 *        Verordnung(en) …"), not "Validation failed"; any other refusal keeps today's message.
 *  #4115 an L-ED visit and a treatment of one patient on the same day are refused, with a message naming the date and
 *        the VO that holds the other entry.
 *  #4033 a Blanko VO's Heilmittel fields never offer a retired code (PT: both fields offer exactly the active PT codes).
 *
 * READ-ONLY. #4108/#4115: nothing may be documented on production, so the save (`POST /activities/bulk`) is answered
 * IN THE BROWSER with the server's own refusal shape — `{violations: [{propertyPath: 'prescription', value:
 * '/prescriptions/<id>', code, message, payload}]}`, read from the served client (`readPartialSave`, `violationText`) —
 * and what the window shows is the evidence; the server half (the refusal itself) is checked on staging, and #4115's
 * rule is checked here against production's RECORD (no patient carries both on one day since the release). #4033:
 * read only, no save. Boards are opened as the Super Admin; the 418 guard records any other write; leak guard on the
 * fixtures' sessions + `updatedAt`. No patient name is logged.
 */
const RELEASE = '2026-11-02T23:40:00Z';
const CORS = { 'access-control-allow-origin': PROD_APP, 'access-control-allow-credentials': 'true' };
const PT_ACTIVE = ['BD-P-BV', 'BEP-A-BV', 'BGM-BV', 'HR-BV', 'KG-BV', 'KMT-BV', 'MT-BV', 'PD-BV', 'SPC-BV'];
const RETIRED = ['MFB-H-BV', 'NOB-H-BV', 'PFB-H-BV', 'QA', 'HR-H-BV', 'KG-H-BV', 'KG-VID-BV', 'MT-H-BV'];
const sorted = (a: readonly string[]) => [...a].sort();
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const pace = () => new Promise((z) => setTimeout(z, 13_000));

let rq: APIRequestContext; let tok = '';
const g = (p: string, a = 'application/json') => prodGet(rq, tok, p, a);

type Harness = { ctx: BrowserContext; page: Page; b: RunningVosBlock; doku: DokuModalPage; saves: number; refuse: (v: any[]) => void; unexpected: () => string[]; close: () => Promise<void> };
async function harness(browser: any, therapist: string): Promise<Harness> {
  let violations: any[] = []; const h: any = { saves: 0 };
  const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000, allow: /^POST \/activities\/check-overlap$/ });
  await page.route(`${PROD_API}/**`, async (r) => {
    const q = r.request();
    if (q.method() === 'POST' && /activities\/bulk/.test(q.url())) {
      h.saves++;
      return r.fulfill({ status: 422, headers: CORS, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'ConstraintViolationList', 'hydra:title': 'An error occurred', 'hydra:description': 'Validation failed', detail: 'Validation failed', violations }) });
    }
    return r.fallback();
  });
  const b = new RunningVosBlock(page);
  await b.open(therapist, 1440, 1000);
  return Object.assign(h, { ctx, page, b, doku: new DokuModalPage(page), unexpected, refuse: (v: any[]) => { violations = v; },
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } });
}
async function tick(h: Harness, vos: string[]) {
  await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 3_000 }).catch(() => {});
  await h.b.search(vos.length > 1 ? '' : vos[0]).catch(() => {});
  for (const vo of vos) {
    const i = (await h.b.rows()).findIndex((r) => r.vo === vo);
    expect(i, `${vo} is a row on the board`).toBeGreaterThanOrEqual(0);
    await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  }
}
async function fillAndSave(h: Harness) {
  await h.doku.open();
  await h.doku.noteField().waitFor({ timeout: 20_000 });
  await h.page.waitForTimeout(3000);
  await h.doku.fillNoteForEveryPatient('qa read-only refusal');
  const pick = h.page.getByText(/^Heilmittel auswählen/).filter({ visible: true });
  for (let i = 0; i < (await pick.count()); i++) { const bb = (await pick.nth(i).boundingBox())!; await h.page.mouse.click(bb.x + 22, bb.y + bb.height + 20); await h.page.waitForTimeout(800); }
  const before = h.saves;
  await h.page.getByTestId('modal-surface').first().getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
  for (let i = 0; i < 40 && h.saves === before; i++) {
    const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
    if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
    await h.page.waitForTimeout(250);
  }
  expect(h.saves, 'the save went out (answered in the browser)').toBeGreaterThan(before);
  await h.page.waitForTimeout(2500);
}
const bodyText = (p: Page) => p.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));

test.describe('PRODUCTION #4108 / #4115 / #4033 the documentation window (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rows: { vo: string; id: number }[] = [];
  let de: Record<string, string> = {};
  const before: Record<number, string> = {};
  const footprint = async (id: number) => JSON.stringify([(await prodGet(rq, tok, `/activities?prescription=${id}&itemsPerPage=1`)).totalItems, (await g(`/prescriptions/${id}`)).updatedAt]);

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    // Two running rows of Jhenqa Test (user 198), with no session today, of different patients.
    const b = await g('/therapist-prescription-groups?therapist=198');
    for (const grp of ((b.member ?? b)?.[0]?.active ?? [])) {
      const p = (grp.prescriptions ?? []).find((x: any) => x.treatmentStatus === 'Aktiv' && !x.hasActivityDatedToday);
      if (p && rows.length < 2) rows.push({ vo: p.prescriptionId, id: p.id });
    }
    for (const r of rows) before[r.id] = await footprint(r.id);
    // The client's own German texts (escaped in the bundle).
    const { js } = await servedAppJs(rq);
    const unesc = (s: string) => JSON.parse(`"${s.replace(/\\x([0-9a-f]{2})/gi, '\\u00$1')}"`);
    for (const k of ['led_same_day_treatment', 'led_same_day_led_visit', 'mark_treated_all_refused_one', 'mark_treated_all_refused_other', 'mark_treated_error']) {
      // The bundle carries the en and the de dictionary; take the German value.
      const all = [...js.matchAll(new RegExp(`${k}:"((?:[^"\\\\]|\\\\.)*)"`, 'g'))].map((m) => unesc(m[1]));
      de[k] = all.find((v) => /[äöüß]|nicht|Eine |Für |dürfen/.test(v)) ?? all[0];
    }
    console.log(`  fixtures: ${rows.map((r) => r.vo).join(', ')}; texts: ${JSON.stringify(de)}`);
  });
  test.afterAll(async () => {
    for (const r of rows) expect(await footprint(r.id), `nothing written to ${r.vo}`).toBe(before[r.id]);
    console.log(`  leak guard: ${rows.map((r) => r.vo).join(', ')} unchanged`);
    await rq?.dispose();
  });

  const dup = (r: { id: number }) => ({ propertyPath: 'prescription', value: `/prescriptions/${r.id}`, code: 'ACTIVITY_DUPLICATE_CONFLICT', message: 'A treatment is already documented for this prescription on this day.' });
  const fill = (t: string, refused: string) => t.replace('{{refused}}', refused);

  test('#4108 AC1/AC2/AC3 — one ticked VO refused as a same-day duplicate: the message names it; not "Validation failed"', {
    tag: ['@SuperAdmin', '@DokuRefused4108', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    expect(rows.length, 'two fixture rows').toBe(2);
    const h = await harness(browser, 'Jhenqa Test');
    try {
      h.refuse([dup(rows[0])]);
      await tick(h, [rows[0].vo]); await fillAndSave(h);
      const t = await bodyText(h.page);
      const want = fill(de.mark_treated_all_refused_one, rows[0].vo);
      console.log(`  shown: ${t.includes(want) ? `"${want}"` : '(not found)'}; "Validation failed" shown ${/Validation failed/.test(t)}`);
      expect(t.includes(want), 'AC1/AC3: the one-VO message with the board\'s VO number').toBe(true);
      expect(/Validation failed/.test(t), 'AC1: no "Validation failed"').toBe(false);
      expect(h.unexpected(), 'no write tried').toEqual([]);
    } finally { await h.close(); }
  });

  test('#4108 AC2 — two ticked VOs, both refused: one message naming both, comma-separated; another refusal keeps today\'s message', {
    tag: ['@SuperAdmin', '@DokuRefused4108', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(500_000);
    await pace();
    const h = await harness(browser, 'Jhenqa Test');
    try {
      h.refuse(rows.map(dup));
      await tick(h, rows.map((r) => r.vo)); await fillAndSave(h);
      const t = await bodyText(h.page);
      const both = [fill(de.mark_treated_all_refused_other, `${rows[0].vo}, ${rows[1].vo}`), fill(de.mark_treated_all_refused_other, `${rows[1].vo}, ${rows[0].vo}`)];
      console.log(`  two refused — shown: ${both.find((w) => t.includes(w)) ?? '(not found)'}`);
      expect(both.some((w) => t.includes(w)), 'AC2: the several-VOs message with both numbers').toBe(true);
      // Control: a refusal for another reason keeps "Die Behandlungen konnten nicht gespeichert werden: …" (a fresh window —
      // after the all-refused message the window's Speichern no longer takes a click).
      await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
      const v = h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }); if (await v.count()) await v.click();
      await h.page.waitForTimeout(1000);
      h.refuse([{ propertyPath: 'note', code: 'QA_OTHER', message: 'QA other reason' }]);
      await tick(h, [rows[0].vo]); await fillAndSave(h);
      const t2 = await bodyText(h.page);
      const prefix = de.mark_treated_error.split('{{')[0];
      console.log(`  other reason — "${prefix}…" shown ${t2.includes(prefix)}; the duplicate message shown ${t2.includes('Nicht gespeichert: Verordnung')}`);
      expect(t2.includes(prefix), 'AC1: another refusal keeps today\'s message').toBe(true);
      expect(h.unexpected(), 'no write tried').toEqual([]);
    } finally { await h.close(); }
  });

  test('#4115 AC3 (T Board) — an L-ED same-day refusal names the date and the VO holding the other entry; the window stays open', {
    tag: ['@SuperAdmin', '@LedSameDay4115', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    await pace();
    const h = await harness(browser, 'Jhenqa Test');
    try {
      const other = `${rows[1].vo}`;
      h.refuse([{ propertyPath: 'prescription', value: `/prescriptions/${rows[0].id}`, code: 'ACTIVITY_LED_TREATMENT_SAME_DAY', message: 'controls.activity.led_same_day_treatment', payload: { date: '2026-11-04', voNumber: other } }]);
      await tick(h, [rows[0].vo]); await fillAndSave(h);
      const t = await bodyText(h.page);
      const want = de.led_same_day_treatment.replace('{{date}}', '04.11.2026').replace('{{voNumber}}', other);
      console.log(`  shown: ${t.includes(want) ? `"${want}"` : '(not found)'}; window still open ${await h.doku.modal().isVisible().catch(() => false)}`);
      expect(t.includes(want), 'message 2 with the date (DD.MM.YYYY) and the VO').toBe(true);
      expect(await h.doku.modal().isVisible(), 'the window stays open').toBe(true);
      expect(de.led_same_day_led_visit, 'message 1 (an L-ED visit refused) ships too').toMatch(/L-ED/);
      expect(h.unexpected(), 'no write tried').toEqual([]);
    } finally { await h.close(); }
  });

  test('#4115 AC1 on the RECORD — since the release no patient holds a delivered L-ED visit and a delivered speech treatment on the same day (GKV / Privat Basis)', {
    tag: ['@SuperAdmin', '@LedSameDay4115', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const led = (await g('/treatments?code=L-ED')).find((t: any) => t.code === 'L-ED');
    const n = (await prodGet(rq, tok, `/activity_treatments?treatment=${led.id}&itemsPerPage=1`)).totalItems;
    const ledRows: any[] = []; for (let pg = 1; pg <= Math.ceil(n / 200); pg++) ledRows.push(...await g(`/activity_treatments?treatment=${led.id}&itemsPerPage=200&page=${pg}`));
    // `/activities/{id}` is 404 — sessions are read in batches per VO (`prescription[]=`).
    const actsOf = async (ids: number[]) => { const out: any[] = []; for (let i = 0; i < ids.length; i += 30) out.push(...await g(`/activities?${ids.slice(i, i + 30).map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=3000`)); return out; };
    const byAct = new Map((await actsOf([...new Set(ledRows.map((r) => idOf(r.prescription)))])).map((a: any) => [a.id, a]));
    const visits = ledRows.map((r) => byAct.get(idOf(r.activity))).filter((a: any) => a && a.visitKind === 'l_ed' && a.createdAt >= RELEASE && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature) && a.treatmentType !== 'planned');
    const clashes: string[] = [];
    for (const v of visits) {
      const vo = await g(`/prescriptions/${idOf(v.prescription)}`);
      if (!['public', 'privat_basis'].includes(vo.insuranceType)) continue;
      const day = String(v.date).slice(0, 10);
      const sibs = (await g(`/prescriptions?patient.id=${idOf(vo.patient)}&itemsPerPage=50`)).filter((x: any) => x.therapyType === 'speech_therapy' && ['public', 'privat_basis'].includes(x.insuranceType));
      for (const a of await actsOf(sibs.map((x: any) => x.id))) {
        if (a.id === v.id || String(a.date).slice(0, 10) !== day || a.visitKind === 'l_ed') continue;
        if (a.treatmentType === 'planned' || (a.rejectedTreatment && !a.rejectedTreatmentWithSignature)) continue;
        clashes.push(`${vo.prescriptionId} L-ED ${day}`);
      }
    }
    console.log(`  L-ED visits since the release: ${visits.length}; same-day clashes ${clashes.length}`);
    if (!visits.length) test.info().annotations.push({ type: 'armed', description: 'no L-ED visit on production since the release yet' });
    expect(clashes).toEqual([]);
  });

  test('#4033 AC1/AC2/AC4 — PT Blanko: both Heilmittel fields offer exactly the active PT codes; typing never surfaces a retired code', {
    tag: ['@SuperAdmin', '@RetiredHeilmittel4033', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    // A PT Blanko VO that is a running row on its therapist's board.
    const tot = (await prodGet(rq, tok, '/prescriptions?treatmentStatus=Aktiv&therapyType=physiotherapy&itemsPerPage=1')).totalItems;
    let fx: any = null; let therapist = '';
    for (let pg = Math.ceil(tot / 200); pg >= 1 && !fx; pg--) for (const v of await g(`/prescriptions?treatmentStatus=Aktiv&therapyType=physiotherapy&itemsPerPage=200&page=${pg}`)) {
      if (fx || !v.blankoVO) continue;
      const b = await g(`/therapist-prescription-groups?therapist=${idOf(v.therapist)}`);
      const onBoard = ((b.member ?? b)?.[0]?.active ?? []).some((grp: any) => (grp.prescriptions ?? []).some((p: any) => p.prescriptionId === v.prescriptionId && !p.hasActivityDatedToday));
      if (onBoard) { fx = v; therapist = (await g(`/users/${idOf(v.therapist)}`)).fullName; }
    }
    expect(fx, 'a PT Blanko VO on its board').toBeTruthy();
    before[fx.id] = await footprint(fx.id); rows.push({ vo: fx.prescriptionId, id: fx.id });
    await pace();
    const h = await harness(browser, therapist);
    try {
      await tick(h, [fx.prescriptionId]);
      await h.doku.open(); await h.doku.noteField().waitFor({ timeout: 20_000 }); await h.page.waitForTimeout(3000);
      const field = async (n: number, typed?: string) => {
        const got = codesIn(await openOptions(h.page, async () => {
          await h.doku.modal().getByText('Heilmittel suchen', { exact: true }).nth(n).click({ timeout: 10_000 });
          if (typed) await h.page.getByPlaceholder('Heilmittel suchen', { exact: true }).last().fill(typed);
        }));
        await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
        return got;
      };
      const h1 = await field(0); const h2 = await field(1);
      console.log(`  ${fx.prescriptionId}: Heilmittel 1 ${h1.join(', ')} | Heilmittel 2 ${h2.join(', ')}`);
      expect(sorted(h1), 'AC1: Heilmittel 1 = the active PT codes').toEqual(PT_ACTIVE);
      expect(sorted(h2), 'AC1: Heilmittel 2 = the active PT codes').toEqual(PT_ACTIVE);
      for (const typed of ['H-BV', 'KG', 'VID', 'MT-H']) {
        const got = await field(0, typed);
        console.log(`    typing "${typed}" → ${got.join(', ') || '(none)'}`);
        expect(got.filter((c) => RETIRED.includes(c)), `AC2: "${typed}" surfaces no retired code`).toEqual([]);
      }
      // AC4: whatever the "Zuletzt" hint names, "Übernehmen" never puts a retired code in the field.
      const text = await h.doku.modal().innerText();
      const hint = text.match(/Zuletzt: ([^\s(]+)/)?.[1] ?? null;
      const take = h.doku.modal().getByText('Übernehmen', { exact: true });
      if (await take.count()) { await take.first().click({ timeout: 10_000 }).catch(() => {}); await h.page.waitForTimeout(1500); }
      const after = await h.doku.modal().innerText();
      const fieldPart = after.slice(after.indexOf('Heilmittel 1'), after.indexOf('Heilmittel 2'));
      console.log(`  hint "Zuletzt: ${hint ?? '-'}"; field after "Übernehmen" holds a retired code: ${RETIRED.some((c) => new RegExp(`(^|\\s)${c}(\\s|$)`).test(fieldPart.replace(/Zuletzt:[^\n]*/, '')))}`);
      expect(RETIRED.some((c) => new RegExp(`(^|\\s)${c}(\\s|$)`).test(fieldPart.replace(/Zuletzt:[^\n]*/, ''))), 'AC4: no retired code taken over').toBe(false);
      expect(h.unexpected(), 'no write tried').toEqual([]);
    } finally { await h.close(); }
  });
});
