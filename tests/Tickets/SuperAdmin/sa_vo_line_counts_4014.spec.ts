import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { VoLineCounts, VoFormDriver, fmt, byCode, createCount, editCount } from '../../../Pages/superadmin/sa.vo-line-counts.page';

/**
 * RC 3.16 #4014 — each Heilmittel line keeps its own treatment count on the VO form.
 *
 * READ-ONLY: every save is aborted in the browser (`VoFormDriver.block`), and the save BODY is the evidence
 * — it is exactly what the server would store. Fixtures are the PM's QA VOs (same line shapes as the
 * ticket's 340-23 / 3871-8 / 5649-1, which still carry the damage from before the fix, Out of Scope).
 */
const ADMIN = STAGING_CREDENTIALS.admin;

test.describe('#4014 each Heilmittel line keeps its own count', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  let c: VoLineCounts;
  const WATCH = ['9652-1', '102916-1', '7695-2', '8797-1', '224-23', '9633-2', '115950-1'];
  let before: Record<string, string> = {};
  let patientVos = 0;
  const snapshot = async () => Object.fromEntries(await Promise.all(WATCH.map(async (n) => [n, String((await c.vo(n)).updatedAt)])));
  const vosOf9652 = async () => (await c.get('/prescriptions?patient.id=8466&itemsPerPage=1')).totalItems as number;
  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext(); c = new VoLineCounts(api); await c.loadCatalog();
    before = await snapshot(); patientVos = await vosOf9652();
  });
  // LEAK GUARD: every save is intercepted, so no fixture may have moved and patient 9652 may have no new VO.
  test.afterEach(async () => {
    const now = await snapshot();
    const moved = WATCH.filter((n) => now[n] !== before[n]);
    const vos = await vosOf9652();
    console.log(`[#4014] leak guard: fixtures changed ${JSON.stringify(moved)}; patient 9652 VOs ${patientVos} → ${vos}`);
    expect(moved, 'no fixture was written').toEqual([]);
    expect(vos, 'no VO was created').toBe(patientVos);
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

  /** One edit case: open, change, save; compare the sent lines to the shipped rule and to the expectation. */
  async function editCase(browser: any, o: { vo: string; form: '' | '/v1'; why: string; change: (f: VoFormDriver) => Promise<void>; newCount?: number; added?: string[]; want: Record<string, number> }) {
    const s = await c.stored(o.vo);
    const { f, close } = await form(browser);
    try {
      await f.openEdit(o.form, s.id);
      const opened = await f.countValue(o.form).catch(() => 'BV/no input');
      await o.change(f);
      const sent = c.linesOf(await f.saveForFixing());
      const storedByCode = byCode(s.lines);
      console.log(`[#4014] ${o.form ? 'v1 ' : ''}${o.vo} (${o.why}): stored ${fmt(s.lines)}; field opened "${opened}" → sent ${fmt(sent)}`);
      expect(byCode(sent), `${o.vo}: lines sent`).toEqual(o.want);
      // Every line also matches the shipped rule, ported from the bundle.
      const countChanged = o.newCount !== undefined;
      for (const l of sent) {
        const expected = l.isNew ? createCount(l.kind, Number(o.newCount ?? opened), s.blanko) : editCount(l.kind, storedByCode[l.code], o.newCount ?? 0, countChanged, s.blanko);
        if (!l.isNew || !s.blanko) expect(l.count, `${o.vo} ${l.code} (${l.kind}) by the shipped rule`).toBe(expected);
      }
      return { opened, sent };
    } finally { await close(); }
  }

  test('AC1 — a save that does not change "Verordnete Behandlungen" leaves every line as stored (current and v1 form)', {
    tag: ['@SuperAdmin', '@VoLineCounts4014', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    // The 340-23 shape: KG-H 20, HBH-PT 20, AB-P 1 — issue date only (AB-P used to become 20).
    await editCase(browser, { vo: '9652-1', form: '', why: 'issue date only', change: (f) => f.dateYesterday(), want: { 'KG-H': 20, 'HBH-PT': 20, 'AB-P': 1 } });
    // A fee line stored FIRST: the field must open on the treatment line's 8, not AB-P's 1.
    const r = await editCase(browser, { vo: '102916-1', form: '', why: 'AB-P stored first, issue date only', change: (f) => f.dateYesterday(), want: { 'AB-P': 1, KG: 8, MT: 8 } });
    expect(r.opened, 'the field opens on the first treatment line').toBe('8');
    // The 3871-8 shape on the old form (/v1): MFB-E-HB 10 → today 6, HBH-E, AB-E, AEB — another field changed.
    await editCase(browser, { vo: '7695-2', form: '/v1', why: 'v1, Frequenz Max only', change: (f) => f.setFreqMax('/v1', 4), want: { 'MFB-E-HB': 6, 'HBH-E': 6, 'AB-E': 1, AEB: 1 } });
  });

  test('AC2 — a changed count moves treatment and per-session fee lines only; one-time fees and AEB keep theirs; the same number typed again is no change', {
    tag: ['@SuperAdmin', '@VoLineCounts4014', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await editCase(browser, { vo: '9652-1', form: '', why: 'count 20 → 12 (the ticket\'s own example)', newCount: 12, change: (f) => f.setCount('', 12), want: { 'KG-H': 12, 'HBH-PT': 12, 'AB-P': 1 } });
    await editCase(browser, { vo: '8797-1', form: '', why: 'count 12 → 14, Logopädie: L-ED and AB-L are one-time fees', newCount: 14, change: (f) => f.setCount('', 14), want: { 'L-E45H': 14, 'HB-L': 14, 'L-ED': 1, 'AB-L': 1 } });
    await editCase(browser, { vo: '224-23', form: '', why: 'the same 24 typed again — HBH-PT keeps its own 12', change: async (f) => { await f.setCount('', 24); await f.setFreqMax('', 4); }, want: { KG: 24, 'KG-H': 24, 'HBH-PT': 12, 'AB-P': 1 } });
    await editCase(browser, { vo: '7695-2', form: '/v1', why: 'v1, count 6 → 4 (AB-E and AEB keep 1)', newCount: 4, change: (f) => f.setCount('/v1', 4), want: { 'MFB-E-HB': 4, 'HBH-E': 4, 'AB-E': 1, AEB: 1 } });
  });

  test('AC3 — a Blanko VO shows "BV", has no count input, and a save changes no line (current and v1 form)', {
    tag: ['@SuperAdmin', '@VoLineCounts4014', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const s = await c.stored('9633-2');
    const want = byCode(s.lines);
    expect(s.blanko).toBe(true);
    for (const fm of ['', '/v1'] as const) {
      const { page, f, close } = await form(browser);
      try {
        await f.openEdit(fm, s.id);
        if (!fm) {
          const field = await page.getByTestId('vo-field-prescribedTreatments').innerText();
          expect(field, 'the count field shows BV').toContain('BV');
          expect(await page.getByLabel('Verordnete Behandlungen').count(), 'no count input on a Blanko VO').toBe(0);
        } else {
          expect(await page.evaluate(() => document.body.innerText), 'v1: the count field shows BV').toMatch(/Verordnete Behandlungen \*\s*\n\s*BV\s*\n/);
          expect(await page.locator('input[placeholder="0"]:visible').count(), 'v1: no count input on a Blanko VO').toBe(0);
        }
        await f.setFreqMax(fm, 4);
        const sent = c.linesOf(await f.saveForFixing());
        console.log(`[#4014] ${fm ? 'v1 ' : ''}9633-2 Blanko (Frequenz changed): stored ${fmt(s.lines)} → sent ${fmt(sent)}`);
        expect(byCode(sent)).toEqual(want);
      } finally { await close(); }
    }
  });

  test('AC6 — a Heilmittel added on edit gets the create count by its kind; the existing lines keep theirs', {
    tag: ['@SuperAdmin', '@VoLineCounts4014', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    // Ergo VO with SPB-E 10, HBH-E 10: add AB-E (one-time fee) and AEB (analysis) → 1 each.
    await editCase(browser, { vo: '115950-1', form: '', why: 'AB-E and AEB added', change: (f) => f.addCodes(['AB-E', 'AEB']), want: { 'SPB-E': 10, 'HBH-E': 10, 'AB-E': 1, AEB: 1 } });
    // PT VO whose field opens on 24: add MT (treatment) → 24; HBH-PT keeps its own 12.
    await editCase(browser, { vo: '224-23', form: '', why: 'MT added', change: (f) => f.addCodes(['MT']), want: { MT: 24, KG: 24, 'KG-H': 24, 'HBH-PT': 12, 'AB-P': 1 } });
  });

  test('AC4/AC5/AC7 — new VOs: treatment and per-session fees take the count, one-time fees and AEB get 1; a new Blanko VO as today', {
    tag: ['@SuperAdmin', '@VoLineCounts4014', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const base = { patient: 'CompletionTest', patientId: 9652, therapist: ['Ricardo', /^Ricardo Beier/] as [string, RegExp], practice: ['Perchalla', /Perchalla/] as [string, RegExp], entity: ['Berlin', /^Curano Berlin-Brandenburg GmbH$/] as [string, RegExp] };
    const cases = [
      { why: 'AC4 example 1: KG + AB-P, 10', o: { ...base, therapy: /^Physiotherapie$/, icd: ['G81.1', /^G81\.1/] as [string, RegExp], group: /^ZN /, codes: ['KG', 'AB-P'], count: 10 }, want: { KG: 10, 'AB-P': 1 } },
      { why: 'AC4 example 2: MFB-E + HBH-E + AB-E + AEB, 6 (Ergo)', o: { ...base, therapy: /^Ergotherapie$/, icd: ['G81.1', /^G81\.1/] as [string, RegExp], group: /^EN1 /, codes: ['MFB-E', 'HBH-E', 'AB-E', 'AEB'], count: 6 }, want: { 'MFB-E': 6, 'HBH-E': 6, 'AB-E': 1, AEB: 1 } },
      { why: 'Logopädie L-E30H + L-ED + the "Hausbesuch" switch (adds HB-L), 10 — the shape of 6430-7', o: { ...base, therapy: /^Logopädie$/, icd: ['R47', /^R47\.0/] as [string, RegExp], group: /^SP1/, codes: ['L-E30H', 'L-ED'], count: 10, homeVisit: true }, want: { 'L-E30H': 10, 'L-ED': 1, 'HB-L': 10 } },
      { why: 'AC5 new Blanko (switch on): KG-BV + AB-P-BV (PT) — the count field reads BV, every line as today (0)', o: { ...base, therapy: /^Physiotherapie$/, icd: ['G81.1', /^G81\.1/] as [string, RegExp], group: /^ZN /, codes: ['KG-BV', 'AB-P-BV'], blankoSwitch: true }, want: { 'KG-BV': 0, 'AB-P-BV': 0 } },
    ];
    for (const k of cases) {
      const { f, close } = await form(browser);
      try {
        const r = await f.create(k.o);
        const sent = c.linesOf(r.body);
        console.log(`[#4014] create (${k.why}): count field "${r.countField.replace(/\s+/g, ' ').trim()}" → sent ${fmt(sent)}; totalTreatments ${r.body.totalTreatments}`);
        expect(byCode(sent), k.why).toEqual(k.want);
        if (k.o.blankoSwitch) expect(r.countField).toContain('BV');
      } finally { await close(); }
    }
  });

  test('Record — the VOs the PM created and edited on 12 Oct hold the counts the rule gives; the ticket\'s own examples keep their old damage (Out of Scope)', {
    tag: ['@SuperAdmin', '@VoLineCounts4014', '@ReadOnly'],
  }, async () => {
    const record: [string, string, Record<string, number>][] = [
      ['9652-2', 'AC4 create, current form', { KG: 10, 'AB-P': 1 }],
      ['9652-3', 'AC4 create (v1) + AC6 MFB-2 added on v1', { 'MFB-2': 6, 'MFB-E': 6, 'HBH-E': 6, 'AB-E': 1, AEB: 1 }],
      ['9633-5', 'AC4 create + AC6 HBH-E/AEB added', { 'HBH-E': 6, AEB: 1, 'MFB-E': 6, 'AB-E': 1 }],
      ['9652-4', 'AC7 follow-up', { KG: 8, 'HBH-PT': 8, 'AB-P': 1 }],
      ['7873-3', 'AC7 from scan ADM-1381', { KG: 12, 'HBH-PT': 12, 'AB-P': 1 }],
      ['9633-3', 'AC5 new Blanko (+ KT-H-BV 5 by API)', { 'KG-BV': 0, 'MT-BV': 0, 'AB-P-BV': 0, 'KT-H-BV': 5 }],
      ['9633-4', 'AC5 new Blanko (v1) + AC6 NOB-BV added', { 'NOB-BV': 0, 'MFB-BV': 0, 'HBH-E-BV': 0, 'AB-E-BV': 0, 'AEB-BV': 0 }],
    ];
    for (const [n, why, want] of record) {
      const s = await c.stored(n);
      console.log(`[#4014] record ${n} (${why}): ${fmt(s.lines)}`);
      expect(byCode(s.lines), n).toEqual(want);
    }
    for (const n of ['340-23', '3871-8']) console.log(`[#4014] ticket example ${n} (damaged before the fix, Out of Scope): ${fmt((await c.stored(n)).lines)}`);
  });
});
