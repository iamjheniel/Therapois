import { test, expect, type Page, type BrowserContext, type Request } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { FlowBoardsSessionStatePage } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';
import { API_BASE } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4301 (fix e70ed1f9c) — handled conditions stop reaching the RN Sentry project as issues.
 *
 * The evidence is the Sentry ENVELOPES the browser sends (`ingest.*sentry.io/.../envelope/`): each item's
 * header names its type — `event` (an issue), `log`, `transaction`, `client_report`. NOTHING IS WRITTEN:
 * every documentation save and the overlap check are answered in the browser on the context, so no
 * request of the doku form reaches the server; the session fixture's VO is Karsten Jahns' 109300-1.
 * The API answers over HTTP/2, so a real answer has an EMPTY status text; Playwright's `fulfill` always
 * adds the standard reason phrase ("Forbidden"), and the overlap check builds its error from
 * `statusText || 'HTTP <status>'` — so a faked 403 is titled "Forbidden" where a real one reads "HTTP 403".
 * A 500 goes through a path that names the status itself.
 */
const VO = '109300-1';
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;

type Item = { type: string; payload: any };
function parseEnvelope(body: string): Item[] {
  const lines = body.split('\n');
  const out: Item[] = [];
  for (let i = 1; i < lines.length; i += 2) {
    try { const h = JSON.parse(lines[i]); const p = lines[i + 1] ? JSON.parse(lines[i + 1]) : null; out.push({ type: h.type, payload: p }); } catch { /* binary or partial */ }
  }
  return out;
}
const eventTitle = (e: any) => { const x = e?.exception?.values?.[0]; return x ? `${x.type}: ${x.value}` : String(e?.message ?? ''); };
const logBodies = (items: Item[]) => items.filter((i) => i.type === 'log').flatMap((i) => (i.payload?.items ?? []).map((l: any) => ({ body: l.body, attrs: Object.fromEntries(Object.entries(l.attributes ?? {}).map(([k, v]: any) => [k, v?.value])) })));

type Overlap = 'real' | 'abort' | { hold: number } | { status: number };
type Bulk = 'ok' | { status: number; body?: any };

type Harness = { ctx: BrowserContext; page: Page; doku: DokuModalPage; b: RunningVosBlock; items: Item[]; sent: string[]; close: () => Promise<void> };

