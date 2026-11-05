import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_APP, prodLogin, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * PRODUCTION — RC 3.17 #4302: the invoice check before a documentation save is ONE read for all ticked VOs
 * (`GET /prescriptions?groups[]=prescription:invoice-check&id[]=…`, only each VO's active invoice id + number,
 * scoped like the VO read) and fails open; the persisted React Query cache keeps only queued saves.
 * Staging: tests/Staging/SuperAdmin/sa_save_invoice_check_cache_4302.spec.ts.
 *
 * READ-ONLY. Every documentation save is answered in the browser (faked 201) and the context's 418 guard answers any
 * other write; every Sentry envelope is read and answered in the browser, so nothing reaches production Sentry; a
 * leak guard re-reads the fixtures' sessions and `updatedAt`. Board: the suite's production therapist Jhenqa Test
 * (user 198), VOs 905302-1 and 905302-2, opened as the Super Admin. No running VO on production carries an active
 * invoice (0 of 4,000 Aktiv VOs on 3 Nov), so for the dialog cases the REAL check's answer gets a made-up invoice
 * `QA-R4302` added in the browser; the read itself (shape, scoping) is checked on VOs that do have invoices.
 * Not on production: the validation-page variant of AC6 (opening that page re-runs the checks).
 */
const VOS = [{ vo: '905302-1', id: 30494 }, { vo: '905302-2', id: 30506 }];
const FAKE = 'QA-R4302';
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;
const CHECK = /\/prescriptions\?.*groups(\[\]|%5B%5D)=prescription(:|%3A)invoice-check/;
const CORS = { 'access-control-allow-origin': PROD_APP, 'access-control-allow-credentials': 'true' };
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());

type Item = { type: string; payload: any };
function parseEnvelope(body: string): Item[] {
  const lines = body.split('\n'); const out: Item[] = [];
  for (let i = 1; i < lines.length; i += 2) { try { out.push({ type: JSON.parse(lines[i]).type, payload: lines[i + 1] ? JSON.parse(lines[i + 1]) : null }); } catch { /* partial */ } }
  return out;
}
const logBodies = (items: Item[]) => items.filter((i) => i.type === 'log').flatMap((i) => (i.payload?.items ?? []).map((l: any) => String(l.body)));

type CheckMode = 'fake-invoice' | 'abort' | { hold: number };
type Harness = { ctx: BrowserContext; page: Page; doku: DokuModalPage; b: RunningVosBlock; items: Item[]; sent: string[]; checks: string[]; unexpected: () => string[]; close: () => Promise<void> };

let rq: APIRequestContext;
async function setup(browser: any, check: () => CheckMode): Promise<Harness> {
  const items: Item[] = []; const sent: string[] = []; const checks: string[] = [];
  const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1280, height: 900, allow: /^POST \/activities\/check-overlap$/, setup: (c) => c.route(ENVELOPE, (r) => { const d = r.request().postData(); if (d) items.push(...parseEnvelope(d)); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); }) });
  await page.route(`${PROD_API}/**`, async (r) => {
    const q = r.request(); const u = q.url();
    if (q.method() === 'GET' && CHECK.test(u)) {
      checks.push(decodeURIComponent(u.replace(PROD_API, '')));
      const m = check();
      if (m === 'abort') return r.abort('internetdisconnected');
      if (typeof m === 'object') { await new Promise((z) => setTimeout(z, m.hold)); return r.fallback().catch(() => {}); }
      const res = await r.fetch(); const body = await res.json();
      const rows = body.member ?? body; const first = rows.find((x: any) => x['@id'] === `/prescriptions/${VOS[0].id}`);
      if (first) first.invoice = { '@id': '/invoices/999999', '@type': 'Invoice', id: 999999, invoiceNumber: FAKE };
      return r.fulfill({ response: res, body: JSON.stringify(body) });
    }
    if (q.method() === 'POST' && /activities\/bulk/.test(u)) {
      sent.push('activities/bulk');
      const rows = (JSON.parse(q.postData() || '[]') as any[]).map((a, i) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
      return r.fulfill({ status: 201, headers: CORS, contentType: 'application/json', body: JSON.stringify(rows) });
    }
    if (q.method() === 'POST' && /organizer\/bulk/.test(u)) return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: '{"count":0}' });
    return r.fallback();
  });
  const b = new RunningVosBlock(page);
  await b.open('Jhenqa Test');
  return { ctx, page, doku: new DokuModalPage(page), b, items, sent, checks, unexpected,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}
async function tick(h: Harness, vos: string[]) {
  await h.b.search('905302');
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
async function pressSave(h: Harness, ms = 30_000): Promise<'dialog' | 'saved' | 'nothing'> {
  const before = h.sent.length;
  await saveBtn(h).click({ timeout: 15_000 });
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
    if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
    if (await h.page.getByText('Rechnung vorhanden').filter({ visible: true }).count()) return 'dialog';
    if (h.sent.length > before) return 'saved';
    await h.page.waitForTimeout(250);
  }
  return 'nothing';
}
async function persisted(page: Page) {
  return page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => /REACT_QUERY_OFFLINE_CACHE/.test(x));
    const v = k ? localStorage.getItem(k) ?? '' : '';
    let muts: any[] = []; try { muts = JSON.parse(v)?.clientState?.mutations ?? []; } catch { /* not JSON */ }
    return { size: v.length, mutations: muts.length, states: muts.map((m: any) => `${m.state?.status}${m.state?.isPaused ? '/paused' : ''}${m.state?.context ? '+context' : ''}`), queue: localStorage.getItem('dataprovider/queue/v1') };
  });
}
const pace = () => new Promise((z) => setTimeout(z, 13_000)); // each context logs in; POST /auth is 5/min

