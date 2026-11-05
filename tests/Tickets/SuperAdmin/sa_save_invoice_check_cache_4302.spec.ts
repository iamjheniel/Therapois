import { test, expect, type Page, type BrowserContext, type Request, type APIRequestContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE, STAGING_CREDENTIALS, seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4302 (Sentry THERAPIOS-REACT-NATIVE-5B / -4T, web).
 *  5B: the "this VO already has an invoice" check (#3587) before a save is now ONE read for all ticked VOs —
 *      `GET /prescriptions?groups[]=prescription:invoice-check&id[]=…` answering only each VO's active invoice
 *      id + number — and a failed / timed-out check lets the save go at once (a Sentry log, not an issue).
 *  4T: the persisted React Query cache (`…REACT_QUERY_OFFLINE_CACHE`) keeps only QUEUED (paused) saves, never
 *      finished ones and never their `onMutate` list copies, so repeated saves do not grow it.
 *
 * Fixtures are the PM's: therapist 508 "FT4302P4 Therapeut" with VOs 96534204-1 (PKV, draft invoice R1126-41),
 * 96534201-1, 96534200-1, 96534200-2 (GKV, no invoice). NOTHING IS WRITTEN: every write the screens send is
 * answered in the browser on the context (a save with a faked 201, a VO PATCH with the VO's own current body),
 * and a leak guard re-reads the VOs' sessions and `updatedAt` at the end. Reads (the invoice check, the overlap
 * check) go to the server unless a test fails them on purpose.
 */
const THERAPIST = 'FT4302P4 Therapeut';
const INVOICED = { vo: '96534204-1', id: 38419, invoice: 'R1126-41', invoiceId: 1034 };
const PLAIN = [{ vo: '96534201-1', id: 38412 }, { vo: '96534200-1', id: 38410 }];
const VALIDATION_VO = { vo: '96534200-2', id: 38411 };
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;
const CHECK = /\/prescriptions\?.*groups(\[\]|%5B%5D)=prescription(:|%3A)invoice-check/;

type Item = { type: string; payload: any };
function parseEnvelope(body: string): Item[] {
  const lines = body.split('\n'); const out: Item[] = [];
  for (let i = 1; i < lines.length; i += 2) { try { out.push({ type: JSON.parse(lines[i]).type, payload: lines[i + 1] ? JSON.parse(lines[i + 1]) : null }); } catch { /* partial */ } }
  return out;
}
const logBodies = (items: Item[]) => items.filter((i) => i.type === 'log').flatMap((i) => (i.payload?.items ?? []).map((l: any) => String(l.body)));

type CheckMode = 'real' | 'abort' | { hold: number };
type Harness = { ctx: BrowserContext; page: Page; doku: DokuModalPage; b: RunningVosBlock; items: Item[]; sent: string[]; checks: string[]; close: () => Promise<void> };

async function setup(browser: any, request: any, check: () => CheckMode): Promise<Harness> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1280, height: 900 } });
  const page: Page = await ctx.newPage();
  await new SaveRefreshPage(request, page).seedSession();
  const items: Item[] = []; const sent: string[] = []; const checks: string[] = [];
  ctx.on('request', (q: Request) => { if (ENVELOPE.test(q.url())) { const d = q.postData(); if (d) items.push(...parseEnvelope(d)); } });
  const cors = { 'access-control-allow-origin': 'https://staging.therapios.de', 'access-control-allow-credentials': 'true' };
  await ctx.route(`${API_BASE}/**`, async (r) => {
    const q = r.request();
    if (q.method() === 'OPTIONS') return r.fallback();
    if (q.method() === 'GET' && CHECK.test(q.url())) {
      checks.push(decodeURIComponent(q.url().replace(API_BASE, '')));
      const m = check();
      if (m === 'real') return r.fallback();
      if (m === 'abort') return r.abort('internetdisconnected'); // a read — nothing can leak
      await new Promise((z) => setTimeout(z, m.hold));
      return r.fallback().catch(() => {});
    }
    if (q.method() === 'GET' || /\/auth$|token\/refresh|\/search|check-overlap|detect-lhb-bvb/.test(q.url())) return r.fallback();
    sent.push(`${q.method()} ${q.url().replace(API_BASE, '')}`);
    if (/activities\/bulk/.test(q.url())) {
      const rows = (JSON.parse(q.postData() || '[]') as any[]).map((a, i) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
      return r.fulfill({ status: 201, headers: cors, contentType: 'application/json', body: JSON.stringify(rows) });
    }
    if (/organizer\/bulk/.test(q.url())) return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"count":0}' });
    return r.fulfill({ status: 422, headers: cors, contentType: 'application/ld+json', body: '{"violations":[]}' });
  });
  const b = new RunningVosBlock(page);
  await b.open(THERAPIST);
  return { ctx, page, doku: new DokuModalPage(page), b, items, sent, checks,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

async function tick(h: Harness, vos: string[]) {
  await h.b.search('9653420');
  for (const vo of vos) {
    const rows = await h.b.rows();
    const i = rows.findIndex((r) => r.vo === vo);
    expect(i, `${vo} on the board (${rows.map((r) => r.vo).join(', ')})`).toBeGreaterThanOrEqual(0);
    await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  }
}
async function openAndFill(h: Harness, note: string) {
  await h.doku.open();
  await h.doku.noteField().waitFor({ timeout: 20_000 });
  await h.page.waitForTimeout(3000); // Formik re-initialises once its data lands (#3996)
  await h.doku.fillNoteForEveryPatient(note);
}
const saveBtn = (h: Harness) => h.page.getByTestId('modal-surface').first().getByText('Speichern', { exact: true }).last();
/** Presses Speichern and answers the frequency warning; resolves to what happened within `ms`. */
async function pressSave(h: Harness, ms = 30_000): Promise<'dialog' | 'saved' | 'nothing'> {
  const before = h.sent.length;
  await saveBtn(h).click({ timeout: 15_000 });
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
    if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
    if (await h.page.getByText('Rechnung vorhanden').filter({ visible: true }).count()) return 'dialog';
    if (h.sent.slice(before).some((s) => /activities\/bulk/.test(s))) return 'saved';
    await h.page.waitForTimeout(250);
  }
  return 'nothing';
}

