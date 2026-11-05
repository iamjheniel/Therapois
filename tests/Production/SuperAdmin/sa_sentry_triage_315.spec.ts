import { test, expect, type Page } from '../../fixtures/session';

/**
 * RC 3.15 — the 2026-10-01 Sentry triage tickets, verified on PRODUCTION (3.15.0):
 *   #3914 slow VO lists / count fan-outs / per-row queries (commit 0e349765c87)
 *   #3908 Heilmittel add says why it failed; DATEV warning keeps its context (0980fe59cbb)
 *   #3899 activity refusals carry a rule code to Sentry (d2e9511456a)
 *   #3898 AI scans survive a Vertex 429; reprocess always runs (649cf795517)
 *   #3965 an exhausted 429 leaves no stale row in ai_ocr_failed (bcbfaaea2e7)
 *
 * STRICTLY READ-ONLY. Every API call is a GET (plus the POST /auth login that reads need); the
 * screens are opened, searched and clicked through, never saved. In particular the refused
 * `POST /activities/bulk` probe the STAGING #3899 spec uses is NOT made here — on production even a
 * write that must be refused is not ours to send — so #3899's server codes are left to staging, and
 * this file checks the half that is the same build on both: the shipped client digest.
 *
 * What a client cannot reach, and is therefore not asserted: the CloudWatch/Sentry side of #3908 AC4
 * and #3899 AC4/AC5, #3914 AC9, and the 429 itself (#3898 AC1–AC5, #3965 AC1/AC2) — no client can make
 * Vertex refuse. The production-observable consequences ARE asserted: the ai_ocr dead-letter queue is
 * empty and no scan is stuck pending/processing.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const THERAPIST = { username: 'jhenqa@therapios.de', password: '12345678' };

async function login(c: { username: string; password: string }): Promise<string> {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) });
    if (r.status === 200) return (await r.json()).token;
    await new Promise((z) => setTimeout(z, (Number(r.headers.get('retry-after')) || 5) * 1000 + 1000));
  }
  throw new Error(`POST /auth as ${c.username} failed`);
}

/** GET only. Retries a 5xx, which is the server being unhealthy, not an answer. */
async function get(token: string, path: string, accept = 'application/ld+json') {
  for (let i = 0; ; i++) {
    const t0 = Date.now();
    const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept } });
    const ms = Date.now() - t0;
    if (r.status >= 500 && i < 2) { await new Promise((z) => setTimeout(z, 3000)); continue; }
    const text = await r.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, ms, body, bytes: text.length };
  }
}

const qs = (o: Record<string, unknown>) =>
  Object.entries(o).flatMap(([k, v]) => (Array.isArray(v)
    ? v.map((x) => `${encodeURIComponent(k)}[]=${encodeURIComponent(String(x))}`)
    : [`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`])).join('&');

const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** The served entry bundle — the only surface that answers for the frontend (#3705). */
async function bundle(): Promise<string> {
  const html = await (await fetch('https://app.therapios.de/')).text();
  const entry = /\/_expo\/static\/js\/web\/entry-[^"]+\.js/.exec(html)![0];
  return (await fetch(`https://app.therapios.de${entry}`)).text();
}

/** The Validation queue's own base filter (VALIDATION_EXCLUDED_STATUSES + minActivityCount). */
const VALIDATION_BASE = { 'exclude[treatmentStatus]': ['Archiviert', 'Abgerechnet', 'Abgelaufen', 'Sent Back to Therapist'], minActivityCount: 1 };
const INVOICE_BUCKETS = ['not_sent', 'sent', 'overdue', 'sent_to_optica', 'reminded', 'to_send_to_dc', 'sent_to_dc', 'paid', 'on_hold', 'error'];
const COUNT_REQ = /\/prescriptions\/(count|validation-counts|billing-status-counts)|\/invoices\/count/;

/** Records the app's own API requests; fails the test on anything but GET (the read-only guard). */
function captureRequests(page: Page) {
  const urls: string[] = [];
  const writes: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(API)) return;
    // The app's own session refresh is the one POST a signed-in page makes by itself.
    if (r.method() !== 'GET' && !r.url().endsWith('/token/refresh')) writes.push(`${r.method()} ${r.url()}`);
    urls.push(decodeURIComponent(r.url().slice(API.length)));
  });
  return { urls, writes };
}