test.describe('PRODUCTION #4302 one invoice check, fail-open; the persisted cache keeps only queued saves (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let sa = '';
  const before: Record<number, any> = {};
  const get = async (p: string, t = sa) => { const r = await rq.get(`${PROD_API}${p}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/ld+json' }, timeout: 120_000 }); return { status: r.status(), body: await r.json().catch(() => null) as any }; };
  const footprint = async (id: number) => ({ sessions: (await get(`/activities?prescription=${id}&itemsPerPage=1`)).body?.totalItems, updatedAt: (await get(`/prescriptions/${id}`)).body?.updatedAt });

  test.beforeAll(async () => {
    rq = await pwRequest.newContext(); sa = (await prodLogin(rq)).token;
    for (const v of VOS) before[v.id] = await footprint(v.id);
  });
  test.afterAll(async () => {
    for (const v of VOS) { const now = await footprint(v.id); console.log(`  leak guard ${v.vo}: ${JSON.stringify(before[v.id])} → ${JSON.stringify(now)}`); expect(now, `nothing written to ${v.vo}`).toEqual(before[v.id]); }
    await rq?.dispose();
  });

  test('AC1 — the check read: one request, only the active invoice id + number; a therapist without a care relationship sees nothing', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async () => {
    const inv = (await get('/invoices?status=not_sent&order[createdAt]=desc&itemsPerPage=10')).body.member as any[];
    const invoiced = inv.slice(0, 3).map((i) => ({ vo: idOf(i.prescription), invoice: i.invoiceNumber, invoiceId: i.id }));
    const ids = [...invoiced.map((x) => x.vo), ...VOS.map((v) => v.id)];
    const path = `/prescriptions?page=1&itemsPerPage=${ids.length}&groups[]=prescription:invoice-check&${ids.map((i) => `id[]=${i}`).join('&')}`;
    const r = await get(path);
    const rows = r.body.member as any[];
    console.log(`  SA: ${r.status}, ${rows.length} rows: ${rows.map((x) => `${x['@id']}${x.invoice ? ` → ${x.invoice.invoiceNumber}` : ''} [${Object.keys(x).join(',')}]`).join(' · ')}`);
    expect(rows.map((x) => x['@id']).sort()).toEqual(ids.map((i) => `/prescriptions/${i}`).sort());
    for (const row of rows) {
      const want = invoiced.find((x) => `/prescriptions/${x.vo}` === row['@id']);
      expect(Object.keys(row).sort(), row['@id']).toEqual(want ? ['@id', '@type', 'invoice'] : ['@id', '@type']);
      if (want) {
        expect(Object.keys(row.invoice).filter((k) => !k.startsWith('@')).sort()).toEqual(['id', 'invoiceNumber']);
        expect(row.invoice).toMatchObject({ id: want.invoiceId, invoiceNumber: want.invoice });
      }
    }
    const ther = (await prodLogin(rq, { username: 'jhenqa@therapios.de', password: '12345678' })).token;
    const t = (await get(path, ther)).body.member as any[];
    console.log(`  therapist Jhenqa Test: ${t.length} rows (${t.map((x) => x['@id']).join(', ')})`);
    expect(t.map((x) => x['@id']).sort(), 'only her own VOs, none of the invoiced ones').toEqual(VOS.map((v) => `/prescriptions/${v.id}`).sort());
  });

  test('AC1/AC3/AC4 — "Doku erfassen (2)": one check with both ids, the dialog names the invoice; Abbrechen sends nothing, Bestätigen saves; no mutation persisted', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    await pace();
    const h = await setup(browser, () => 'fake-invoice');
    try {
      await tick(h, VOS.map((v) => v.vo));
      await openAndFill(h, 'qa4302 dialog');
      const c0 = h.checks.length;
      expect(await pressSave(h), 'the invoice dialog shows').toBe('dialog');
      const checks = h.checks.slice(c0);
      console.log(`  checks on save: ${checks.join(' | ')}`);
      expect(checks.length, 'ONE invoice-check request').toBe(1);
      for (const v of VOS) expect(checks[0]).toContain(`id[]=${v.id}`);
      const dialog = await h.page.getByText('Rechnung vorhanden').filter({ visible: true }).first().locator('xpath=ancestor::*[.//*[text()="Abbrechen"]][1]').innerText();
      console.log(`  dialog: ${dialog.replace(/\s+/g, ' ').slice(0, 300)}`);
      expect(dialog).toContain(FAKE);
      await h.page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await h.page.waitForTimeout(3_000);
      expect(h.sent, 'Abbrechen sends no save').toEqual([]);
      await expect(h.doku.modal(), 'the Doku window stays open').toBeVisible();
      expect(await pressSave(h)).toBe('dialog');
      await h.page.getByText('Bestätigen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await expect.poll(() => h.sent.length, { timeout: 30_000, message: 'Bestätigen saves' }).toBe(1);
      await h.page.waitForTimeout(5_000);
      const p = await persisted(h.page);
      console.log(`  persisted cache: ${p.size} chars, mutations ${p.mutations} ${JSON.stringify(p.states)}; writes tried ${h.unexpected().length}`);
      expect(p.mutations, 'no finished mutation persisted').toBe(0);
      expect(h.unexpected()).toEqual([]);
    } finally { await h.close(); }
  });

  for (const mode of ['abort', 'hold'] as const) {
    test(`AC2 — the check ${mode === 'abort' ? 'gets no answer' : 'is held 14 s'}: the save goes without the dialog; a Sentry log, no issue`, {
      tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      await pace();
      const h = await setup(browser, () => (mode === 'abort' ? 'abort' : { hold: 14_000 }));
      try {
        await tick(h, [VOS[0].vo]);
        await openAndFill(h, `qa4302 ${mode}`);
        const t0 = Date.now(); const c0 = h.checks.length;
        const what = await pressSave(h, 25_000);
        const ms = Date.now() - t0;
        console.log(`  ${mode}: ${what} after ${(ms / 1000).toFixed(1)} s; checks ${h.checks.length - c0}`);
        expect(what).toBe('saved');
        expect(h.checks.length - c0).toBe(1);
        if (mode === 'abort') expect(ms).toBeLessThan(6_000); else expect(ms, 'at the app read limit (~8 s)').toBeLessThan(12_000);
        await h.page.waitForTimeout(20_000);
        const logs = logBodies(h.items).filter((l) => /Invoice check/i.test(l));
        const events = h.items.filter((i) => i.type === 'event' && /invoice/i.test(JSON.stringify(i.payload)));
        console.log(`  Sentry logs ${JSON.stringify(logs)}; invoice events ${events.length}`);
        expect(logs[0]).toMatch(/Invoice check failed; saving without the warning/);
        expect(events).toEqual([]);
      } finally { await h.close(); }
    });
  }

  test('AC5/AC4 — a save queued offline is persisted (paused, no list copy) and replayed once on a new page', {
    tag: ['@SuperAdmin', '@InvoiceCheck4302', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    await pace();
    const h = await setup(browser, () => 'fake-invoice');
    try {
      await tick(h, [VOS[1].vo]);
      await openAndFill(h, 'qa4302 offline');
      await h.ctx.setOffline(true);
      await saveBtn(h).click({ timeout: 15_000 });
      await h.page.waitForTimeout(3_000);
      const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
      if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
      await expect.poll(async () => (await persisted(h.page)).queue?.length ?? 0, { timeout: 30_000, message: 'the offline save is queued' }).toBeGreaterThan(10);
      await h.page.waitForTimeout(4_000);
      const q = await persisted(h.page);
      const entries = JSON.parse(q.queue!).entries as any[];
      console.log(`  offline: queue ${entries.map((e) => `${e.resource}/${e.type}:${e.state}`).join(', ')}; RQ mutations ${q.mutations} ${JSON.stringify(q.states)}`);
      expect(entries.length).toBeGreaterThan(0);
      expect(q.states.every((s) => /paused/.test(s) && !/context/.test(s))).toBe(true);
      expect(h.sent).toEqual([]);
      await h.page.close();
      await h.ctx.setOffline(false);
      const p2 = await h.ctx.newPage();
      // The replay page needs the same answers: page routes do not carry over, so answer on the context.
      await h.ctx.route(`${PROD_API}/activities/bulk`, async (r) => {
        h.sent.push('activities/bulk');
        const rows = (JSON.parse(r.request().postData() || '[]') as any[]).map((a, i) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
        return r.fulfill({ status: 201, headers: CORS, contentType: 'application/json', body: JSON.stringify(rows) });
      });
      await h.ctx.route(`${PROD_API}/prescriptions/organizer/bulk`, (r) => r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: '{"count":0}' }));
      await p2.goto('/therapist/', { waitUntil: 'domcontentloaded' });
      await expect.poll(() => h.sent.length, { timeout: 120_000, message: 'the queued save is replayed' }).toBeGreaterThanOrEqual(1);
      await p2.waitForTimeout(15_000);
      const after = await persisted(p2);
      console.log(`  after reopening: saves sent ${h.sent.length}; queue left ${after.queue ? JSON.parse(after.queue).entries.filter((e: any) => e.state !== 'done').length : 0}; RQ mutations ${after.mutations}`);
      expect(h.sent.length, 'replayed exactly once').toBe(1);
      expect(after.queue ? JSON.parse(after.queue).entries.filter((e: any) => e.state !== 'done').length : 0).toBe(0);
      expect(after.mutations).toBe(0);
      await p2.goto('about:blank').catch(() => {});
    } finally { await h.ctx.close().catch(() => {}); }
  });
});
