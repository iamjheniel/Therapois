import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4069: the billing searches send the typed text in the request BODY, never in an address
 * (Validierung, Zuzahlungsverwaltung, PKV-Abrechnung, the "Rechnungssuche" dropdown, the GKV-Abrechnung batch window
 * and the unbatched-VO window); results and counts are unchanged. Staging: sa_billing_search_no_url_pii_4069.spec.ts.
 *
 * READ-ONLY: searches only, behind the 418 guard (body searches `POST …/search` are reads). AC1: every request is
 * logged; per term no address holds the term or a word of it (raw / decoded / encoded) and the term travels in a
 * `POST …/search` body. AC2: every captured body is replayed as the old address form (`search[<field>]=<term>`) —
 * same totals and ids. Terms are taken LIVE (a copayment and a PKV invoice: number, VO, patient last name; a linked
 * scan's upload ID; a patient name with an umlaut / hyphen / apostrophe; the newest batch: a VO and its therapist).
 * TERMS ARE NEVER LOGGED — only their kind. The recipient-name half of AC3 rows 2/3 is not driven: the invoice list
 * does not serve the recipient.
 */
type Req = { method: string; url: string; body: string };
type Term = { kind: string; value: string };
const sent: { path: string; query: string; body: any; kind: string }[] = [];
let rq: APIRequestContext; let tok = '';
const g = (p: string, a = 'application/json') => prodGet(rq, tok, p, a);

const arm = (page: Page) => { const log: Req[] = []; page.on('request', (r) => { if (/therapios\.de/.test(r.url())) log.push({ method: r.method(), url: r.url(), body: r.postData() ?? '' }); }); return log; };
function leaks(log: Req[], term: string): number {
  const words = [term, ...term.split(/[\s\-']+/).filter((w) => w.length >= 3)].map((w) => w.toLowerCase());
  return log.filter((r) => { const raw = r.url.toLowerCase(); let dec = raw; try { dec = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* raw */ } return words.some((w) => raw.includes(w) || dec.includes(w) || raw.includes(encodeURIComponent(w).toLowerCase())); }).length;
}
async function check(log: Req[], mark: number, t: Term, label: string) {
  await expect.poll(() => log.slice(mark).filter((r) => r.body.includes(t.value)).length, { timeout: 90_000, message: `${label}: the search for the ${t.kind} went out` }).toBeGreaterThan(0);
  await new Promise((z) => setTimeout(z, 3_000));
  const fresh = log.slice(mark);
  const carriers = fresh.filter((r) => r.body.includes(t.value));
  for (const r of carriers) { const u = new URL(r.url); try { sent.push({ path: u.pathname, query: u.search.slice(1), body: JSON.parse(r.body), kind: t.kind }); } catch { /* not JSON */ } }
  const bad = leaks(fresh, t.value);
  console.log(`  ${label} [${t.kind}]: body of ${[...new Set(carriers.map((r) => `${r.method} ${new URL(r.url).pathname}`))].join(', ')}; requests with it in the address: ${bad}`);
  expect(bad, `${label}: the ${t.kind} in a request address`).toBe(0);
  expect(carriers.every((r) => r.method === 'POST' && /\/search$/.test(new URL(r.url).pathname)), 'only POST …/search routes carry it').toBe(true);
}
async function openBilling(page: Page, tab?: string) {
  await page.goto('/billing', { waitUntil: 'domcontentloaded' });
  await page.getByText(/^PKV-Abrechnung/).first().waitFor({ timeout: 180_000 });
  if (tab) await page.getByText(new RegExp(`^${tab}`)).first().click({ timeout: 60_000 });
  await page.waitForTimeout(4_000);
}
async function typeIn(page: Page, placeholder: string | RegExp, term: string, enter = true) {
  const box = page.getByPlaceholder(placeholder).filter({ visible: true }).last();
  await expect(box).toBeVisible({ timeout: 120_000 });
  await box.fill('');
  if (enter) { await box.fill(term); await box.press('Enter'); } else await box.pressSequentially(term, { delay: 40 });
}
const pace = () => new Promise((z) => setTimeout(z, 13_000));

test.describe('PRODUCTION #4069 billing searches keep typed names out of the request address (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  const T: Record<string, Term[]> = {};
  let batch = '';

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const lastName = async (inv: any) => { const p = inv.prescription?.patient; if (p?.lastName) return p.lastName; if (p?.fullName) return String(p.fullName).trim().split(/\s+/).pop(); return p?.['@id'] || p?.id ? (await g(String(p['@id'] ?? `/patients/${p.id}`))).lastName : ''; };
    const cop = (await g('/invoices?invoiceType=copayment&order[createdAt]=desc&itemsPerPage=50&groups[]=invoice-list:read')).filter((i: any) => i.invoiceNumber && i.prescription?.prescriptionId);
    const pkv = (await g('/invoices?invoiceType=pkv&order[createdAt]=desc&itemsPerPage=50&groups[]=invoice-list:read')).filter((i: any) => i.invoiceNumber && i.prescription?.prescriptionId);
    // A patient name with a special character (AC4), from the invoice patients.
    let special = '';
    for (const i of [...cop, ...pkv]) { const n = await lastName(i); if (/[äöüßÄÖÜ'\-]/.test(n ?? '')) { special = n; break; } }
    const img = (await g('/prescription_images?itemsPerPage=50&order[id]=desc&exists[prescription]=true')).find((i: any) => i.uploadId && i.prescriptionNumber);
    T.validation = [{ kind: 'patient last name', value: await lastName(cop[0]) }, { kind: 'special-character name', value: special }, { kind: 'upload ID', value: img.uploadId }, { kind: 'VO number', value: img.prescriptionNumber }].filter((t) => t.value);
    T.Zuzahlungsverwaltung = [{ kind: 'patient last name', value: await lastName(cop[0]) }, { kind: 'invoice number', value: cop[0].invoiceNumber }, { kind: 'VO number', value: cop[0].prescription.prescriptionId }];
    T['PKV-Abrechnung'] = [{ kind: 'patient last name', value: await lastName(pkv[0]) }, { kind: 'invoice number', value: pkv[0].invoiceNumber }, { kind: 'VO number', value: pkv[0].prescription.prescriptionId }];
    T.invoiceSearch = [{ kind: 'invoice number', value: cop[1].invoiceNumber }, { kind: 'VO number', value: cop[1].prescription.prescriptionId }, { kind: 'patient last name', value: await lastName(cop[1]) }];
    const link = (await g('/prescription_billing_batches?itemsPerPage=1&order[id]=desc'))[0];
    const bId = String(link.billingBatch).match(/billing_batches\/(\d+)/)![1];
    batch = (await g(`/billing_batches?itemsPerPage=50&order[id]=desc`, 'application/ld+json')).member.find((b: any) => String(b.id) === bId)?.batchId ?? '';
    const th = link.prescription?.therapist; const thName = th?.lastName ?? String(th?.fullName ?? '').trim().split(/\s+/).pop() ?? '';
    T.batch = [{ kind: 'VO number', value: link.prescription.prescriptionId }, { kind: 'therapist last name', value: thName }].filter((t) => t.value);
    T.unbatched = [{ kind: 'therapist last name', value: thName }].filter((t) => t.value);
    console.log(`  terms: ${Object.entries(T).map(([k, v]) => `${k} ${v.map((t) => t.kind).join(' / ')}`).join(' · ')}; batch ${batch ? 'found' : 'missing'}`);
    expect(special, 'a patient name with a special character (AC4)').toBeTruthy();
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1 row 1 — Validierung: patient name, special-character name, upload ID and VO number in the body only', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1920, height: 1080 });
    try {
      const log = arm(page);
      for (const t of T.validation) {
        await openBilling(page);
        const mark = log.length;
        await typeIn(page, 'VO-Nr., Patient oder Upload-ID suchen...', t.value);
        await check(log, mark, t, 'Validierung');
        expect(page.url().toLowerCase().includes(t.value.toLowerCase()), 'the page address holds no term').toBe(false);
      }
      expect(unexpected(), 'no write tried').toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  for (const tab of ['Zuzahlungsverwaltung', 'PKV-Abrechnung']) {
    test(`AC1 row ${tab === 'Zuzahlungsverwaltung' ? 2 : 3} — ${tab}: patient name, invoice number and VO number in the body only`, {
      tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(900_000);
      await pace();
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1920, height: 1080 });
      try {
        const log = arm(page);
        for (const t of T[tab]) {
          await openBilling(page, tab);
          const mark = log.length;
          await typeIn(page, 'VO-Nr., Patient, Empfänger oder Rechnungs-Nr. suchen...', t.value);
          await check(log, mark, t, tab);
        }
        expect(unexpected(), 'no write tried').toEqual([]);
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    });
  }

  test('AC1 row 4 — "Rechnungssuche": invoice number, VO number and patient name in the body only, each listing the invoice', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1920, height: 1080 });
    try {
      const log = arm(page);
      const inv = T.invoiceSearch[0].value;
      await openBilling(page);
      for (const t of T.invoiceSearch) {
        const mark = log.length;
        await typeIn(page, /^Suchen$/, t.value, false);
        await check(log, mark, t, 'Rechnungssuche');
        await expect(page.getByText(new RegExp(inv.replace(/-/g, '\\-'))).filter({ visible: true }).first(), `the ${t.kind} lists the invoice`).toBeVisible({ timeout: 60_000 });
      }
      expect(unexpected(), 'no write tried').toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC1 row 5 — GKV-Abrechnung: the newest batch\'s window and the unbatched-VO window', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    test.skip(!batch, 'the newest batch number was not found');
    await pace();
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1920, height: 1080 });
    try {
      const log = arm(page);
      const openRow = async (anchor: RegExp) => {
        await openBilling(page, 'GKV-Abrechnung');
        const row = page.getByText(anchor).filter({ visible: true }).first();
        await expect(row).toBeVisible({ timeout: 120_000 });
        const y = (await row.boundingBox())!.y;
        const views = page.getByText('Ansehen', { exact: true }).filter({ visible: true });
        let best = -1; let dist = 1e9;
        for (let i = 0; i < await views.count(); i++) { const b = await views.nth(i).boundingBox(); if (b && Math.abs(b.y - y) < dist) { dist = Math.abs(b.y - y); best = i; } }
        await views.nth(best).click({ timeout: 30_000 });
        await page.waitForTimeout(5_000);
      };
      // The first batch the GKV list paints (the newest link's batch may sit on a later page).
      await openBilling(page, 'GKV-Abrechnung');
      const first = page.getByText(/^[A-Z]-\d{4}-\d{3}-\d{3}$/).filter({ visible: true }).first();
      await expect(first).toBeVisible({ timeout: 120_000 });
      const shown = (await first.textContent())!.trim();
      console.log(`  batch window: ${shown}`);
      for (const [anchor, terms, label] of [[new RegExp(`^${shown}$`), T.batch, 'batch window'], [/^Unbatched$/, T.unbatched, 'unbatched window']] as const) {
        for (const t of terms) {
          await openRow(anchor);
          const mark = log.length;
          await typeIn(page, /Suchen nach VO Nr|VO Nr, Patient|Suchen\.\.\./, t.value);
          await check(log, mark, t, label);
        }
      }
      expect(unexpected(), 'no write tried').toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 — each search body the screens sent returns exactly what the old address form returned', {
    tag: ['@SuperAdmin', '@BillingSearch4069', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    expect(sent.length, 'searches captured by the AC1 tests').toBeGreaterThan(10);
    const H = { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' };
    const seen = new Set<string>(); let diff = 0; let n = 0;
    const ids = (b: any) => Array.isArray(b?.member) ? b.member.map((x: any) => x.id ?? x['@id']).join(',') : '';
    const strip = (x: any): any => Array.isArray(x) ? x.map(strip) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('@')).map(([k, v]) => [k, strip(v)])) : x;
    const total = (b: any) => b?.totalItems ?? JSON.stringify(strip(b));
    for (const s of sent) {
      const key = `${s.path}?${s.query}|${JSON.stringify(s.body)}`; if (seen.has(key)) continue; seen.add(key);
      const term = s.body.term; const fields: string[] = s.body.fields ?? [];
      if (!term || !fields.length) continue;
      const qs = [s.query, ...fields.map((f) => `search[${f}]=${encodeURIComponent(term)}`)].filter(Boolean).join('&');
      const p = await rq.post(`${PROD_API}${s.path}?${s.query}`, { headers: { ...H, 'Content-Type': 'application/json' }, data: JSON.stringify(s.body), timeout: 300_000 });
      const gg = await rq.get(`${PROD_API}${s.path.replace(/\/search$/, '')}?${qs}`, { headers: H, timeout: 300_000 });
      const pb = await p.json().catch(() => null); const gb = await gg.json().catch(() => null);
      const same = p.status() === 200 && gg.status() === 200 && String(total(pb)) === String(total(gb)) && ids(pb) === ids(gb);
      n++; if (!same) diff++;
      const shown = (x: any) => String(total(x)).split(term).join('<term>').slice(0, 80);
      console.log(`  ${same ? '=' : '≠'} ${s.path} [${s.kind}] [${fields.join(',')}]: POST ${p.status()} ${shown(pb)} | GET ${gg.status()} ${shown(gb)}`);
    }
    expect(n, 'distinct searches replayed').toBeGreaterThan(5);
    expect(diff, 'every search returns the same rows and counts both ways').toBe(0);
  });
});