test.describe('RC 3.15 Sentry triage (#3914 #3908 #3899 #3898 #3965) — production, read-only', () => {
  test.describe.configure({ mode: 'serial' });
  let sa: string;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    sa = await login(SA);
  });

  test('deployment: production serves 3.15.0 and #3914\'s grouped-count routes', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async () => {
    const status = await (await fetch(`${API}/status`)).json();
    console.log(`  /status ${JSON.stringify(status)}`);
    expect(status.version).toMatch(/^3\.(1[5-9]|[2-9]\d)\./);
    for (const p of ['/prescriptions/validation-counts', '/prescriptions/billing-status-counts']) {
      const r = await get(sa, p);
      expect(r.status, `${p} is a deployed route`).toBe(200);
      expect(typeof r.body?.counts?.all, `${p} answers grouped counts`).toBe('number');
    }
    expect((await get(sa, '/zzz-not-a-route')).status, 'control: an unknown route').toBe(404);
  });

  test('#3914 AC2/AC3 — every grouped count equals the per-chip count it replaced (7 filter sets)', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(600_000);
    const total = async (f: Record<string, unknown>) => (await get(sa, `/prescriptions?itemsPerPage=1&${qs(f)}`)).body.totalItems as number;
    const mismatches: string[] = [];
    let compared = 0;

    for (const extra of [{}, { insuranceType: 'private' }, { insuranceType: 'public' }]) {
      const f = { ...VALIDATION_BASE, ...extra };
      const grouped = (await get(sa, `/prescriptions/validation-counts?${qs(f)}`)).body.counts;
      const old = {
        all: await total(f),
        no_status: await total({ ...f, 'exists[validationStatus]': false }),
        for_fixing: await total({ ...f, validationStatus: 'for_fixing' }),
      };
      for (const [k, v] of Object.entries(old)) { compared++; if (grouped[k] !== v) mismatches.push(`validation ${JSON.stringify(extra)} ${k}: ${grouped[k]} vs ${v}`); }
      console.log(`  validation ${JSON.stringify(extra)} → ${JSON.stringify(old)}`);
    }
    for (const key of ['pkvBilling', 'copaymentBilling']) {
      for (const hide of [false, true]) {
        const f: Record<string, unknown> = { [key]: true, ...(hide ? { [`${key}[hideArchived]`]: true } : {}) };
        const grouped = (await get(sa, `/prescriptions/billing-status-counts?${qs(f)}`)).body.counts;
        const old: Record<string, number> = { all: await total(f) };
        for (const s of INVOICE_BUCKETS) old[s] = await total({ ...f, [`${key}[invoiceStatus]`]: s });
        for (const [k, v] of Object.entries(old)) { compared++; if ((grouped[k] ?? 0) !== v) mismatches.push(`${key}${hide ? '+hideArchived' : ''} ${k}: ${grouped[k]} vs ${v}`); }
        console.log(`  ${key}${hide ? ' hideArchived' : ''} → ${JSON.stringify(old)}`);
      }
    }
    console.log(`  compared ${compared} chip values, ${mismatches.length} mismatches`);
    expect(compared).toBeGreaterThan(40);
    expect(mismatches).toEqual([]);
  });

  test('#3914 AC2/AC3 on screen — search ≤2 counts, sub-tab 0, PKV/Copayment load ≤3; nothing but GETs', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    await page.setViewportSize({ width: 1920, height: 1080 });
    const { urls, writes } = captureRequests(page);
    await page.goto('/billing', { waitUntil: 'domcontentloaded' });
    await page.getByText(/^Kein Status( \(\d+\))?$/).first().waitFor({ timeout: 120_000 });
    await page.waitForTimeout(6_000); // let the initial counts land before marking

    // The Validation queue's OWN box — the first "Suchen" field on the page searches invoices.
    const box = page.getByPlaceholder('VO-Nr. oder Patient suchen...').first();
    let mark = urls.length;
    await box.fill('Schmidt');
    await box.press('Enter');
    await page.waitForTimeout(10_000);
    const searchCounts = urls.slice(mark).filter((u) => COUNT_REQ.test(u));
    console.log(`  search → ${searchCounts.length} count request(s): ${searchCounts.map((u) => u.split('?')[0]).join(', ')}`);
    expect(searchCounts.length, 'AC2: one search sends at most two count requests').toBeLessThanOrEqual(2);
    expect(searchCounts.length).toBeGreaterThan(0);

    for (const sub of ['Kein Status', 'Zur Korrektur', 'Alle inkl. Geschlossene', 'Alle']) {
      mark = urls.length;
      await page.getByText(new RegExp(`^${sub}( \\(\\d+\\))?$`)).first().click({ timeout: 20_000 });
      await page.waitForTimeout(5_000);
      const counts = urls.slice(mark).filter((u) => COUNT_REQ.test(u));
      expect(counts, `AC2: switching to "${sub}" sends no count request`).toEqual([]);
    }

    for (const tab of ['PKV-Abrechnung', 'Zuzahlungsverwaltung']) {
      mark = urls.length;
      await page.getByText(new RegExp(`^${tab}( \\(\\d+\\))?$`)).first().click({ timeout: 20_000 });
      await page.waitForTimeout(15_000);
      const counts = urls.slice(mark).filter((u) => COUNT_REQ.test(u));
      console.log(`  ${tab} load → ${counts.length} count request(s): ${counts.map((u) => u.split('?')[0]).join(', ')}`);
      expect(counts.length, `AC3: one ${tab} load sends at most three count requests`).toBeLessThanOrEqual(3);
      expect(counts.some((u) => u.startsWith('/prescriptions/billing-status-counts')), `${tab} uses the grouped endpoint`).toBe(true);
    }
    expect(writes, 'read-only: the screens sent no write').toEqual([]);
  });

  test('#3914 AC5 — the Duplikat worklist loads history for the whole page in ONE request', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1920, height: 1080 });
    const { urls, writes } = captureRequests(page);
    const risks = await get(sa, '/kpis/orga/risks');
    const member = risks.body?.member?.[0] ?? risks.body; // #3774: tiles+rows wrapped in ONE member
    const open = (member?.rows ?? []).filter((r: any) => r.tile === 'duplikatOffen').length;
    test.skip(open === 0, 'no open Duplikat VO on production — nothing for the worklist to load');
    await page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
    await page.getByText('Therapeuten-Orga', { exact: true }).first().click({ timeout: 120_000 });
    await expect.poll(() => urls.filter((u) => u.startsWith('/prescription_logs')).length, { timeout: 120_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(10_000);
    const logs = urls.filter((u) => u.startsWith('/prescription_logs'));
    console.log(`  ${open} open Duplikat row(s); history requests ${logs.length}: ${logs.map((u) => u.slice(0, 160)).join(' | ')}`);
    expect(logs.length, 'one batched history request, not one per row').toBe(1);
    expect(logs[0]).toContain('prescription[]=');
    expect(writes).toEqual([]);
  });

  test('#3914 AC1/AC6 — the named lists answer quickly; /doctors no longer grows per row', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const th = await login(THERAPIST);
    const timed = async (tok: string, path: string) => {
      const ms: number[] = []; let status = 0;
      for (let i = 0; i < 3; i++) { const r = await get(tok, path); ms.push(r.ms); status = r.status; }
      return { status, median: median(ms) };
    };
    const rows: [string, string, string][] = [
      ['therapist', '/v2/prescriptions?itemsPerPage=20&page=1', th],
      ['therapist', '/prescriptions/dashboard-counts', th],
      ['super admin', '/v2/prescriptions?itemsPerPage=30&page=1', sa],
      ['super admin', '/prescriptions/dashboard-counts', sa],
      ['super admin', '/users?itemsPerPage=100', sa],
      ['super admin', '/invoices?itemsPerPage=50', sa],
      ['super admin', '/billing_batches?itemsPerPage=30', sa],
      ['super admin', '/patients?itemsPerPage=10&order[lastName]=asc&deceased=false&groups[]=patient:list', sa],
    ].map(([w, p, t]) => [w, p, t] as [string, string, string]);
    for (const [who, path, tok] of rows) {
      const r = await timed(tok, path);
      console.log(`  ${who.padEnd(11)} ${String(r.median).padStart(5)} ms  ${path}`);
      expect(r.status).toBe(200);
      // AC1's "before" was 1–6 s; a generous ceiling so staging-style variance cannot flake it.
      expect(r.median, `${path} answers within 3 s`).toBeLessThan(3_000);
    }
    const d1 = await timed(sa, '/doctors?itemsPerPage=1');
    const d100 = await timed(sa, '/doctors?itemsPerPage=100');
    console.log(`  /doctors 1 row ${d1.median} ms → 100 rows ${d100.median} ms`);
    expect(d100.median / d1.median, '/doctors cost is flat in page size (no per-row VO count)').toBeLessThan(3);
  });

  test('OBSERVATION — the DEFAULT /patients serialization embeds every VO and scales ~90 ms/row (not on a screen path)', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const small = await get(sa, '/patients?itemsPerPage=10');
    const big = await get(sa, '/patients?itemsPerPage=50');
    const slim = await get(sa, '/patients?itemsPerPage=50&groups[]=patient:list');
    const perRow = Math.round(JSON.stringify(big.body.member[0]).length / 1024);
    console.log(`  default: 10 rows ${small.ms} ms / 50 rows ${big.ms} ms (${Math.round(big.bytes / 1024)} KB, ~${perRow} KB/row, mostly 'prescriptions'); patient:list group: 50 rows ${slim.ms} ms (${Math.round(slim.bytes / 1024)} KB)`);
    // Pinned so a regression of the SCREEN path is visible: Patienten-Management requests the slim group.
    expect(slim.ms).toBeLessThan(3_000);
    expect('prescriptions' in big.body.member[0], 'the default group still embeds the VO list').toBe(true);
  });

  test('#3908 AC1/AC2 — the shipped add guard and the server-reason toast', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async () => {
    const js = await bundle();
    // AC1: the duplicate check runs FIRST and the POST lives in its else branch.
    expect(js).toMatch(/some\(e=>e\.treatment\?\.id===\w+\)\)\w+\(\w+\('vo_validation\.treatment_history\.treatment_already_added'\),'error'\);else try\{/);
    expect(js).toContain('Dieses Heilmittel ist bereits in dieser Behandlung enthalten');
    expect(js).toContain('This Heilmittel is already on this treatment');
    // AC2: the failure toast goes through notifyError, which prefers the server's reason; the old
    // literal "HTTP 422" is gone (only a body-less response still falls back to `HTTP ${status}`).
    expect(js).toMatch(/onError:e=>\{\(0,\w+\.notifyError\)\(\w+,\w+\('vo_validation\.treatment_history\.treatment_add_failed'\),e\)\}/);
    expect(js).toMatch(/violations\?\.\[0\]\?\.message\?\?\w+\.description\?\?\w+\.detail\?\?\w+\['hydra:description'\]/);
    expect(js.split('HTTP 422').length - 1).toBe(0);
  });

  test('#3899 AC2/AC3 — the shipped Sentry digest sends rule codes, never messages, and drops non-identifiers', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly'],
  }, async () => {
    const js = await bundle();
    const m = /e\.violationDigest=function\(n\)\{([\s\S]{0,500}?)\},e\.detailOf/.exec(js);
    expect(m, 'violationDigest is in the production bundle').not.toBeNull();
    const body = m![1];
    expect(body).toContain('violationCodes');
    expect(body).not.toMatch(/\.message|\.value/);
    expect(js).toContain('const o=/^[A-Za-z0-9_-]{1,64}$/');
    // The key must survive the client scrubber, or the codes are redacted before Sentry.
    expect(js).toMatch(/'violationFields','violationCount','violationCodes'/);
    const re = /^[A-Za-z0-9_-]{1,64}$/;
    expect(['ACTIVITY_VO_DELETED', 'ACTIVITY_MAX_TREATMENTS_REACHED'].every((c) => re.test(c))).toBe(true);
    expect(['Anna Müller', 'x'.repeat(65), 'a b'].some((c) => re.test(c))).toBe(false);
  });

  test('#3898/#3965 — the ai_ocr dead-letter queue is empty and no scan is stuck', {
    tag: ['@SuperAdmin', '@SentryTriage315', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(600_000);
    const metrics = await get(sa, '/api/admin/messenger-metrics', 'application/json');
    expect(metrics.status).toBe(200);
    const t = metrics.body.transports;
    console.log(`  messenger: ${Object.entries(t).map(([k, v]: [string, any]) => `${k} depth ${v.depth} / dlq ${v.dlq_depth}${v.last_error_class ? ` (${v.last_error_class})` : ''}`).join('; ')}`);
    expect(t.ai_ocr, 'the ai_ocr transport is reported').toBeTruthy();
    expect(t.ai_ocr.dlq_depth, '#3965: no stale message in ai_ocr_failed').toBe(0);

    // #3898: every recent scan reached a final state — nothing parked in pending/processing.
    const first = await get(sa, '/prescription_images?itemsPerPage=1');
    const pages = Math.ceil(first.body.totalItems / 100);
    const rows: { id: number; st: string; created: string; updated: string }[] = [];
    for (let p = pages; p >= 1 && rows.length < 1500; p--) {
      const b = await get(sa, `/prescription_images?itemsPerPage=100&page=${p}`);
      rows.push(...b.body.member.map((m: any) => ({ id: m.id, st: m.extractionStatus ?? '(none)', created: m.createdAt, updated: m.updatedAt })));
    }
    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.st] = (byStatus[r.st] ?? 0) + 1;
    const stuck = rows.filter((r) => ['pending', 'processing'].includes(r.st) && Date.now() - Date.parse(r.updated) > 3_600_000);
    console.log(`  ${rows.length} newest scans (${rows.at(-1)!.created.slice(0, 10)} → ${rows[0].created.slice(0, 10)}): ${JSON.stringify(byStatus)}; stuck >1h: ${stuck.length}`);
    expect(stuck.map((r) => r.id), 'no scan stuck pending/processing for more than an hour').toEqual([]);
  });
});
