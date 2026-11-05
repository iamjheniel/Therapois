import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';

/**
 * RC 3.16 #3978 — the billing validation page's VO Slip no longer finds DELETED uploads, neither in its
 * search field nor in the automatic pick-up by the VO's number.
 *
 * READ-ONLY: validation pages are opened and the slip's search is typed into; choosing an option only
 * changes what the slip SHOWS (nothing is saved). Opening the page runs its automatic checks, which only
 * refreshes check results.
 *
 * Oracle: `/prescription_images` with `exists[deletedAt]=true` lists the deleted uploads; the slip's own
 * requests are captured and must carry `exists[deletedAt]=false`, and the painted options are read.
 */
const API = 'https://api.staging.therapios.de';
const WEB = 'https://staging.therapios.de';
const PLACEHOLDER = 'VO Nr oder Upload ID suchen...';

async function readSlip(page: Page) {
  return page.evaluate(() => {
    const own = (e: Element) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
    const els = [...document.querySelectorAll('#root *')].filter((e) => e.getBoundingClientRect().height > 0 && own(e));
    const slip = els.find((e) => own(e) === 'VO Slip')?.getBoundingClientRect();
    if (!slip) return { uploadId: null as string | null, empty: false };
    const inSlip = els.filter((e) => { const b = e.getBoundingClientRect(); return b.left >= slip.left - 20 && b.top >= slip.top - 5; });
    const label = inSlip.find((e) => own(e) === 'Upload ID');
    let uploadId: string | null = null;
    if (label) {
      const y = label.getBoundingClientRect().top;
      uploadId = inSlip.filter((e) => Math.abs(e.getBoundingClientRect().top - y) < 8 && e !== label).map(own)[0] ?? null;
    }
    return { uploadId, empty: !label && els.some((e) => own(e) === 'Bild hochladen') };
  });
}

