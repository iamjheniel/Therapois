import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * RC 3.17 #4169 — each list's `search[...]` accepts only the keys its screens use; any other key (a stored field,
 * a field of a linked record, a key of another record type) is refused with HTTP 400 and no total. The same lists
 * hold on the count routes and on the search routes whose typed text travels in the body (`fields`).
 *
 * READ-ONLY: GET requests, the body-search POSTs (reads), and on-screen searches. FT/QA data only.
 * Before the fix `GET /users?search[password]=$` as a therapist answered 354 of 354 users — a password oracle.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const THERAPIST = { username: 'jhenqa@therapios.de', password: '12345678' };

/** Criterion 1, verbatim; `seed` is a value that must find at least one row, `refuse` stored and linked keys outside the list. */
const TABLE: { route: string; keys: string[]; seed?: [string, string]; refuse: string[]; query?: string }[] = [
  { route: '/users', keys: ['firstName', 'lastName', 'email', 'number', 'fullName'], seed: ['fullName', 'Jhenqa Test'], refuse: ['password', 'mobileNumber', 'totpSecret', 'entity.name', 'assignedToStaff.password'] },
  { route: '/therapist-performance', keys: ['fullName', 'assignedToStaff.fullName'], seed: ['fullName', 'Rosky'], refuse: ['efficiencyPercent', 'firstName', 'assignedToStaff.password'] },
  { route: '/patients', keys: ['fullName', 'patientId', 'mobile', 'phone'], seed: ['patientId', '96530900'], refuse: ['insuranceNumber', 'email', 'insuranceProvider.name', 'elderlyCareHome.name'] },
  { route: '/prescriptions', keys: ['prescriptionId', 'patient.fullName', 'therapist.fullName', 'patient.firstName', 'patient.lastName', 'patient.billingAddress.personName', 'invoices.invoiceNumber', 'prescriptionImages.uploadId'], seed: ['invoices.invoiceNumber', 'R326-90'], refuse: ['diagnosisCode', 'bsnr', 'therapist.password', 'doctor.lastName', 'patient.insuranceNumber'] },
  { route: '/v2/prescriptions', keys: ['prescriptionId', 'patient.fullName', 'therapist.fullName', 'therapist.firstName', 'therapist.lastName', 'doctor.firstName', 'doctor.lastName'], seed: ['prescriptionId', '96530900-1'], refuse: ['diagnosisCode', 'patient.firstName', 'patient.insuranceNumber', 'therapist.password'] },
  { route: '/invoices', keys: ['invoiceNumber', 'prescription.prescriptionId', 'prescription.patient.firstName', 'prescription.patient.lastName', 'prescription.patient.billingAddress.personName', 'prescription.invoices.invoiceNumber'], seed: ['prescription.prescriptionId', '99679-1'], refuse: ['amount', 'status', 'prescription.therapist.password', 'prescription.patient.insuranceNumber'] },
  { route: '/prescription_billing_batches', keys: ['prescription.prescriptionId', 'prescription.patient.firstName', 'prescription.patient.lastName', 'prescription.therapist.firstName', 'prescription.therapist.lastName'], seed: ['prescription.prescriptionId', '99679-1'], refuse: ['status', 'prescription.therapist.password', 'billingBatch.batchNumber', 'prescription.diagnosisCode'] },
  { route: '/doctors', keys: ['fullName', 'doctorId'], seed: ['fullName', 'Anna FT3885'], refuse: ['firstName', 'email', 'practice.name', 'bsnr'] },
  { route: '/v2/practices', keys: ['name', 'practiceId', 'doctors.fullName', 'doctors.doctorId'], seed: ['name', 'FT3885 gemischt'], refuse: ['notes', 'city', 'doctors.email'] },
  { route: '/practices', keys: ['name', 'practiceId'], seed: ['name', 'FT3885 gemischt'], refuse: ['notes', 'city', 'doctors.fullName'] },
  { route: '/elderly_care_homes', keys: ['name', 'echId', 'id'], seed: ['name', 'FT3624'], refuse: ['street', 'email', 'entity.name'] },
  { route: '/icd_codes', keys: ['code', 'description'], seed: ['code', 'M54.5'], refuse: ['diagnosisGroupCode', 'diagnosisGroupName'] },
  { route: '/treatments', keys: ['code'], seed: ['code', 'KMT'], refuse: ['description', 'area'] },
  { route: '/insurance_providers', keys: ['name', 'ik'], seed: ['name', 'Aghanim'], refuse: ['street', 'city'] },
  { route: '/prescription_images', keys: ['uploadId', 'prescriptionNumber', 'createdBy.fullName'], seed: ['uploadId', 'ADM-1363'], refuse: ['filePath', 'createdBy.password', 'prescription.diagnosisCode'] },
  { route: '/prescription_back_images', keys: ['imageId', 'prescription.prescriptionId', 'originalFilename'], refuse: ['filePath', 'prescription.therapist.password'] },
  { route: '/documents', keys: ['documentId', 'createdBy.fullName'], refuse: ['prescriptionId', 'filePath', 'createdBy.password'] },
];

