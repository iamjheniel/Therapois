import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { VoLineCounts, VoFormDriver, fmt, byCode } from '../../../Pages/superadmin/sa.vo-line-counts.page';

/**
 * RC 3.17 #4059 — a newly added Blanko line starts at 0; lines already on the VO keep their counts.
 *
 * READ-ONLY: every save is answered 422 in the browser (`VoFormDriver.block`), and the save BODY is the evidence
 * — exactly what the server would store. A leak guard re-reads every fixture's `updatedAt` after each test.
 * Fixtures: the ticket's own 9633-2 (BGM-BV 10 from the original bug), the PM's Blanko copies with counts
 * (96531473-1 / 96530305-1 / 96530306-1 / 96531474-1: KG-BV 10, KMT-BV 11, AB-P-BV 1), and the all-zero
 * Ergo Blanko VO 96531464-1.
 */
const ADMIN = STAGING_CREDENTIALS.admin;

test.describe('#4059 a newly added Blanko line starts at 0', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  let c: VoLineCounts;
  const WATCH = ['9633-2', '96531473-1', '96530305-1', '96530306-1', '96531474-1', '96531464-1'];
  let before: Record<string, string> = {};
  let vosOfPatient = 0;
  const snapshot = async () => Object.fromEntries(await Promise.all(WATCH.map(async (n) => [n, String((await c.vo(n)).updatedAt)])));
  const vos9652 = async () => (await c.get('/prescriptions?patient.id=8466&itemsPerPage=1')).totalItems as number;
  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext(); c = new VoLineCounts(api); await c.loadCatalog();
    before = await snapshot(); vosOfPatient = await vos9652();
  });
  test.afterEach(async () => {
    const now = await snapshot();
    const moved = WATCH.filter((n) => now[n] !== before[n]);
    console.log(`  leak guard: fixtures changed ${JSON.stringify(moved)}; patient 9652 VOs ${vosOfPatient} → ${await vos9652()}`);
    expect(moved, 'no fixture was written').toEqual([]);
    expect(await vos9652(), 'no VO was created').toBe(vosOfPatient);
  });
  test.afterAll(async () => { await api?.dispose(); });

  async function form(browser: any): Promise<{ page: Page; f: VoFormDriver; close: () => Promise<void> }> {
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    await new SaveRefreshPage(api, page).seedSession(ADMIN);
    const f = new VoFormDriver(page);
    await f.block();
    return { page, f, close: async () => { await f.quiesce(); await ctx.close(); } };
  }

  /** The old form's Heilmittel picker: open "Heilmittel/s", type the code, tick it, "Fertig". */
  async function addCodesV1(page: Page, codes: string[]) {
    for (const code of codes) {
      const label = page.getByText(/^Heilmittel\/s/).filter({ visible: true }).first();
      const b = (await label.boundingBox())!;
      await page.mouse.click(b.x + 80, b.y + b.height + 22);
      await page.waitForTimeout(1500);
      await page.locator('input:visible').last().fill(code);
      await page.waitForTimeout(3000);
      await page.getByText(new RegExp(`^${code.replace(/-/g, '\\-')}$`)).filter({ visible: true }).last().click({ timeout: 20_000 });
      const done = page.getByText('Fertig', { exact: true }).filter({ visible: true });
      if (await done.count()) await done.last().click({ timeout: 10_000 }); else await page.keyboard.press('Escape');
      await page.waitForTimeout(1200);
    }
  }

  async function addCase(browser: any, o: { vo: string; form: '' | '/v1'; codes: string[] }) {
    const s = await c.stored(o.vo);
    const { page, f, close } = await form(browser);
    try {
      await f.openEdit(o.form, s.id);
      if (o.form) await addCodesV1(page, o.codes); else await f.addCodes(o.codes);
      const body = await f.saveForFixing();
      const sent = c.linesOf(body);
      console.log(`  ${o.form ? 'v1 ' : ''}${o.vo}: stored ${fmt(s.lines)} (total ${(await c.vo(o.vo)).totalTreatments}) + ${o.codes.join(' + ')} → sent ${fmt(sent)}${body.totalTreatments !== undefined ? `, totalTreatments ${body.totalTreatments}` : ''}`);
      const want = { ...byCode(s.lines), ...Object.fromEntries(o.codes.map((k) => [k, 0])) };
      expect(byCode(sent), `${o.vo}: added lines 0, existing lines unchanged`).toEqual(want);
      for (const k of o.codes) expect(sent.find((l) => l.code === k)?.isNew, `${k} is a new line`).toBe(true);
    } finally { await close(); }
  }

  test('AC2 row 1 — one code added to the ticket\'s own 9633-2 (BGM-BV 10 from the bug) and to 96531473-1: 0, others keep theirs', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await addCase(browser, { vo: '9633-2', form: '', codes: ['PD-BV'] });
    await addCase(browser, { vo: '96531473-1', form: '', codes: ['BGM-BV'] });
  });

  test('AC2 row 2 + row 3 — two codes together: 0 each; an all-zero Ergo Blanko VO stays all 0', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await addCase(browser, { vo: '96530305-1', form: '', codes: ['PD-BV', 'SPC-BV'] });
    await addCase(browser, { vo: '96531464-1', form: '', codes: ['NOB-BV'] });
  });

  test('AC1 — a new Blanko VO made on the form sends every line with 0', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const { f, close } = await form(browser);
    try {
      const r = await f.create({
        patient: 'CompletionTest', patientId: 9652, therapist: ['Ricardo', /^Ricardo Beier/], practice: ['Perchalla', /Perchalla/], entity: ['Berlin', /^Curano Berlin-Brandenburg GmbH$/],
        therapy: /^Physiotherapie$/, icd: ['G81.1', /^G81\.1/], group: /^ZN /, codes: ['KG-BV', 'KMT-BV', 'AB-P-BV'], blankoSwitch: true,
      });
      const sent = c.linesOf(r.body);
      console.log(`  create (Blanko on, KG-BV + KMT-BV + AB-P-BV): count field "${r.countField.replace(/\s+/g, ' ').trim()}" → sent ${fmt(sent)}`);
      expect(byCode(sent)).toEqual({ 'KG-BV': 0, 'KMT-BV': 0, 'AB-P-BV': 0 });
    } finally { await close(); }
  });

  test('AC3 — the same on the old form (/v1): one code and two codes added', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await addCase(browser, { vo: '96531474-1', form: '/v1', codes: ['BGM-BV'] });
    await addCase(browser, { vo: '96530306-1', form: '/v1', codes: ['PD-BV', 'SPC-BV'] });
  });
});
