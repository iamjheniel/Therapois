import { test, expect, type Page, type BrowserContext, type Request } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_APP, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * PRODUCTION — RC 3.17 #4301 (fix e70ed1f9c): handled conditions are Sentry LOGS, not issues; staging:
 * tests/Staging/SuperAdmin/sa_sentry_handled_conditions_4301.spec.ts (same cases).
 *
 * READ-ONLY, and nothing reaches production Sentry either: every Sentry envelope the browser sends is read and
 * answered 200 IN THE BROWSER (`ctx.route`), so the evidence is what the app WOULD send — each item header names
 * its type (`event` = an issue, `log`, …). Every documentation save is answered in the browser too (the 418 guard
 * of `signedInReadOnly` plus page routes for the save); the overlap check is a read and may reach the server.
 * Board: the suite's production therapist Jhenqa Test (user 198), VO 905302-1, opened by the Super Admin.
 * Note a faked 403 carries Playwright's reason phrase ("Forbidden"); a real HTTP/2 answer reads "HTTP 403".
 */
const VO = '905302-1';
const THERAPIST = 'Jhenqa Test';
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;
const CORS = { 'access-control-allow-origin': PROD_APP, 'access-control-allow-credentials': 'true' };

type Item = { type: string; payload: any };
function parseEnvelope(body: string): Item[] {
  const lines = body.split('\n'); const out: Item[] = [];
  for (let i = 1; i < lines.length; i += 2) {
    try { out.push({ type: JSON.parse(lines[i]).type, payload: lines[i + 1] ? JSON.parse(lines[i + 1]) : null }); } catch { /* binary or partial */ }
  }
  return out;
}
const eventTitle = (e: any) => { const x = e?.exception?.values?.[0]; return x ? `${x.type}: ${x.value}` : String(e?.message ?? ''); };
const logBodies = (items: Item[]) => items.filter((i) => i.type === 'log').flatMap((i) => (i.payload?.items ?? []).map((l: any) => ({ body: l.body, attrs: Object.fromEntries(Object.entries(l.attributes ?? {}).map(([k, v]: any) => [k, v?.value])) })));
const crumbsOf = (e: any) => (Array.isArray(e?.breadcrumbs) ? e.breadcrumbs : e?.breadcrumbs?.values ?? []);

/** Reads and swallows every Sentry envelope of the context: nothing reaches production Sentry. */
async function captureSentry(ctx: BrowserContext, items: Item[]) {
  await ctx.route(ENVELOPE, async (r) => {
    const d = r.request().postData(); if (d) items.push(...parseEnvelope(d));
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

type Overlap = 'real' | 'abort' | { hold: number } | { status: number };
type Bulk = 'ok' | { status: number; body?: any };
type Harness = { ctx: BrowserContext; page: Page; doku: DokuModalPage; b: RunningVosBlock; items: Item[]; sent: string[]; unexpected: () => string[]; close: () => Promise<void> };

let rq: APIRequestContext;
async function setup(browser: any, overlap: () => Overlap, bulk: () => Bulk): Promise<Harness> {
  const items: Item[] = []; const sent: string[] = [];
  const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1280, height: 900, allow: /^POST \/activities\/check-overlap$/, setup: (c) => captureSentry(c, items) });
  await page.route(`${PROD_API}/**`, async (r) => {
    const q = r.request(); const u = q.url();
    if (/check-overlap/.test(u) && q.method() === 'POST') {
      sent.push('check-overlap');
      const o = overlap();
      if (o === 'real') return r.fallback();
      if (o === 'abort') return r.abort('internetdisconnected');
      if ('hold' in o) { await new Promise((z) => setTimeout(z, o.hold)); return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: '[]' }).catch(() => {}); }
      return r.fulfill({ status: o.status, headers: CORS, contentType: 'application/ld+json', body: '{"detail":"QA"}' });
    }
    if (/activities\/bulk/.test(u) && q.method() === 'POST') {
      sent.push('activities/bulk');
      const m = bulk();
      if (m === 'ok') {
        const rows = (JSON.parse(q.postData() || '[]') as any[]).map((a, i) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }));
        return r.fulfill({ status: 201, headers: CORS, contentType: 'application/json', body: JSON.stringify(rows) });
      }
      return r.fulfill({ status: m.status, headers: CORS, contentType: 'application/ld+json', body: JSON.stringify(m.body ?? { detail: `QA simulated ${m.status}` }) });
    }
    if (/organizer\/bulk/.test(u) && q.method() === 'POST') return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: '{"count":0}' });
    return r.fallback(); // everything else: the context's read-only guard
  });
  const b = new RunningVosBlock(page);
  await b.open(THERAPIST);
  return { ctx, page, doku: new DokuModalPage(page), b, items, sent, unexpected,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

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
  for (let k = 0; k < 20; k++) {
    for (const label of ['Trotzdem speichern', 'Bestätigen']) {
      const b = h.page.getByText(label, { exact: true }).filter({ visible: true });
      if (await b.count()) await b.first().click({ timeout: 5_000 }).catch(() => {});
    }
    if (h.sent.includes('activities/bulk')) break;
    await h.page.waitForTimeout(500);
  }
}
async function reset(h: Harness) {
  await h.page.keyboard.press('Escape').catch(() => {});
  await h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).first().click({ timeout: 5_000 }).catch(() => {});
  await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 5_000 }).catch(() => {});
  h.sent.length = 0;
}
const pace = () => new Promise((z) => setTimeout(z, 13_000)); // each context logs in; POST /auth is 5/min