const COUNT_ROUTES: [string, string][] = [
  ['/prescriptions/count', 'prescriptionId'], ['/prescriptions/validation-counts', 'prescriptionId'],
  ['/prescriptions/billing-status-counts?copaymentBilling=true', 'prescriptionId'], ['/prescriptions/dashboard-counts', 'prescriptionId'],
  ['/invoices/count', 'invoiceNumber'], ['/practices/count', 'name'], ['/documents/count', 'documentId'],
  ['/prescription_images/count', 'uploadId'], ['/prescription_back_images/count', 'imageId'],
];

let rq: APIRequestContext;
const tokens: Record<string, string> = {};
async function login(name: string, creds: typeof SA) {
  for (let i = 0; i < 6 && !tokens[name]; i++) { const r = await rq.post(`${API}/auth`, { data: creds }).catch(() => null); if (r?.ok()) tokens[name] = (await r.json()).token; else await new Promise((z) => setTimeout(z, 13_000)); }
  expect(tokens[name], `${name} signs in`).toBeTruthy();
}
async function get(who: string, path: string): Promise<{ s: number; b: any }> {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tokens[who]}`, Accept: 'application/ld+json' }, timeout: 300_000 }).catch(() => null);
    if (r && (r.status() < 500 || i >= 3)) return { s: r.status(), b: await r.json().catch(() => null) };
    await new Promise((z) => setTimeout(z, 5_000));
  }
}
async function post(who: string, path: string, body: unknown): Promise<{ s: number; b: any }> {
  const r = await rq.post(`${API}${path}`, { headers: { Authorization: `Bearer ${tokens[who]}`, Accept: 'application/ld+json', 'Content-Type': 'application/json' }, data: JSON.stringify(body), timeout: 300_000 });
  return { s: r.status(), b: await r.json().catch(() => null) };
}
const q = (k: string, v: string) => `search[${k}]=${encodeURIComponent(v)}`;
const listed = (detail: string) => (detail.match(/: (.*)\.$/)?.[1] ?? '').split(', ').filter(Boolean).sort();
const isRefusal = (r: { s: number; b: any }) => r.s === 400 && r.b?.totalItems === undefined && !Array.isArray(r.b?.member);

test.describe('#4169 each list searches only the fields its screens use', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(900_000);
  test.beforeAll(async () => { test.setTimeout(240_000); rq = await pwRequest.newContext(); await login('sa', SA); await login('th', THERAPIST); });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1 — every allowed key answers 200 (the seed finds its record); stored, linked and foreign keys answer 400 naming exactly the list', {
    tag: ['@SuperAdmin', '@SearchAllowedKeys4169', '@Security', '@ReadOnly'],
  }, async () => {
    for (const t of TABLE) {
      const j = t.route.includes('?') ? '&' : '?';
      const base = `${t.route}${j}itemsPerPage=3`;
      let seed = t.seed;
      if (!seed) { // take a value from the first row, so the allowed key has something real to find
        const first = (await get('sa', base)).b?.member?.[0] ?? {};
        seed = [t.keys[0], String(first[t.keys[0]] ?? '')];
      }
      const found = await get('sa', `${base}&${q(seed[0], seed[1])}`);
      const none = await get('sa', `${base}&${q(seed[0], 'zzqqxxnotavalue')}`);
      const allowed: string[] = [];
      for (const k of t.keys) { const r = await get('sa', `${base}&${q(k, seed[1])}`); allowed.push(`${k} ${r.s}`); expect(r.s, `${t.route} search[${k}]`).toBe(200); }
      const refused: string[] = [];
      for (const k of t.refuse) {
        const r = await get('sa', `${base}&${q(k, '$')}`);
        refused.push(`${k} ${r.s}`);
        expect(isRefusal(r), `${t.route} search[${k}] is refused with no total`).toBe(true);
        expect(listed(r.b?.detail ?? ''), `${t.route}: the refusal names exactly the criterion-1 list`).toEqual([...t.keys].sort());
      }
      const mixed = await get('sa', `${base}&${q(seed[0], seed[1])}&${q(t.refuse[0], '$')}`);
      console.log(`  ${t.route}: seed ${seed[0]}="${seed[1]}" → ${found.b?.totalItems} (nonsense ${none.b?.totalItems}); allowed ${allowed.join(', ')}; refused ${refused.join(', ')}; mixed ${mixed.s}`);
      expect(found.s).toBe(200);
      expect(found.b?.totalItems, `${t.route}: the seed finds its record`).toBeGreaterThan(0);
      expect(none.b?.totalItems, `${t.route}: the key really narrows`).toBe(0);
      expect(isRefusal(mixed), `${t.route}: one allowed + one other key is refused as a whole`).toBe(true);
    }
  });

  test('AC1 — a record type outside the table offers no search: search[...] narrows nothing', {
    tag: ['@SuperAdmin', '@SearchAllowedKeys4169', '@Security', '@ReadOnly'],
  }, async () => {
    for (const [route, key] of [['/absence-days', 'notes'], ['/practice_bsnrs', 'number'], ['/practice_contacts', 'phone']]) {
      const all = await get('sa', `${route}?itemsPerPage=1`);
      const s = await get('sa', `${route}?itemsPerPage=1&${q(key, 'zzqqxx')}`);
      console.log(`  ${route}: unfiltered ${all.b?.totalItems}, search[${key}]=zzqqxx → ${s.s} ${s.b?.totalItems}`);
      expect([200, 400]).toContain(s.s);
      if (s.s === 200) expect(s.b?.totalItems, `${route}: nothing narrowed`).toBe(all.b?.totalItems);
    }
  });

  test('AC2 — as a therapist: the reproduction steps and the five requests of the table are refused, no count comes back', {
    tag: ['@SuperAdmin', '@SearchAllowedKeys4169', '@Security', '@ReadOnly'],
  }, async () => {
    const rows = [
      '/users?itemsPerPage=1&search[password]=%24', '/users?itemsPerPage=1&search[password]=zzqqxxnotahash',
      '/users?itemsPerPage=1&search[mobileNumber]=%2B49',
      '/prescriptions?itemsPerPage=1&search[therapist.password]=%24', '/prescriptions?itemsPerPage=1&search[therapist.password]=zzqqxxnotahash',
      '/prescriptions/count?search[therapist.password]=%24', '/prescriptions/count?search[therapist.password]=zzqqxxnotahash',
      '/documents/count?search[prescriptionId]=x',
    ];
    for (const p of rows) {
      for (const who of ['th', 'sa']) {
        const r = await get(who, p);
        console.log(`  ${who === 'th' ? 'therapist' : 'super admin'} ${p} → ${r.s} ${String(r.b?.detail ?? r.b?.totalItems ?? '').slice(0, 70)}`);
        expect(isRefusal(r), `${who} ${p}: refused (400) with no count`).toBe(true);
      }
    }
    // The $-and-random pair answers identically, so nothing about a password can be learned from it.
    const a = await get('th', rows[0]); const b = await get('th', rows[1]);
    expect(JSON.stringify(a.b)).toBe(JSON.stringify(b.b));
  });

  test('AC3 — count routes and body-search routes hold every key to the same list (address key and body `fields`)', {
    tag: ['@SuperAdmin', '@SearchAllowedKeys4169', '@Security', '@ReadOnly'],
  }, async () => {
    for (const [route, ok] of COUNT_ROUTES) {
      const j = route.includes('?') ? '&' : '?';
      const good = await get('sa', `${route}${j}${q(ok, '96530900')}`);
      const bad = await get('sa', `${route}${j}${q('therapist.password', '$')}`);
      const badTh = await get('th', `${route}${j}${q('createdAt', '2026')}`);
      console.log(`  ${route}: search[${ok}] ${good.s}; search[therapist.password] ${bad.s}; therapist search[createdAt] ${badTh.s}`);
      expect(good.s, `${route} allowed key`).toBe(200);
      expect(isRefusal(bad), `${route} refused key`).toBe(true);
      expect([400, 403]).toContain(badTh.s);
    }
    const SEARCH: { path: string; term: string; ok: string[]; refuse: string[] }[] = [
      { path: '/patients/search?itemsPerPage=1', term: '96530900', ok: ['patientId'], refuse: ['insuranceNumber', 'password'] },
      { path: '/prescriptions/search?itemsPerPage=1', term: '96530900-1', ok: ['prescriptionId'], refuse: ['therapist.password', 'diagnosisCode'] },
      { path: '/v2/prescriptions/search?itemsPerPage=1', term: '96530900-1', ok: ['prescriptionId'], refuse: ['patient.insuranceNumber', 'diagnosisCode'] },
      { path: '/prescriptions/dashboard-counts/search', term: '96530900-1', ok: ['prescriptionId'], refuse: ['diagnosisCode', 'therapist.password'] },
    ];
    for (const s of SEARCH) {
      for (const who of ['sa', 'th']) {
        const good = await post(who, s.path, { term: s.term, fields: s.ok });
        const inBody = await post(who, s.path, { term: s.term, fields: s.refuse });
        const mixedBody = await post(who, s.path, { term: s.term, fields: [...s.ok, s.refuse[0]] });
        const inAddress = await post(who, `${s.path}${s.path.includes('?') ? '&' : '?'}${q(s.refuse[0], '$')}`, { term: s.term, fields: s.ok });
        console.log(`  ${who} POST ${s.path}: fields ${JSON.stringify(s.ok)} ${good.s} (${good.b?.totalItems ?? 'counts'}); fields ${JSON.stringify(s.refuse)} ${inBody.s}; mixed ${mixedBody.s}; address search[${s.refuse[0]}] ${inAddress.s}`);
        expect(good.s).toBe(200);
        for (const r of [inBody, mixedBody, inAddress]) expect(isRefusal(r), `${who} ${s.path}`).toBe(true);
      }
    }
  });

  test('AC4 — the search boxes still find what they find (no search request refused while typing)', {
    tag: ['@SuperAdmin', '@SearchAllowedKeys4169', '@ReadOnly'],
  }, async ({ page }) => {
    const refused: string[] = [];
    page.on('response', (r) => { const u = r.url(); if (/api\.staging\.therapios\.de/.test(u) && (/search/i.test(decodeURIComponent(u)) || r.request().method() === 'POST') && r.status() === 400) refused.push(`${r.status()} ${r.request().method()} ${u}`); });
    await page.setViewportSize({ width: 1600, height: 1000 });
    const BOXES: { name: string; route: string; box: string | RegExp; term: string; shows: RegExp; enter?: boolean }[] = [
      { name: 'Team', route: '/team', box: /Benutzer suchen/, term: 'Jhenqa', shows: /Jhenqa/, enter: false },
      { name: 'ER', route: '/ech', box: 'Name oder ER-ID', term: 'FT3624', shows: /FT3624 Neue Praxis/ },
      { name: 'Praxis', route: '/practice', box: 'Praxis suchen', term: 'FT3885 gemischt', shows: /FT3885 gemischt/ },
      { name: 'Versicherungen', route: '/insurance-provider', box: '#text-input-outlined', term: 'Aghanim', shows: /Aghanim Test Insurance/ },
      { name: 'ICD-Code Verwaltung', route: '/icd-code', box: '#text-input-outlined', term: 'M54.5', shows: /Kreuzschmerz/ },
      { name: 'Arzt Management', route: '/arzt-management', box: /Name oder LANR suchen/, term: 'Anna FT3885', shows: /FT3885/ },
      { name: 'Patienten Management', route: '/patient-management', box: 'Suche nach Name oder Patienten-ID...', term: '96530900', shows: /Ft317-Müllerhöfer/ },
      { name: 'Admin Board', route: '/dashboard', box: /Patient, VO-Nr\. suchen/, term: '96530900-1', shows: /^96530900-1$/ },
      { name: 'Abrechnung Validierung', route: '/billing', box: 'VO-Nr., Patient oder Upload-ID suchen...', term: '96530136-2', shows: /^96530136-2$/ },
    ];
    const results: string[] = [];
    for (const b of BOXES) {
      const mark = refused.length;
      await page.goto(b.route, { waitUntil: 'domcontentloaded' });
      // The Team box is labelled "Benutzer suchen" (an accessible name, not a placeholder).
      const input = b.name === 'Team'
        ? page.getByRole('textbox', { name: 'Benutzer suchen' }).filter({ visible: true }).first()
        : typeof b.box === 'string' && b.box.startsWith('#')
          ? page.locator('input[data-testid="text-input-outlined"]').filter({ visible: true }).first()
          : page.getByPlaceholder(b.box).filter({ visible: true }).first();
      await expect(input, `${b.name}: search box`).toBeVisible({ timeout: 180_000 });
      await page.waitForTimeout(2_000);
      if (b.enter === false) await input.pressSequentially(b.term, { delay: 60 });
      else { await input.fill(b.term); await input.press('Enter'); }
      await expect(page.getByText(b.shows).filter({ visible: true }).first(), `${b.name}: "${b.term}" finds its record`).toBeVisible({ timeout: 120_000 });
      await page.waitForTimeout(1_500);
      results.push(`${b.name} "${b.term}" ✓ (refused requests ${refused.length - mark})`);
    }
    console.log(`  ${results.join('\n  ')}`);
    expect(refused, 'no search request was refused').toEqual([]);
  });
});
