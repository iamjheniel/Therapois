import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { API_BASE, STAGING_CREDENTIALS, seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4295 — `GET /prescriptions/parent-vo` answered 500 when the VO form sent an ICD id the
 * catalog no longer has (scan matches stored before the 2026-06-03 ICD re-import). Fix: the parent-VO
 * and duplicate-VO providers `find()` the ICD and answer 400 `"icdCode" is not a known ICD code.`; the
 * console command `app:icd:remap-scan-matches` points stale scan matches at the current row (staging run
 * 27 Oct 03:13 UTC). READ-ONLY: GETs only; the create-VO form is opened from scan 7903 and left.
 */
const PATIENT_DB = 11061;        // Patient 96531114 (FT, "Ft317arch Archivprobe")
const VO = '96531114-1';         // its VO, Physiotherapie, ICD M54.5 (id 1270)
const SCAN = 7903;
const OLD_ICD = 2101;            // I87.20 before the re-import
const NEW_ICD = 17065;           // I87.20, Physiotherapie, today
const UNKNOWN = 'is not a known ICD code';

test.describe('#4295 parent-VO lookup with a deleted ICD', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let token = '';
  const get = async (path: string) => {
    for (let i = 0; i < 4; i++) {
      try {
        const r = await api.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 });
        if (r.status() < 500 || i === 3) return { status: r.status(), body: await r.json().catch(() => null) as any };
      } catch (e) { if (i === 3) throw e; }
      await new Promise((z) => setTimeout(z, 4000));
    }
    throw new Error('unreachable');
  };
  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    const r = await api.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 });
    token = (await r.json()).token;
  });
  test.afterAll(async () => { await api?.dispose(); });

  const parentVo = (icd: string | number, issue = '2026-10-22', type = 'physiotherapy') =>
    `/prescriptions/parent-vo?patient=${PATIENT_DB}&issueDate=${issue}&icdCode=${icd}&therapyType=${type}`;

  test('AC1/AC2 — an unknown ICD answers 400 on parent-vo and duplicate-check; a known one 200', {
    tag: ['@SuperAdmin', '@ParentVoIcd4295', '@ReadOnly'],
  }, async () => {
    expect((await get(`/icd_codes/${OLD_ICD}`)).status, 'the old I87.20 id is gone').toBe(404);
    expect((await get('/icd_codes/999999')).status).toBe(404);
    for (const icd of [OLD_ICD, 999999]) {
      const r = await get(parentVo(icd));
      console.log(`[#4295 AC1] parent-vo icdCode=${icd} → ${r.status} ${JSON.stringify(r.body?.detail ?? r.body?.['hydra:description'])}`);
      expect(r.status, `parent-vo with deleted ICD ${icd}`).toBe(400);
      expect(JSON.stringify(r.body)).toContain(UNKNOWN);
    }
    const dup = await get(`/prescriptions/duplicate-check?patient=${PATIENT_DB}&issueDate=2026-10-20&doctor=2030&treatmentCodes=KOMP,MLD45&icdCode=999999&diagnosisGroup=WS`);
    console.log(`[#4295 AC1] duplicate-check unknown ICD → ${dup.status}`);
    expect(dup.status).toBe(400);
    expect(JSON.stringify(dup.body)).toContain(UNKNOWN);

    const ok = await get(parentVo(1270));
    const ids = (ok.body?.member ?? []).map((v: any) => v.prescriptionId);
    console.log(`[#4295 AC2] parent-vo M54.5 → ${ok.status}, parents ${JSON.stringify(ids)}`);
    expect(ok.status).toBe(200);
    expect(ids).toContain(VO);
    const none = await get(parentVo(1818, '2026-10-22', 'ergotherapy'));
    expect(none.status, 'S72.10, no parent').toBe(200);
    expect(none.body?.member ?? []).toHaveLength(0);
    const dupOk = await get(`/prescriptions/duplicate-check?patient=${PATIENT_DB}&issueDate=2026-10-20&doctor=2030&treatmentCodes=KOMP,MLD45&icdCode=1270&diagnosisGroup=WS`);
    expect(dupOk.status).toBe(200);
  });

  test('AC3/AC5 — scan 7903 points at I87.20 id 17065; no sampled scan names a missing ICD or a different code', {
    tag: ['@SuperAdmin', '@ParentVoIcd4295', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    const scan = await get(`/prescription_images/${SCAN}`);
    const m = scan.body?.extractedData?.icdCode?.match;
    console.log(`[#4295 AC3] scan ${SCAN}: match id ${m?.id} code ${m?.code} area ${m?.therapyArea ?? m?.therapyType}`);
    expect(m?.id).toBe(NEW_ICD);
    expect(m?.code).toBe('I87.20');
    const cur = await get(`/icd_codes/${NEW_ICD}`);
    expect(cur.status).toBe(200);
    expect(cur.body?.code).toBe('I87.20');

    // Sample: every 10th scan between 7440 and 12150 (the re-import window and after), plus the remapped ones the PM named.
    const ids = new Set<number>([7458, 7459, 7518, 7976, 7977]);
    for (let i = 7440; i <= 12150; i += 10) ids.add(i);
    const matches: { scan: number; kind: string; id: number; code: string }[] = [];
    const list = [...ids];
    for (let i = 0; i < list.length; i += 10) {
      const rs = await Promise.all(list.slice(i, i + 10).map(async (id) => ({ id, r: await get(`/prescription_images/${id}`) })));
      for (const { id, r } of rs) {
        if (r.status !== 200) continue;
        for (const kind of ['icdCode', 'secondaryIcdCode']) {
          const mm = r.body?.extractedData?.[kind]?.match;
          if (mm?.id) matches.push({ scan: id, kind, id: Number(mm.id), code: mm.code });
        }
      }
    }
    const distinct = [...new Set(matches.map((x) => x.id))];
    const icd = new Map<number, { status: number; code?: string }>();
    for (let i = 0; i < distinct.length; i += 10) {
      await Promise.all(distinct.slice(i, i + 10).map(async (id) => { const r = await get(`/icd_codes/${id}`); icd.set(id, { status: r.status, code: r.body?.code }); }));
    }
    const missing = matches.filter((x) => icd.get(x.id)?.status !== 200);
    const wrongCode = matches.filter((x) => icd.get(x.id)?.status === 200 && x.code && icd.get(x.id)?.code !== x.code);
    console.log(`[#4295 AC3/AC5] ${ids.size} scans read, ${matches.length} matches (${distinct.length} distinct ICD ids): missing ${missing.length}, different code ${wrongCode.length}`);
    for (const x of [...missing, ...wrongCode].slice(0, 10)) console.log(`   scan ${x.scan} ${x.kind} id ${x.id} ${x.code} → ${JSON.stringify(icd.get(x.id))}`);
    expect(matches.length, 'the sample holds matches').toBeGreaterThan(200);
    expect(missing).toEqual([]);
    expect(wrongCode).toEqual([]);
  });

  test('AC4 — the create-VO form from scan 7903 shows I87.20 and its parent-VO check answers 200', {
    tag: ['@SuperAdmin', '@ParentVoIcd4295', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 900 }, storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    const writes: string[] = [];
    const checks: { url: string; status: number }[] = [];
    // Answer any write in the browser (detect-lhb-bvb is compute-only and may pass).
    await ctx.route(`${API_BASE}/**`, async (r) => {
      const q = r.request();
      if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|detect-lhb-bvb|\/search/.test(q.url())) return r.fallback();
      writes.push(`${q.method()} ${q.url()}`);
      return r.fulfill({ status: 422, contentType: 'application/ld+json', body: '{"violations":[]}' });
    });
    page.on('response', (res) => { if (/parent-vo/.test(res.url())) checks.push({ url: res.url(), status: res.status() }); });
    try {
      const auth = await page.request.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 });
      await seedRefreshToken(page, (await auth.json()).refresh_token, { once: true });
      // A fresh context's first load routes away before the app knows the user — sign in on the board first.
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Admin Board').first()).toBeVisible({ timeout: 120_000 });
      await page.goto(`/vo-management/add?imageId=${SCAN}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText(/I87\.20/).first(), 'the primary ICD is pre-filled').toBeVisible({ timeout: 120_000 });
      await expect.poll(() => checks.filter((c) => /parent-vo\?/.test(c.url)).length, { timeout: 60_000 }).toBeGreaterThan(0);
      await page.waitForTimeout(3000);
      for (const c of checks) console.log(`[#4295 AC4] ${c.status} ${c.url.replace(API_BASE, '')}`);
      const main = checks.filter((c) => /parent-vo\?/.test(c.url));
      expect(main.every((c) => c.status === 200), 'parent-vo answered 200').toBeTruthy();
      expect(main.some((c) => new RegExp(`icdCode=${NEW_ICD}`).test(c.url)), `the form sent the current id ${NEW_ICD}`).toBeTruthy();
      expect(main.some((c) => new RegExp(`icdCode=${OLD_ICD}\\b`).test(c.url)), 'never the old id').toBeFalsy();
      expect(checks.every((c) => c.status < 500)).toBeTruthy();
      expect(writes, 'nothing saved').toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });
});