async function setup(browser: any, request: any, overlap: () => Overlap, bulk: () => Bulk): Promise<Harness> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1280, height: 900 } });
  const page: Page = await ctx.newPage();
  await new SaveRefreshPage(request, page).seedSession();
  const items: Item[] = []; const sent: string[] = [];
  ctx.on('request', (q: Request) => { if (ENVELOPE.test(q.url())) { const d = q.postData(); if (d) items.push(...parseEnvelope(d)); } });
  const cors = { 'access-control-allow-origin': 'https://staging.therapios.de', 'access-control-allow-credentials': 'true' };
  await ctx.route(`${API_BASE}/**`, async (r) => {
    const q = r.request();
    if (q.method() === 'OPTIONS') return r.fallback();
    if (/check-overlap/.test(q.url())) {
      sent.push('check-overlap');
      const o = overlap();
      if (o === 'real') return r.fallback();
      if (o === 'abort') return r.abort('internetdisconnected'); // a read — no write can leak
      if ('hold' in o) { await new Promise((z) => setTimeout(z, o.hold)); return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '[]' }).catch(() => {}); }
      return r.fulfill({ status: o.status, headers: cors, contentType: 'application/ld+json', body: '{"detail":"QA"}' });
    }
    if (q.method() === 'GET' || /\/auth$|token\/refresh|\/search/.test(q.url())) return r.fallback();
    sent.push(`${q.method()} ${q.url().replace(API_BASE, '')}`);
    if (/activities\/bulk/.test(q.url())) {
      const m = bulk();
      if (m === 'ok') {
        const rows = (JSON.parse(q.postData() || '[]') as any[]).map((a, i) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
        return r.fulfill({ status: 201, headers: cors, contentType: 'application/json', body: JSON.stringify(rows) });
      }
      return r.fulfill({ status: m.status, headers: cors, contentType: 'application/ld+json', body: JSON.stringify(m.body ?? { detail: `QA simulated ${m.status}` }) });
    }
    if (/organizer\/bulk/.test(q.url())) return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"count":0}' });
    return r.fulfill({ status: 422, headers: cors, contentType: 'application/ld+json', body: '{"violations":[]}' });
  });
  const b = new RunningVosBlock(page);
  await b.open('Karsten Jahns');
  return { ctx, page, doku: new DokuModalPage(page), b, items, sent,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

/** Ticks the VO, opens "Doku erfassen", types a note and presses Speichern (and "Trotzdem speichern" if asked). */
async function documentOnce(h: Harness, note: string) {
  await h.b.search(VO);
  const i = (await h.b.rows()).findIndex((r) => r.vo === VO);
  expect(i, `${VO} on the board`).toBeGreaterThanOrEqual(0);
  await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  await h.doku.open();
  await h.doku.noteField().waitFor({ timeout: 15_000 });
  await h.page.waitForTimeout(3000); // Formik re-initialises once its data lands (#3996)
  await h.doku.noteField().fill(note, { timeout: 10_000 });
  await h.page.getByTestId('modal-surface').first().getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
  const t0 = Date.now();
  for (let k = 0; k < 20; k++) {
    const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
    if (await again.count()) { await again.first().click({ timeout: 5_000 }); }
    if (h.sent.some((s) => /activities\/bulk/.test(s))) break;
    await h.page.waitForTimeout(500);
  }
  return Date.now() - t0;
}

test.describe('#4301 Sentry: handled conditions are logs, not issues', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 — a 422 refusal is a log with codes and no values; 400/404/409 stay issues', {
    tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    let bulk: Bulk = { status: 422, body: { '@type': 'ConstraintViolationList', 'hydra:description': 'prescription: This VO has already reached its maximum number of prescribed treatments (1/1).', violations: [{ propertyPath: 'prescription', message: 'This VO has already reached its maximum number of prescribed treatments (1/1).', code: 'ACTIVITY_MAX_TREATMENTS_REACHED' }] } };
    const h = await setup(browser, request, () => 'real', () => bulk);
    try {
      const note = 'ft4301 secretnote';
      await documentOnce(h, note);
      await h.page.waitForTimeout(20_000); // logs are buffered before they flush
      const logs = logBodies(h.items).filter((l) => /validation/i.test(l.body));
      const events = h.items.filter((i) => i.type === 'event');
      console.log(`[#4301 AC1] 422 → logs ${JSON.stringify(logs)}; events ${events.map((e) => eventTitle(e.payload)).join(' | ') || 'none'}`);
      expect(logs.length, 'one validation log').toBe(1);
      expect(logs[0].attrs.status).toBe(422);
      expect(String(logs[0].attrs.violationCodes)).toContain('ACTIVITY_MAX_TREATMENTS_REACHED');
      expect(JSON.stringify(logs[0]), 'no values in the log').not.toMatch(/secretnote|maximum number|\/prescriptions\//);
      expect(events.filter((e) => /422|Validation|Unprocessable/i.test(JSON.stringify(e.payload))), 'no issue for the 422').toEqual([]);

      for (const status of [400, 404, 409]) {
        await h.page.keyboard.press('Escape').catch(() => {});
        await h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).first().click({ timeout: 5_000 }).catch(() => {});
        await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 5_000 }).catch(() => {});
        bulk = { status, body: { detail: `QA simulated ${status}` } };
        const before = h.items.length;
        await documentOnce(h, `ft4301 ${status}`);
        await h.page.waitForTimeout(15_000);
        const fresh = h.items.slice(before);
        const ev = fresh.filter((i) => i.type === 'event' && i.payload?.tags?.permanentMutationFailure);
        const lg = logBodies(fresh).filter((l) => /validation/i.test(l.body));
        console.log(`[#4301 AC1] ${status} → events ${ev.map((e) => `${eventTitle(e.payload)} [${e.payload.level}] tag=${e.payload.tags.permanentMutationFailure}`).join(' | ') || 'none'}; validation logs ${lg.length}`);
        expect(ev.length, `${status} is one issue`).toBe(1);
        expect(lg.length).toBe(0);
        expect(String(ev[0].payload.tags.permanentMutationFailure), 'AC5: app tag unredacted').not.toMatch(/REDACTED/);
      }
      expect(h.sent.filter((s) => !/activities\/bulk|check-overlap/.test(s)), 'only the answered save was sent').toEqual([]);
    } finally { await h.close(); }
  });

  test('AC2 — overlap check: no signal → log + save; > 4 s → breadcrumb only + save; 500/403 → issue with status', {
    tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(720_000);
    let overlap: Overlap = 'abort'; let bulk: Bulk = 'ok';
    const h = await setup(browser, request, () => overlap, () => bulk);
    const reset = async () => {
      await h.page.keyboard.press('Escape').catch(() => {});
      await h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).first().click({ timeout: 5_000 }).catch(() => {});
      await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 5_000 }).catch(() => {});
      h.sent.length = 0;
    };
    try {
      // No signal.
      let n = h.items.length;
      await documentOnce(h, 'ft4301 abort');
      await h.page.waitForTimeout(20_000);
      let fresh = h.items.slice(n);
      const noAnswer = logBodies(fresh).filter((l) => /no answer/i.test(l.body));
      console.log(`[#4301 AC2] abort → save sent ${h.sent.some((s) => /bulk/.test(s))}; logs ${JSON.stringify(noAnswer.map((l) => l.body))}; events ${fresh.filter((i) => i.type === 'event').length}`);
      expect(h.sent.some((s) => /activities\/bulk/.test(s)), 'the save proceeds').toBeTruthy();
      expect(noAnswer.length).toBe(1);
      expect(fresh.filter((i) => i.type === 'event')).toEqual([]);

      // Held 7 s: released at the 4 s budget, breadcrumb only. A breadcrumb travels with a later event,
      // so the next save on the same page is answered 400 and that issue's breadcrumbs are read.
      await reset(); overlap = { hold: 7000 }; n = h.items.length;
      let ovAt = 0; let bulkAt = 0;
      const onReq = (q: Request) => {
        if (/check-overlap/.test(q.url()) && q.method() === 'POST' && !ovAt) ovAt = Date.now();
        if (/activities\/bulk/.test(q.url()) && q.method() === 'POST' && !bulkAt && ovAt) bulkAt = Date.now() - ovAt;
      };
      h.ctx.on('request', onReq);
      await documentOnce(h, 'ft4301 hold');
      await expect.poll(() => bulkAt, { timeout: 15_000 }).toBeGreaterThan(0);
      h.ctx.off('request', onReq);
      await h.page.waitForTimeout(20_000);
      fresh = h.items.slice(n);
      console.log(`[#4301 AC2] hold 7 s → save request ~${(bulkAt / 1000).toFixed(1)} s after the overlap check began; logs ${JSON.stringify(logBodies(fresh).map((l) => l.body))}; events ${fresh.filter((i) => i.type === 'event').length}`);
      expect(logBodies(fresh).filter((l) => /overlap/i.test(l.body))).toEqual([]);
      expect(fresh.filter((i) => i.type === 'event')).toEqual([]);
      await reset(); overlap = 'real'; bulk = { status: 400 }; n = h.items.length;
      await documentOnce(h, 'ft4301 crumb');
      await h.page.waitForTimeout(15_000);
      const ev = h.items.slice(n).filter((i) => i.type === 'event');
      const all = ev.flatMap((e) => (Array.isArray(e.payload?.breadcrumbs) ? e.payload.breadcrumbs : e.payload?.breadcrumbs?.values ?? []));
      console.log(`[#4301 AC2] next save → ${ev.length} event(s) ${ev.map((e) => eventTitle(e.payload)).join(' | ')}; breadcrumb categories ${JSON.stringify([...new Set(all.map((c: any) => c.category))])}`);
      const crumbs = ev.flatMap((e) => (Array.isArray(e.payload?.breadcrumbs) ? e.payload.breadcrumbs : e.payload?.breadcrumbs?.values ?? [])).filter((c: any) => /overlap/i.test(`${c.category} ${c.message}`));
      console.log(`[#4301 AC2] breadcrumb on the next issue: ${JSON.stringify(crumbs.map((c: any) => ({ category: c.category, level: c.level, message: c.message })))}`);
      expect(crumbs.some((c: any) => /budget/i.test(c.message))).toBeTruthy();

      // Answered 500 / 403 → an issue titled with the status, save proceeds.
      for (const status of [500, 403]) {
        await reset(); overlap = { status }; bulk = 'ok'; n = h.items.length;
        await documentOnce(h, `ft4301 ov${status}`);
        await h.page.waitForTimeout(15_000);
        fresh = h.items.slice(n);
        const issues = fresh.filter((i) => i.type === 'event').map((e) => `${eventTitle(e.payload)} [${e.payload.level}]`);
        console.log(`[#4301 AC2] overlap ${status} → save sent ${h.sent.some((s) => /bulk/.test(s))}; events ${issues.join(' | ') || 'none'}`);
        expect(h.sent.some((s) => /activities\/bulk/.test(s))).toBeTruthy();
        // A faked 403 carries Playwright's reason phrase; a real HTTP/2 answer has none and reads "HTTP 403".
        const phrase = status === 403 ? 'Forbidden' : `HTTP ${status}`;
        expect(issues.some((t) => t.includes(`HTTP ${status}`) || t.includes(phrase)), `issue titled with ${status}`).toBeTruthy();
        expect(issues.every((t) => /\[warning\]$/.test(t)), 'warning level').toBeTruthy();
      }
    } finally { await h.close(); }
  });

  test('AC3 — an error thrown from a browser extension script is dropped; one from the app bundle is sent', {
    tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(240_000);
    const items: Item[] = [];
    page.on('request', (q) => { if (ENVELOPE.test(q.url())) { const d = q.postData(); if (d) items.push(...parseEnvelope(d)); } });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Admin Board').first()).toBeVisible({ timeout: 120_000 });
    const bundle = await page.evaluate(() => [...document.scripts].map((s) => s.src).find((s) => /entry-.*\.js/.test(s)) ?? '');
    expect(bundle, 'the app bundle URL').toMatch(/entry-/);
    const fire = (url: string, tag: string) => page.evaluate(({ url, tag }) => {
      const e = new Error(`QA4301 ${tag}`);
      e.stack = `Error: QA4301 ${tag}\n    at inpage (${url}:1:1234)\n    at handle (${url}:2:567)`;
      setTimeout(() => { throw e; }, 0);
    }, { url, tag });
    for (const ext of ['chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js', 'moz-extension://abc/inpage.js', 'safari-web-extension://abc/inpage.js']) await fire(ext, `ext ${ext.split(':')[0]}`);
    await fire(bundle, 'app');
    await page.waitForTimeout(15_000);
    const titles = items.filter((i) => i.type === 'event').map((e) => eventTitle(e.payload)).filter((t) => /QA4301/.test(t));
    console.log(`[#4301 AC3] events: ${JSON.stringify(titles)}`);
    expect(titles.filter((t) => /ext/.test(t)), 'no issue from an extension').toEqual([]);
    expect(titles.some((t) => /QA4301 app/.test(t)), 'the app bundle error is an issue').toBeTruthy();
  });

  for (const mode of ['once', 'always'] as const) {
    test(`AC4/AC5 — a stale chunk 404 (${mode}) reloads once; ${mode === 'once' ? 'one log, no issue' : 'then an issue, no loop'}`, {
      tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(360_000);
      const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const items: Item[] = [];
      ctx.on('request', (q) => { if (ENVELOPE.test(q.url())) { const d = q.postData(); if (d) items.push(...parseEnvelope(d)); } });
      try {
        const fb = new FlowBoardsSessionStatePage(page);
        await fb.seedSession();
        const seen = new Set<string>(); let armed = false; let target = ''; let hits = 0;
        await ctx.route(/staging\.therapios\.de\/.*\.js(\?|$)/, async (r) => {
          const u = r.request().url().split('?')[0];
          if (!armed) { seen.add(u); return r.fallback(); }
          if (!target && !seen.has(u)) target = u;
          if (u === target && (mode === 'always' || hits === 0)) { hits++; return r.fulfill({ status: 404, body: 'Not Found' }); }
          return r.fallback();
        });
        await fb.open();
        await page.waitForTimeout(5000);
        armed = true;
        let navs = 0;
        // Real page loads only: framenavigated also fires for the app's in-page route changes.
        page.on('request', (q) => { if (q.isNavigationRequest() && q.resourceType() === 'document' && q.frame() === page.mainFrame()) navs++; });
        await page.getByText('Therapeuten-Orga', { exact: true }).first().click({ timeout: 30_000 });
        await page.waitForTimeout(45_000);
        const ev = items.filter((i) => i.type === 'event');
        const lg = logBodies(items).filter((l) => /stale chunk|new build/i.test(l.body));
        console.log(`[#4301 AC4 ${mode}] chunk ${target.split('/').pop()} 404×${hits}; reloads ${navs}; logs ${JSON.stringify(lg.map((l) => l.body))}; events ${ev.map((e) => `${eventTitle(e.payload).slice(0, 80)} tags=${JSON.stringify({ o: e.payload.tags?.['event.origin'], e: e.payload.tags?.['event.environment'] })}`).join(' | ') || 'none'}`);
        expect(target, 'a lazy chunk was requested on the tab').not.toBe('');
        expect(navs, 'exactly one reload').toBe(1);
        expect(lg.length, 'one log on the reloaded page').toBe(1);
        const chunkEvents = ev.filter((e) => /chunk|Loading module|AsyncRequire/i.test(JSON.stringify(e.payload.exception ?? e.payload.message)));
        if (mode === 'once') expect(chunkEvents, 'no issue').toEqual([]);
        else {
          expect(chunkEvents.length, 'the second failure is an issue').toBeGreaterThanOrEqual(1);
          const tags = chunkEvents[0].payload.tags ?? {};
          expect(String(tags['event.origin'] ?? ''), 'AC5 event.origin unredacted').not.toMatch(/REDACTED|^$/);
          expect(String(tags['event.environment'] ?? ''), 'AC5 event.environment unredacted').not.toMatch(/REDACTED|^$/);
        }
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    });
  }
});