/** The persisted React Query cache: its size and how many mutations it holds. */
async function persisted(page: Page) {
  return page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => /REACT_QUERY_OFFLINE_CACHE/.test(x));
    const v = k ? localStorage.getItem(k) ?? '' : '';
    let muts: any[] = [];
    try { muts = JSON.parse(v)?.clientState?.mutations ?? []; } catch { /* not JSON */ }
    return { key: k, size: v.length, mutations: muts.length, states: muts.map((m: any) => `${m.state?.status}${m.state?.isPaused ? '/paused' : ''}${m.state?.context ? '+context' : ''}`), queue: localStorage.getItem('dataprovider/queue/v1') };
  });
}

test.describe('#4302 web save: one invoice check, fail-open; the persisted cache keeps only queued saves', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let sa = '';
  const before: Record<number, { sessions: number; updatedAt: string }> = {};
  const auth = async (c: { email: string; password: string }) => (await (await api.post(`${API_BASE}/auth`, { data: { username: c.email, password: c.password }, timeout: 60_000 })).json()).token as string;
  const get = async (path: string, token = sa) => { const r = await api.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }); return { status: r.status(), body: await r.json().catch(() => null) as any }; };
  const footprint = async (id: number) => ({ sessions: (await get(`/activities?prescription=${id}&itemsPerPage=1`)).body?.totalItems ?? -1, updatedAt: (await get(`/prescriptions/${id}`)).body?.updatedAt });
  const ALL = [INVOICED.id, ...PLAIN.map((p) => p.id), VALIDATION_VO.id];

  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    sa = await auth(STAGING_CREDENTIALS.superadmin);
    for (const id of ALL) before[id] = await footprint(id);
    console.log(`  footprint before: ${JSON.stringify(before)}`);
  });
  test.afterAll(async () => {
    for (const id of ALL) {
      const now = await footprint(id);
      console.log(`  leak guard ${id}: ${JSON.stringify(before[id])} → ${JSON.stringify(now)}`);
      expect(now, `nothing was written to VO ${id}`).toEqual(before[id]);
    }
    await api?.dispose();
  });

  test('AC1 — the invoice check read: one request answers every VO with only its active invoice id + number; scoped like the VO read', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async () => {
    const ids = [INVOICED.id, ...PLAIN.map((p) => p.id)];
    const path = `/prescriptions?page=1&itemsPerPage=${ids.length}&groups[]=prescription:invoice-check&${ids.map((i) => `id[]=${i}`).join('&')}`;
    const r = await get(path);
    console.log(`  SA ${path} → ${r.status} ${JSON.stringify(r.body?.member)}`);
    expect(r.status).toBe(200);
    const rows = r.body.member as any[];
    expect(rows.map((x) => x['@id']).sort()).toEqual(ids.map((i) => `/prescriptions/${i}`).sort());
    for (const row of rows) {
      const isInv = row['@id'] === `/prescriptions/${INVOICED.id}`;
      expect(Object.keys(row).sort(), `${row['@id']}: only its id and the invoice`).toEqual(isInv ? ['@id', '@type', 'invoice'] : ['@id', '@type']);
      if (isInv) {
        expect(Object.keys(row.invoice).filter((k) => !k.startsWith('@')).sort()).toEqual(['id', 'invoiceNumber']);
        expect(row.invoice).toMatchObject({ id: INVOICED.invoiceId, invoiceNumber: INVOICED.invoice });
      }
    }
    // A therapist with no care relationship to these patients (the suite's Jhenqa Test) sees nothing — as on the plain read.
    const ther = await auth(STAGING_CREDENTIALS.therapist);
    const t = await get(path, ther);
    const plain = await get(`/prescriptions?${ids.map((i) => `id[]=${i}`).join('&')}`, ther);
    console.log(`  therapist (no relation): invoice check ${t.status} ${t.body?.member?.length} rows · plain read ${plain.status} ${plain.body?.member?.length} rows`);
    expect(t.status).toBe(200);
    expect(t.body.member).toEqual([]);
    expect(plain.body.member).toEqual([]);
  });

  test('AC1/AC3/AC4 — "Doku erfassen" for 3 VOs: ONE check with all three ids, the dialog names R1126-41; Abbrechen sends nothing, Bestätigen saves; no mutation persisted', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const h = await setup(browser, request, () => 'real');
    try {
      await tick(h, [INVOICED.vo, ...PLAIN.map((p) => p.vo)]);
      await openAndFill(h, 'qa4302 dialog');
      const c0 = h.checks.length;
      expect(await pressSave(h), 'the invoice dialog shows').toBe('dialog');
      const checks = h.checks.slice(c0);
      console.log(`  checks on save: ${checks.join(' | ')}`);
      expect(checks.length, 'ONE invoice-check request').toBe(1);
      for (const id of [INVOICED.id, ...PLAIN.map((p) => p.id)]) expect(checks[0]).toContain(`id[]=${id}`);
      const dialog = await h.page.getByText('Rechnung vorhanden').filter({ visible: true }).first().locator('xpath=ancestor::*[.//*[text()="Abbrechen"]][1]').innerText();
      console.log(`  dialog: ${dialog.replace(/\s+/g, ' ')}`);
      expect(dialog).toContain(INVOICED.invoice);
      // AC3 cancel: the window stays open, nothing sent.
      await h.page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await h.page.waitForTimeout(3_000);
      expect(h.sent.filter((s) => /activities\/bulk/.test(s)), 'Abbrechen sends no save').toEqual([]);
      await expect(h.doku.modal(), 'the Doku window stays open').toBeVisible();
      // AC3 confirm: the save goes out (answered in the browser).
      expect(await pressSave(h)).toBe('dialog');
      await h.page.getByText('Bestätigen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await expect.poll(() => h.sent.filter((s) => /activities\/bulk/.test(s)).length, { timeout: 30_000, message: 'Bestätigen saves' }).toBe(1);
      await h.page.waitForTimeout(5_000);
      // AC4: nothing finished is persisted, and no list copy.
      const p = await persisted(h.page);
      console.log(`  persisted cache ${p.key}: ${p.size} chars, mutations ${p.mutations} ${JSON.stringify(p.states)}`);
      expect(p.mutations, 'no finished mutation in the persisted cache').toBe(0);
    } finally { await h.close(); }
  });

  for (const mode of ['abort', 'hold'] as const) {
    test(`AC2 — the invoice check ${mode === 'abort' ? 'gets no answer' : 'is held 14 s'}: the save goes without the dialog, a Sentry log and no issue`, {
      tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
    }, async ({ browser, request }) => {
      test.setTimeout(600_000);
      const h = await setup(browser, request, () => (mode === 'abort' ? 'abort' : { hold: 14_000 }));
      try {
        await tick(h, [INVOICED.vo]);
        await openAndFill(h, `qa4302 ${mode}`);
        const t0 = Date.now(); const c0 = h.checks.length;
        const what = await pressSave(h, 25_000);
        const ms = Date.now() - t0;
        console.log(`  ${mode}: ${what} after ${(ms / 1000).toFixed(1)} s; checks ${h.checks.length - c0}`);
        expect(what, 'the save went out without the dialog').toBe('saved');
        expect(h.checks.length - c0).toBe(1);
        if (mode === 'abort') expect(ms).toBeLessThan(6_000); else expect(ms, 'at the app read limit (~8 s), not the 14 s').toBeLessThan(12_000);
        await h.page.waitForTimeout(20_000); // logs are buffered before they flush
        const logs = logBodies(h.items).filter((l) => /Invoice check/i.test(l));
        const events = h.items.filter((i) => i.type === 'event' && /invoice/i.test(JSON.stringify(i.payload)));
        console.log(`  Sentry logs ${JSON.stringify(logs)}; invoice events ${events.length}`);
        expect(logs.length, 'one Sentry log').toBeGreaterThanOrEqual(1);
        expect(logs[0]).toMatch(/Invoice check failed; saving without the warning/);
        expect(events, 'no Sentry issue').toEqual([]);
      } finally { await h.close(); }
    });
  }

  test('AC6/AC4 — validation page: four Gesellschaft changes do not grow the persisted cache and leave no mutation in it', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const patches: string[] = [];
    const cors = { 'access-control-allow-origin': 'https://staging.therapios.de', 'access-control-allow-credentials': 'true' };
    await ctx.route(`${API_BASE}/**`, async (r) => {
      const q = r.request();
      if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|\/search|check-|detect-lhb-bvb|preview/.test(q.url())) return r.fallback();
      patches.push(`${q.method()} ${q.url().replace(API_BASE, '')} ${q.postData()?.slice(0, 120)}`);
      if (q.method() === 'PATCH' && new RegExp(`/prescriptions/${VALIDATION_VO.id}$`).test(q.url())) {
        const cur = await api.get(`${API_BASE}/prescriptions/${VALIDATION_VO.id}`, { headers: { Authorization: `Bearer ${sa}`, Accept: 'application/ld+json' } });
        return r.fulfill({ status: 200, headers: cors, contentType: 'application/ld+json', body: await cur.text() });
      }
      return r.fulfill({ status: 422, headers: cors, contentType: 'application/ld+json', body: '{"violations":[]}' });
    });
    try {
      const auth = await page.request.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } });
      await seedRefreshToken(page, (await auth.json()).refresh_token, { once: true });
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Admin Board').first()).toBeVisible({ timeout: 120_000 });
      await page.goto(`/billing/validate/${VALIDATION_VO.id}`, { waitUntil: 'domcontentloaded' });
      const field = page.getByText('Gesellschaft', { exact: true }).filter({ visible: true }).first();
      await field.waitFor({ timeout: 120_000 });
      await page.waitForTimeout(5_000);
      const sizes: number[] = []; const muts: number[] = [];
      const start = await persisted(page); sizes.push(start.size); muts.push(start.mutations);
      // The faked save answers with the VO's unchanged body (FT3816), so the screen goes back to FT3816 and
      // every pick of FT3950 is a real change on screen.
      const names = ['FT3950', 'FT3950', 'FT3950', 'FT3950'];
      for (const [k, n] of names.entries()) {
        // The Gesellschaft dropdown sits under its label: open it, pick, confirm "Gesellschaft ändern?".
        const box = await field.boundingBox();
        await page.mouse.click(box!.x + 60, box!.y + box!.height + 20);
        await page.waitForTimeout(1_500);
        const opt = page.getByText(new RegExp(n)).filter({ visible: true }).last();
        await opt.click({ timeout: 20_000 });
        const conf = page.getByText(/Bestätigen|Ändern|Ja/).filter({ visible: true }).last();
        if (await page.getByText('Gesellschaft ändern?').filter({ visible: true }).count().catch(() => 0)) await conf.click({ timeout: 10_000 });
        await expect.poll(() => patches.filter((p) => p.startsWith('PATCH')).length, { timeout: 30_000, message: `the change to ${n} is saved` }).toBe(k + 1);
        await page.waitForTimeout(5_000);
        const p = await persisted(page); sizes.push(p.size); muts.push(p.mutations);
        console.log(`  → ${n}: persisted ${p.size} chars, mutations ${p.mutations} ${JSON.stringify(p.states)}`);
      }
      console.log(`  writes (answered in the browser): ${patches.join(' | ')}`);
      expect(muts.every((m) => m === 0), 'no mutation persisted').toBe(true);
      expect(Math.max(...sizes) - sizes[0], 'the persisted cache does not grow (≤ 2 KB drift)').toBeLessThan(2_000);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC5/AC4 — a save queued offline is persisted (queue only, paused) and replayed once after reopening the page', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(900_000);
    const h = await setup(browser, request, () => 'real');
    try {
      await tick(h, [PLAIN[0].vo]);
      await openAndFill(h, 'qa4302 offline');
      await h.ctx.setOffline(true);
      await saveBtn(h).click({ timeout: 15_000 });
      const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
      await h.page.waitForTimeout(3_000);
      if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
      await expect.poll(async () => (await persisted(h.page)).queue?.length ?? 0, { timeout: 30_000, message: 'the offline save is queued' }).toBeGreaterThan(10);
      await h.page.waitForTimeout(4_000);
      const q = await persisted(h.page);
      const entries = JSON.parse(q.queue!).entries as any[];
      console.log(`  offline: queue ${entries.map((e) => `${e.resource}/${e.type}:${e.state}`).join(', ')}; RQ cache mutations ${q.mutations} ${JSON.stringify(q.states)}`);
      expect(entries.length).toBeGreaterThan(0);
      expect(q.states.every((s) => /paused/.test(s) && !/context/.test(s)), 'only paused mutations, no list copy').toBe(true);
      expect(h.sent.filter((s) => /activities\/bulk/.test(s)), 'nothing sent while offline').toEqual([]);
      // Close the page, go online, open a new page: the save is replayed exactly once (answered in the browser).
      await h.page.close();
      await h.ctx.setOffline(false);
      const p2 = await h.ctx.newPage();
      await p2.goto('/therapist/', { waitUntil: 'domcontentloaded' });
      await expect.poll(() => h.sent.filter((s) => /activities\/bulk/.test(s)).length, { timeout: 120_000, message: 'the queued save is replayed' }).toBeGreaterThanOrEqual(1);
      await p2.waitForTimeout(15_000);
      const bulks = h.sent.filter((s) => /activities\/bulk/.test(s));
      const after = await persisted(p2);
      console.log(`  after reopening: bulk sends ${bulks.length}; queue ${after.queue ? JSON.parse(after.queue).entries.length : 0}; RQ mutations ${after.mutations}`);
      expect(bulks.length, 'replayed exactly once').toBe(1);
      expect(after.queue ? JSON.parse(after.queue).entries.filter((e: any) => e.state !== 'done').length : 0, 'the queue drained').toBe(0);
      expect(after.mutations).toBe(0);
      await p2.goto('about:blank').catch(() => {});
    } finally { await h.ctx.close().catch(() => {}); }
  });
});
