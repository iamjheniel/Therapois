import { test, expect, type Page, type APIRequestContext, type BrowserContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3959 (PRs #3999 + #4001) — the "Doku erfassen" form and the tablet texts around it.
 *
 * All five ACs run on the WEB build, because every one of them is shared app code: the toast is
 * `useActivitySubmit`'s `therapist_board.modals.marked_treated` (+ `rejections_documented`), the
 * Warteschlange is `SyncStatusModalV2`, and the Hinweise sheet draws its `hint_count` subtitle in its
 * compact variant, which is a WIDTH rule (< 900 px), not a platform one. What a browser cannot reach is
 * the Android tablet itself (PM's emulator run, 12 Oct).
 *
 * NOTHING IS WRITTEN. Every write is answered in the browser on the CONTEXT (never an abort — see
 * sa.vo-line-counts.page.ts): AC3 fakes a successful `/activities/bulk` + `/organizer/bulk` so the app
 * shows its success toast; AC4 queues a documentation offline and answers its replay with the server's
 * real "VO deleted" refusal (`controls.activity.vo_deleted`), so a real "Nicht gespeichert" entry is
 * produced without deleting a VO. A leak guard re-reads the fixtures' sessions for today afterwards.
 *
 * AC4's "deleted VO" is simulated by removing it from the board payload in the browser AND clearing the
 * persisted query cache (`therapios\REACT_QUERY_OFFLINE_CACHE`) — otherwise the reload restores the old
 * board and the VO still resolves. The panel resolves the name from the board cache by VO, then by the
 * entry's `meta.patientIds` (#4001), so the three states are: VO on board / VO gone but the patient has
 * another VO (1966-35) / patient gone.
 *
 * Fixtures (therapist Karsten Jahns, picked as Super Admin): Blanko 99641-1 (hint "Zuletzt: MT-BV"),
 * Blanko 109303-1 (hint "Zuletzt: PFB-BV"), regular 109300-1 / 109301-1 / 109302-1, 1966-32 (Konstantin
 * Adam, who also has 1966-35), 99643-1 (exactly one hint).
 */
const FIXTURE_IDS = { '99641-1': 34291, '109300-1': 36170, '109301-1': 36171, '109302-1': 36172, '1966-32': 27122 };
const QUESTION = 'Eingabe verwerfen?';
const VO_DELETED = { '@type': 'ConstraintViolationList', 'hydra:description': 'prescription: controls.activity.vo_deleted', violations: [{ propertyPath: 'prescription', message: 'controls.activity.vo_deleted' }] };

type Harness = { ctx: BrowserContext; page: Page; b: RunningVosBlock; doku: DokuModalPage; writes: string[]; close: () => Promise<void> };

/** Opens Karsten Jahns' board with every write answered in the browser. `mode` decides the answer. */
async function setup(browser: any, api: APIRequestContext, width: number, height: number,
  mode: 'refuse' | 'fake-success' | 'vo-deleted', drop: { vo?: string; patientOf?: string } = {}): Promise<Harness> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width, height } });
  const page: Page = await ctx.newPage();
  await new SaveRefreshPage(api, page).seedSession();
  const writes: string[] = [];
  await ctx.route(`${API_BASE}/**`, async (r) => {
    const q = r.request();
    if (q.method() === 'GET' && /therapist-prescription-groups\?/.test(q.url()) && (drop.vo || drop.patientOf)) {
      const res = await r.fetch(); const body = await res.json();
      for (const root of body.member ?? []) for (const k of ['active', 'others']) if (root[k]) {
        root[k] = root[k].filter((g: any) => !drop.patientOf || ![...(g.prescriptions ?? []), ...(g.completed ?? [])].some((p: any) => p.prescriptionId === drop.patientOf));
        for (const g of root[k]) for (const kk of ['prescriptions', 'completed']) if (g[kk]) g[kk] = g[kk].filter((p: any) => p.prescriptionId !== drop.vo);
      }
      return r.fulfill({ response: res, body: JSON.stringify(body) });
    }
    // check-overlap is a read the form asks before saving; /auth + refresh keep the session.
    if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|check-overlap/.test(q.url())) return r.fallback();
    writes.push(`${q.method()} ${q.url()}`);
    if (mode === 'fake-success' && /activities\/bulk/.test(q.url())) {
      const sent = JSON.parse(q.postData() || '[]');
      const rows = (Array.isArray(sent) ? sent : sent.data ?? []).map((a: any, i: number) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
      return r.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(rows) });
    }
    if (mode === 'fake-success' && /organizer\/bulk/.test(q.url())) return r.fulfill({ status: 200, contentType: 'application/json', body: '{"count":0}' });
    if (mode === 'vo-deleted' && /\/activities/.test(q.url())) return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify(VO_DELETED) });
    return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ 'hydra:description': 'QA: intercepted', violations: [] }) });
  });
  const b = new RunningVosBlock(page);
  await b.open('Karsten Jahns', width, height);
  return { ctx, page, b, doku: new DokuModalPage(page), writes,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

async function select(h: Harness, search: string, vos: string[]) {
  await h.b.search(search);
  for (const vo of vos) {
    const i = (await h.b.rows()).findIndex((r) => r.vo === vo);
    expect(i, `${vo} is on the board`).toBeGreaterThanOrEqual(0);
    await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  }
  await expect(h.page.getByText(new RegExp(`^${vos.length} ausgewählt$`))).toBeVisible({ timeout: 15_000 });
}
/** Formik re-initialises once its data lands and wipes earlier input (#3996), so let it settle. */
async function openSettled(h: Harness) { await h.doku.open(); await h.doku.noteField().waitFor({ timeout: 15_000 }); await h.page.waitForTimeout(3000); }
async function escape(page: Page) { await page.keyboard.press('Escape'); await page.waitForTimeout(1200); }
/** The question can stay mounted HIDDEN after "Weiter bearbeiten", so only a visible copy counts. */
const question = (page: Page) => page.getByText(QUESTION, { exact: true }).filter({ visible: true });
const optionList = (page: Page) => page.getByPlaceholder('Heilmittel suchen', { exact: true });

/** Label / hint / field boxes of each Heilmittel field that carries a "Zuletzt:" hint. */
async function hintLayout(page: Page) {
  return page.getByTestId('modal-surface').first().evaluate((m) => {
    const all = [...m.querySelectorAll('*')] as HTMLElement[];
    const box = (e: Element) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
    return all.filter((e) => e.children.length === 0 && /^Zuletzt: /.test(e.textContent || '')).map((hint) => {
      const hb = box(hint);
      const label = all.filter((e) => /^Heilmittel( \d)?\s*\*?$/.test((e.textContent || '').trim()) && e.querySelector('span'))
        .map((e) => ({ text: (e.textContent || '').trim(), ...box(e) })).filter((l) => Math.abs(l.x - hb.x) < 20 && l.bottom <= hb.top + 2)
        .sort((a, z) => z.top - a.top)[0];
      const field = all.filter((e) => e.children.length === 0 && /^(Heilmittel suchen|[A-Z][A-Z0-9-]*-BV)$/.test((e.textContent || '').trim()))
        .map((e) => ({ text: (e.textContent || '').trim(), ...box(e) })).filter((f) => f.x - hb.x < 60 && f.x >= hb.x - 5 && f.top >= hb.bottom - 2)
        .sort((a, z) => a.top - z.top)[0];
      return { hint: (hint.textContent || '').trim(), hb, label, field };
    });
  });
}

async function activitiesToday(api: APIRequestContext, token: string): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  const q = Object.values(FIXTURE_IDS).map((id) => `prescription[]=${id}`).join('&');
  const res = await api.get(`${API_BASE}/activities?${q}&date=${today}&itemsPerPage=200`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 });
  expect(res.ok(), `activities read ${res.status()}`).toBeTruthy();
  const body = await res.json();
  return (body.member ?? body['hydra:member'] ?? []).filter((a: any) => String(a.date ?? '').startsWith(today)).length;
}