test.describe('PRODUCTION #4301 Sentry: handled conditions are logs, not issues (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  test.beforeAll(async () => { rq = await pwRequest.newContext(); });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC5 — a 422 refusal is a log with codes and no values; 400/404/409 stay issues with the app tag unredacted', {
    tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    let bulk: Bulk = { status: 422, body: { '@type': 'ConstraintViolationList', 'hydra:description': 'prescription: This VO has already reached its maximum number of prescribed treatments (10/10).', violations: [{ propertyPath: 'prescription', message: 'This VO has already reached its maximum number of prescribed treatments (10/10).', code: 'ACTIVITY_MAX_TREATMENTS_REACHED' }] } };
    const h = await setup(browser, () => 'real', () => bulk);
    try {
      await documentOnce(h, 'ft4301 secretnote');
      await h.page.waitForTimeout(20_000); // logs are buffered before they flush
      const logs = logBodies(h.items).filter((l) => /validation/i.test(l.body));
      const events = h.items.filter((i) => i.type === 'event');
      console.log(`  422 → logs ${JSON.stringify(logs)}; events ${events.map((e) => eventTitle(e.payload)).join(' | ') || 'none'}`);
      expect(logs.length, 'one validation log').toBe(1);
      expect(logs[0].attrs.status).toBe(422);
      expect(String(logs[0].attrs.violationCodes)).toContain('ACTIVITY_MAX_TREATMENTS_REACHED');
      expect(JSON.stringify(logs[0]), 'no values in the log').not.toMatch(/secretnote|maximum number|\/prescriptions\//);
      expect(events.filter((e) => /422|Validation|Unprocessable/i.test(JSON.stringify(e.payload))), 'no issue for the 422').toEqual([]);
      for (const status of [400, 404, 409]) {
        await reset(h); bulk = { status, body: { detail: `QA simulated ${status}` } };
        const n = h.items.length;
        await documentOnce(h, `ft4301 ${status}`);
        await h.page.waitForTimeout(15_000);
        const fresh = h.items.slice(n);
        const ev = fresh.filter((i) => i.type === 'event' && i.payload?.tags?.permanentMutationFailure);
        console.log(`  ${status} → events ${ev.map((e) => `${eventTitle(e.payload)} [${e.payload.level}] tag=${e.payload.tags.permanentMutationFailure}`).join(' | ') || 'none'}; validation logs ${logBodies(fresh).filter((l) => /validation/i.test(l.body)).length}`);
        expect(ev.length, `${status} is one issue`).toBe(1);
        expect(String(ev[0].payload.tags.permanentMutationFailure), 'AC5: app tag unredacted').not.toMatch(/REDACTED/);
      }
      expect(h.unexpected(), 'no other write was tried').toEqual([]);
    } finally { await h.close(); }
  });

  test('AC2 — overlap check: no signal → log + save; > 4 s → breadcrumb + save; 500 → a warning issue with the status', {
    tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(720_000);
    await pace();
    let overlap: Overlap = 'abort'; let bulk: Bulk = 'ok';
    const h = await setup(browser, () => overlap, () => bulk);
    try {
      let n = h.items.length;
      await documentOnce(h, 'ft4301 abort');
      await h.page.waitForTimeout(20_000);
      let fresh = h.items.slice(n);
      const noAnswer = logBodies(fresh).filter((l) => /no answer/i.test(l.body));
      console.log(`  abort → save sent ${h.sent.includes('activities/bulk')}; logs ${JSON.stringify(noAnswer.map((l) => l.body))}; events ${fresh.filter((i) => i.type === 'event').length}`);
      expect(h.sent.includes('activities/bulk'), 'the save proceeds').toBe(true);
      expect(noAnswer.length).toBe(1);
      expect(fresh.filter((i) => i.type === 'event')).toEqual([]);

      await reset(h); overlap = { hold: 7000 }; n = h.items.length;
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
      console.log(`  hold 7 s → save ~${(bulkAt / 1000).toFixed(1)} s after the check began; overlap logs ${logBodies(fresh).filter((l) => /overlap/i.test(l.body)).length}; events ${fresh.filter((i) => i.type === 'event').length}`);
      expect(bulkAt, 'the save does not wait for the held check').toBeLessThan(7000);
      expect(logBodies(fresh).filter((l) => /overlap/i.test(l.body))).toEqual([]);
      expect(fresh.filter((i) => i.type === 'event')).toEqual([]);
      // The breadcrumb travels with the next issue: the next save is answered 400.
      await reset(h); overlap = 'real'; bulk = { status: 400 }; n = h.items.length;
      await documentOnce(h, 'ft4301 crumb');
      await h.page.waitForTimeout(15_000);
      const crumbs = h.items.slice(n).filter((i) => i.type === 'event').flatMap((e) => crumbsOf(e.payload)).filter((c: any) => /overlap/i.test(`${c.category} ${c.message}`));
      console.log(`  next issue's breadcrumbs: ${JSON.stringify(crumbs.map((c: any) => ({ category: c.category, level: c.level, message: c.message })))}`);
      expect(crumbs.some((c: any) => /budget/i.test(c.message))).toBe(true);

      await reset(h); overlap = { status: 500 }; bulk = 'ok'; n = h.items.length;
      await documentOnce(h, 'ft4301 ov500');
      await h.page.waitForTimeout(15_000);
      const issues = h.items.slice(n).filter((i) => i.type === 'event').map((e) => `${eventTitle(e.payload)} [${e.payload.level}]`);
      console.log(`  overlap 500 → save sent ${h.sent.includes('activities/bulk')}; events ${issues.join(' | ') || 'none'}`);
      expect(h.sent.includes('activities/bulk')).toBe(true);
      expect(issues.some((t) => t.includes('HTTP 500') && /\[warning\]$/.test(t)), 'a warning issue titled HTTP 500').toBe(true);
      expect(h.unexpected(), 'no other write was tried').toEqual([]);
    } finally { await h.close(); }
  });

  test('AC3 — an error from a browser extension script is dropped; one from the app bundle is sent', {
    tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(240_000);
    await pace();
    const items: Item[] = [];
    const { ctx, page } = await signedInReadOnly(browser, rq, { setup: (c) => captureSentry(c, items) });
    try {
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
      console.log(`  events: ${JSON.stringify(titles)}`);
      expect(titles.filter((t) => /ext/.test(t)), 'no issue from an extension').toEqual([]);
      expect(titles.some((t) => /QA4301 app/.test(t)), 'the app bundle error is an issue').toBe(true);
    } finally { await ctx.close(); }
  });

  for (const mode of ['once', 'always'] as const) {
    test(`AC4/AC5 — a stale chunk 404 (${mode}) reloads once; ${mode === 'once' ? 'one log, no issue' : 'then an issue, no loop'}`, {
      tag: ['@SuperAdmin', '@Sentry4301', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(360_000);
      await pace();
      const items: Item[] = [];
      const seen = new Set<string>(); let armed = false; let target = ''; let hits = 0;
      const { ctx, page } = await signedInReadOnly(browser, rq, { width: 1440, height: 900, setup: async (c) => {
        await captureSentry(c, items);
        await c.route(/app\.therapios\.de\/.*\.js(\?|$)/, async (r) => {
          const u = r.request().url().split('?')[0];
          if (!armed) { seen.add(u); return r.fallback(); }
          if (!target && !seen.has(u)) target = u;
          if (u === target && (mode === 'always' || hits === 0)) { hits++; return r.fulfill({ status: 404, body: 'Not Found' }); }
          return r.fallback();
        });
      } });
      try {
        await page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
        await page.getByText('Therapeuten-Orga', { exact: true }).first().waitFor({ timeout: 120_000 });
        await page.waitForTimeout(5000);
        armed = true;
        let navs = 0;
        page.on('request', (q) => { if (q.isNavigationRequest() && q.resourceType() === 'document' && q.frame() === page.mainFrame()) navs++; });
        await page.getByText('Therapeuten-Orga', { exact: true }).first().click({ timeout: 30_000 });
        await page.waitForTimeout(45_000);
        const ev = items.filter((i) => i.type === 'event');
        const lg = logBodies(items).filter((l) => /stale chunk|new build/i.test(l.body));
        console.log(`  chunk ${target.split('/').pop()} 404×${hits}; reloads ${navs}; logs ${JSON.stringify(lg.map((l) => l.body))}; events ${ev.map((e) => `${eventTitle(e.payload).slice(0, 80)} tags=${JSON.stringify({ o: e.payload.tags?.['event.origin'], e: e.payload.tags?.['event.environment'] })}`).join(' | ') || 'none'}`);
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