test.describe('#3978 the VO Slip no longer finds deleted uploads', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  let H: Record<string, string>;
  const get = async (p: string) => (await api.get(`${API}${p}`, { headers: H, timeout: 120_000 })).json();
  const voId = async (n: string) => (await get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0].id;
  /** Uploads under a typed text, split into live and deleted (the oracle). */
  const uploads = async (field: 'uploadId' | 'prescriptionNumber', q: string) => {
    const live = ((await get(`/prescription_images?itemsPerPage=50&search[${field}]=${encodeURIComponent(q)}&exists[deletedAt]=false`)).member ?? []).map((x: any) => x.uploadId);
    const deleted = ((await get(`/prescription_images?itemsPerPage=50&search[${field}]=${encodeURIComponent(q)}&exists[deletedAt]=true`)).member ?? []).map((x: any) => x.uploadId);
    return { live, deleted };
  };

  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    const r = await api.post(`${API}/auth`, { headers: { 'Content-Type': 'application/json' }, data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } });
    H = { Authorization: `Bearer ${(await r.json()).token}`, Accept: 'application/ld+json' };
  });
  test.afterAll(async () => { await api?.dispose(); });

  async function open(page: Page, vo: string) {
    await page.goto(`${WEB}/billing/validate/${await voId(vo)}`, { waitUntil: 'domcontentloaded' });
    await page.getByText('VO Slip').first().waitFor({ timeout: 180_000 });
  }
  /** Types into the slip's search and returns the upload IDs painted as options (polled to stable). */
  async function search(page: Page, q: string): Promise<string[]> {
    const box = page.getByText(PLACEHOLDER, { exact: true }).first();
    await box.click({ timeout: 30_000 });
    const input = page.locator('input:visible').last();
    await input.fill(q);
    let last = '';
    let stable: string[] = [];
    await expect.poll(async () => {
      const opts = await page.evaluate(() => [...document.querySelectorAll('body *')]
        .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0)
        .map((e) => (e.textContent || '').trim()).filter((t) => /^(ADM-\d+|\d+-\d+)$/.test(t)));
      const key = JSON.stringify(opts);
      const ok = key === last; last = key; stable = opts;
      return ok;
    }, { timeout: 30_000, intervals: [1_500] }).toBe(true);
    await page.keyboard.press('Escape');
    return stable;
  }

  test('AC1 — the search offers no deleted upload: not without typing, not by its ID, not by its VO number; live ones still show', {
    tag: ['@SuperAdmin', '@VoSlipDeleted3978', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await new SaveRefreshPage(api, page).seedSession();
    const reqs: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/prescription_images?')) reqs.push(decodeURIComponent(r.url().replace(API, ''))); });
    await open(page, '100203-1');

    const allDeleted = ((await get('/prescription_images?itemsPerPage=50&exists[deletedAt]=true')).member ?? []).map((x: any) => x.uploadId);
    const unfiltered = await search(page, '');
    const leak0 = unfiltered.filter((u) => allDeleted.includes(u));
    console.log(`[#3978] no typing: ${unfiltered.length} options (first ${unfiltered.slice(0, 5).join(', ')}); deleted among them ${JSON.stringify(leak0)}; known deleted e.g. ${allDeleted.slice(0, 6).join(', ')}`);
    expect(leak0).toEqual([]);

    for (const [q, kind] of [['ADM-1354', 'a deleted upload\'s ID'], ['1-1', 'a deleted upload\'s ID'], ['ADM-1359', 'a live upload\'s ID'], ['100207-1', 'a VO number with one live and one deleted upload']] as const) {
      const o = await uploads(/^ADM|^1-1$/.test(q) ? 'uploadId' : 'prescriptionNumber', q);
      const painted = await search(page, q);
      console.log(`[#3978] typed ${q} (${kind}): oracle live ${JSON.stringify(o.live.slice(0, 6))} deleted ${JSON.stringify(o.deleted)} | painted ${JSON.stringify(painted)}`);
      for (const d of o.deleted) expect(painted, `${q}: deleted ${d} not offered`).not.toContain(d);
      if (q === 'ADM-1354') expect(o.deleted, 'the fixture is still a deleted upload').toContain('ADM-1354');
      if (q === 'ADM-1359' || q === '100207-1') expect(painted, `${q}: the live upload is offered`).toContain('ADM-1359');
    }
    const searchReqs = reqs.filter((r) => /search\[/.test(r));
    console.log(`[#3978] slip search requests: ${searchReqs.length}, all with exists[deletedAt]=false: ${searchReqs.every((r) => r.includes('exists[deletedAt]=false'))}; e.g. ${searchReqs.at(-1)}`);
    expect(searchReqs.length).toBeGreaterThan(0);
    expect(searchReqs.every((r) => r.includes('exists[deletedAt]=false'))).toBe(true);
  });

  test('AC2 — no linked front image: the slip skips a deleted upload under the VO\'s number (empty when none is left, the live one otherwise)', {
    tag: ['@SuperAdmin', '@VoSlipDeleted3978', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await new SaveRefreshPage(api, page).seedSession();
    for (const [vo, want] of [['3575-8', null], ['100201-1', 'ADM-1387']] as const) {
      const linked = (await get(`/prescriptions/${await voId(vo)}`)).prescriptionImages?.[0]?.uploadId ?? null;
      const o = await uploads('prescriptionNumber', vo);
      await open(page, vo);
      let r = await readSlip(page);
      await expect.poll(async () => { r = await readSlip(page); return want ? r.uploadId : r.empty; }, { timeout: 60_000 }).toBe(want ?? true);
      console.log(`[#3978] ${vo}: linked ${linked ?? 'none'}; under its number live ${JSON.stringify(o.live)} deleted ${JSON.stringify(o.deleted)} → slip ${r.uploadId ?? (r.empty ? 'empty' : '?')}`);
      expect(linked).toBeNull();
      expect(o.deleted.length, `${vo}: a deleted upload carries its number`).toBeGreaterThan(0);
    }
  });

  test('AC3 — a VO with a linked front image still opens on it (#3868)', {
    tag: ['@SuperAdmin', '@VoSlipDeleted3978', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await new SaveRefreshPage(api, page).seedSession();
    for (const vo of ['100207-1', '100203-1', '7121-6']) {
      const linked = (await get(`/prescriptions/${await voId(vo)}`)).prescriptionImages?.[0]?.uploadId ?? null;
      await open(page, vo);
      await expect.poll(async () => (await readSlip(page)).uploadId, { timeout: 60_000 }).toBe(linked);
      console.log(`[#3978] ${vo}: linked ${linked} → slip ${linked}`);
    }
  });
});