test.describe('#3959 Doku form: Escape, hint line, German toast, Warteschlange entry, Hinweise total', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let token = ''; let before = 0;
  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    const res = await api.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 120_000 });
    token = (await res.json()).token;
    before = await activitiesToday(api, token);
  });
  test.afterEach(async () => {
    expect(await activitiesToday(api, token), 'LEAK GUARD: no session was created on the fixtures today').toBe(before);
  });
  test.afterAll(async () => { await api?.dispose(); });

  test('AC1 — Escape with typed input: an open Heilmittel list closes first, then the form asks; one VO and two', {
    tag: ['@SuperAdmin', '@DokuFormTexts3959', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(420_000);
    const h = await setup(browser, api, 1280, 900, 'refuse');
    try {
      // One VO, list closed → asks.
      await select(h, '99641-1', ['99641-1']);
      await openSettled(h);
      await h.doku.noteField().fill('ft3959 web', { timeout: 10_000 });
      await escape(h.page);
      await expect(question(h.page).first(), 'list closed: Escape asks').toBeVisible({ timeout: 10_000 });
      await h.page.getByText('Weiter bearbeiten', { exact: true }).filter({ visible: true }).click({ timeout: 10_000 });
      await expect(h.doku.noteField()).toHaveValue('ft3959 web');
      // One VO, list open → the list closes only; the second Escape asks.
      await h.doku.modal().getByText('Heilmittel suchen').first().click({ timeout: 10_000 });
      await expect(optionList(h.page), 'the Heilmittel list opened').toBeVisible({ timeout: 10_000 });
      await h.page.waitForTimeout(1000); // let the list finish opening — see the fast-press case below
      await escape(h.page);
      await expect(optionList(h.page), 'first Escape closes the list').toBeHidden({ timeout: 10_000 });
      await expect(question(h.page), 'and asks nothing').toHaveCount(0);
      await expect(h.doku.modal()).toBeVisible();
      await expect(h.doku.noteField()).toHaveValue('ft3959 web');
      await escape(h.page);
      await expect(question(h.page).first(), 'second Escape asks').toBeVisible({ timeout: 10_000 });
      // Fast press: Escape within ~0.1 s of the list appearing (while it still fades in) closes the list AND
      // asks at once. AC1 row 2 allows "asks before closing the form", and the note survives — recorded.
      await h.page.getByText('Weiter bearbeiten', { exact: true }).filter({ visible: true }).click({ timeout: 10_000 });
      await expect(question(h.page)).toHaveCount(0, { timeout: 10_000 });
      await h.doku.modal().getByText('Heilmittel suchen').first().click({ timeout: 10_000 });
      await expect(optionList(h.page)).toBeVisible({ timeout: 10_000 });
      await escape(h.page);
      await expect(optionList(h.page), 'fast press: the list is closed').toBeHidden({ timeout: 10_000 });
      await expect(h.doku.modal(), 'fast press: the form stays').toBeVisible();
      await expect(h.doku.noteField(), 'fast press: the note stays').toHaveValue('ft3959 web');
      console.log(`[#3959 AC1] fast press (no pause after the list appears): question shown = ${await question(h.page).count() > 0}`);
      if (!(await question(h.page).count())) await escape(h.page);
      await expect(question(h.page).first()).toBeVisible({ timeout: 10_000 });
      await h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).click({ timeout: 10_000 });
      await expect(h.doku.modal()).toBeHidden({ timeout: 10_000 });
      console.log('[#3959 AC1] 99641-1: list closed → asks; list open → 1st Escape closes the list (note kept), 2nd asks; Verwerfen closes');
      await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 10_000 }).catch(() => {});

      // Two VOs ("Doku erfassen (2)"), the list open in Dora's Blanko entry.
      await select(h, 'FT3935P4', ['109300-1', '109303-1']);
      await openSettled(h);
      await expect(h.doku.modal()).toContainText('Doku erfassen (2)');
      await h.doku.expandAllEntries();
      const notes = await h.doku.modal().locator('textarea').count();
      for (let i = 0; i < notes; i++) await h.doku.noteField(i).fill('ft3959 bulk', { timeout: 10_000 });
      await h.doku.modal().getByText('Heilmittel suchen').first().click({ timeout: 10_000 });
      await expect(optionList(h.page)).toBeVisible({ timeout: 10_000 });
      await h.page.waitForTimeout(1000);
      await escape(h.page);
      await expect(optionList(h.page), '(2): first Escape closes the list').toBeHidden({ timeout: 10_000 });
      await expect(question(h.page)).toHaveCount(0);
      await expect(h.doku.noteField(0)).toHaveValue('ft3959 bulk');
      await escape(h.page);
      await expect(question(h.page).first(), '(2): second Escape asks').toBeVisible({ timeout: 10_000 });
      await h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).click({ timeout: 10_000 });
      await expect(h.doku.modal()).toBeHidden({ timeout: 10_000 });
      console.log('[#3959 AC1] Doku erfassen (2) 109300-1 + 109303-1: same — list first, then the question');
      expect(h.writes, 'nothing sent').toEqual([]);
    } finally { await h.close(); }
  });

  for (const [w, hgt] of [[820, 1100], [1920, 1080]] as const) {
    test(`AC2 — the "Zuletzt: … Übernehmen" hint has its own line between label and field at ${w} px`, {
      tag: ['@SuperAdmin', '@DokuFormTexts3959', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(300_000);
      const h = await setup(browser, api, w, hgt, 'refuse');
      try {
        for (const vo of ['109303-1', '99641-1']) {
          await select(h, vo, [vo]);
          await openSettled(h);
          const rows = await hintLayout(h.page);
          console.log(`[#3959 AC2] ${w}px ${vo}: ${JSON.stringify(rows)}`);
          expect(rows.length, `${vo} shows a "Zuletzt:" hint`).toBeGreaterThan(0);
          for (const r of rows) {
            expect(r.hint).toMatch(/^Zuletzt: [A-Z0-9-]+ \(\d\d\.\d\d\.\d{4}\)$/);
            expect(r.label, 'a Heilmittel label above the hint').toBeTruthy();
            expect(r.field, 'the field below the hint').toBeTruthy();
            expect(r.label!.bottom, 'label ends before the hint starts').toBeLessThanOrEqual(r.hb.top + 2);
            expect(r.hb.bottom, 'hint ends before the field starts').toBeLessThanOrEqual(r.field!.top + 2);
          }
          await expect(h.doku.modal().getByText('Übernehmen', { exact: true }).first()).toBeVisible();
          await escape(h.page);
          await expect(h.doku.modal(), 'nothing typed: closes at once').toBeHidden({ timeout: 10_000 });
          await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 10_000 }).catch(() => {});
        }
        expect(h.writes).toEqual([]);
      } finally { await h.close(); }
    });
  }

  test('AC3 — the save toast is German with singular/plural, and so is the rejection part (save faked in the browser)', {
    tag: ['@SuperAdmin', '@DokuFormTexts3959', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const h = await setup(browser, api, 1280, 900, 'fake-success');
    const toast = async (search: string, vos: string[], refuse: number[]) => {
      await select(h, search, vos);
      await openSettled(h);
      await h.doku.expandAllEntries();
      const n = await h.doku.modal().locator('textarea').count();
      for (let i = 0; i < n; i++) await h.doku.noteField(i).fill('ft3959 toast', { timeout: 10_000 });
      // Ticking a refusal reveals a signature box beneath it, so tick from the last entry up.
      const boxes = h.doku.modal().locator('[role="checkbox"]');
      for (const i of [...refuse].reverse()) await boxes.nth(i).click({ force: true, timeout: 10_000 });
      await expect(h.doku.saveButton()).toBeEnabled({ timeout: 10_000 });
      await h.doku.saveButton().click({ timeout: 15_000 });
      const t = h.page.getByText(/als behandelt markiert|marked as Treated/).first();
      await expect(t).toBeVisible({ timeout: 15_000 });
      const text = (await t.innerText()).trim();
      await expect(h.doku.modal()).toBeHidden({ timeout: 10_000 });
      await h.page.waitForTimeout(5000);
      await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 5000 }).catch(() => {});
      return text;
    };
    try {
      const got = {
        one: await toast('109302-1', ['109302-1'], []),
        oneRefused: await toast('109302-1', ['109302-1'], [0]),
        two: await toast('FT3935P4', ['109300-1', '109301-1'], []),
        twoOneRefused: await toast('FT3935P4', ['109300-1', '109301-1'], [0]),
        twoBothRefused: await toast('FT3935P4', ['109300-1', '109301-1'], [0, 1]),
      };
      console.log(`[#3959 AC3] ${JSON.stringify(got)}`);
      expect(got).toEqual({
        one: '1 Patient:in als behandelt markiert',
        oneRefused: '1 Patient:in als behandelt markiert, 1 Ablehnung dokumentiert',
        two: '2 Patient:innen als behandelt markiert',
        twoOneRefused: '2 Patient:innen als behandelt markiert, 1 Ablehnung dokumentiert',
        twoBothRefused: '2 Patient:innen als behandelt markiert, 2 Ablehnungen dokumentiert',
      });
      expect(h.writes.every((w) => /activities\/bulk|organizer\/bulk/.test(w)), `only the two faked writes: ${h.writes}`).toBe(true);
    } finally { await h.close(); }
  });

  test('AC4 — a "Nicht gespeichert" entry names patient and VO; with the patient gone, the VO number and the reason', {
    tag: ['@SuperAdmin', '@DokuFormTexts3959', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const drop: { vo?: string; patientOf?: string } = {};
    const h = await setup(browser, api, 1280, 900, 'vo-deleted', drop);
    const panel = async () => {
      await h.page.getByRole('button', { name: /Warteschlange/i }).first().click({ timeout: 20_000 });
      const d = h.page.locator('[role="dialog"]').last();
      await expect(d).toContainText(/NICHT GESPEICHERT|WIRD SYNCHRONISIERT/i, { timeout: 30_000 });
      await h.page.waitForTimeout(1500);
      const text = await d.innerText();
      await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(1000);
      return text;
    };
    const failedEntry = (text: string) => {
      const m = text.match(/NICHT GESPEICHERT \(1\)\n([^\n]+)\nGrund: ([^\n]+)/);
      return m ? { line: m[1].replace(/\s+/g, ' ').trim(), reason: m[2].trim() } : null;
    };
    try {
      await select(h, '1966-32', ['1966-32']);
      await h.ctx.setOffline(true); await h.page.waitForTimeout(2000);
      await openSettled(h);
      await h.doku.noteField().fill('ft3959 offline', { timeout: 10_000 });
      await h.doku.saveButton().click({ timeout: 15_000 });
      await expect(h.page.getByText(/1 Änderung nicht gesendet/).first()).toBeVisible({ timeout: 20_000 });
      const queued = JSON.parse(await h.page.evaluate(() => localStorage.getItem('dataprovider/queue/v1') || '{}'));
      const entry = queued.entries?.[0];
      console.log(`[#3959 AC4] queued offline: ${JSON.stringify({ resource: entry?.resource, meta: entry?.meta, state: entry?.state })}`);
      // #4001: IDs only on disk — the VO number and the patient ID, never a name.
      expect(entry?.meta?.prescriptionNumbers).toEqual(['1966-32']);
      expect(entry?.meta?.patientIds?.length).toBe(1);
      expect(JSON.stringify(entry), 'no patient name is persisted').not.toContain('Konstantin');
      expect(JSON.stringify(entry)).not.toContain('Adam');
      await h.ctx.setOffline(false);

      // Reload with 1966-32 gone from the board (the patient keeps 1966-35); the replay meets the server's refusal.
      await h.page.addInitScript(() => { for (const k of Object.keys(localStorage)) if (/REACT_QUERY_OFFLINE_CACHE/.test(k)) localStorage.removeItem(k); });
      drop.vo = '1966-32';
      await h.b.open('Karsten Jahns', 1280, 900);
      expect(JSON.stringify(h.b.payload), 'the board no longer carries 1966-32').not.toContain('"1966-32"');
      expect(JSON.stringify(h.b.payload), 'but still carries 1966-35').toContain('"1966-35"');
      await expect.poll(async () => /"state":"failed"/.test(await h.page.evaluate(() => localStorage.getItem('dataprovider/queue/v1') || '')), { timeout: 120_000 }).toBe(true);
      const withOther = failedEntry(await panel());
      console.log(`[#3959 AC4] VO gone, patient has another VO: ${JSON.stringify(withOther)}`);
      expect(withOther).toEqual({ line: 'Konstantin Adam · VO 1966-32 · ' + new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' }), reason: 'VO wurde gelöscht' });

      // Reload with the whole patient gone: the VO number and the reason (AC4 as corrected on 13 Oct).
      drop.patientOf = '1966-32';
      await h.b.open('Karsten Jahns', 1280, 900);
      expect(JSON.stringify(h.b.payload)).not.toContain('Konstantin Adam');
      const gone = failedEntry(await panel());
      console.log(`[#3959 AC4] patient gone: ${JSON.stringify(gone)}`);
      expect(gone?.line).toMatch(/^Dokumentation · VO 1966-32 · \d\d\.\d\d\.\d{4}$/);
      expect(gone?.reason).toBe('VO wurde gelöscht');
      expect(h.writes.every((w) => /\/activities/.test(w)), `only the refused replay: ${h.writes}`).toBe(true);
    } finally { await h.close(); }
  });

  test('AC5 — the Hinweise sheet total is "N Hinweise" / "1 Hinweis", never "VOs" (compact sheet, 820 px)', {
    tag: ['@SuperAdmin', '@DokuFormTexts3959', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const h = await setup(browser, api, 820, 1100, 'refuse');
    const sheet = async () => {
      await h.page.getByRole('button', { name: /Hinweise/ }).first().click({ timeout: 20_000 });
      const d = h.page.locator('[role="dialog"]').last();
      await expect(d).toContainText(/Hinweis/, { timeout: 20_000 });
      await h.page.waitForTimeout(1500);
      const lines = (await d.innerText()).split('\n').map((s) => s.trim()).filter(Boolean);
      await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(1000);
      return lines;
    };
    try {
      const all = await sheet();
      console.log(`[#3959 AC5] unfiltered: ${all.slice(0, 2).join(' | ')} … groups ${all.filter((l) => /^\d+ (Patient|VO|Therapieb)/.test(l)).join(' | ')}`);
      expect(all[0]).toBe('Hinweise');
      const total = Number(all[1].match(/^(\d+) Hinweise$/)?.[1]);
      expect(total, `"${all[1]}" is "N Hinweise"`).toBeGreaterThan(1);
      const groupSum = all.map((l) => l.match(/^(\d+) (?:Patient:in(?:nen)? seit|VOs? l(?:ä|a)uf|Therapieberichte? fällig)/)?.[1]).filter(Boolean).map(Number).reduce((a, n) => a + n, 0);
      expect(groupSum, 'the total is the sum of its three groups').toBe(total);
      expect(all[1]).not.toMatch(/VO/);
      await h.b.search('99643-1');
      const one = await sheet();
      console.log(`[#3959 AC5] 99643-1: ${one.slice(0, 4).join(' | ')}`);
      expect(one[1]).toBe('1 Hinweis');
      expect(one).toContain('1 VO läuft in 14 Tagen aus');
      expect(h.writes).toEqual([]);
    } finally { await h.close(); }
  });
});
