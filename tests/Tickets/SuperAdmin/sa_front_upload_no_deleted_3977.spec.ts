import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';

/**
 * RC 3.16 #3977 — the VO form's "Vorderseite Upload-ID" field no longer offers deleted uploads (the same
 * gap #3978 closed on the billing page's VO Slip).
 *
 * READ-ONLY: forms are opened and the field is searched; nothing is chosen-and-saved. Every screen opens in
 * a fresh context (single-use refresh token). Oracle: `/prescription_images?exists[deletedAt]=true|false`.
 */
const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;

test.describe('#3977 the Front Upload ID field offers no deleted upload', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  let H: Record<string, string>;
  let deleted = new Set<string>();
  const get = async (p: string) => (await api.get(`${API}${p}`, { headers: H, timeout: 120_000 })).json();

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    api = await playwright.request.newContext();
    const r = await api.post(`${API}/auth`, { headers: { 'Content-Type': 'application/json' }, data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } });
    H = { Authorization: `Bearer ${(await r.json()).token}`, Accept: 'application/ld+json' };
    for (let p = 1; ; p++) {
      const b = await get(`/prescription_images?itemsPerPage=200&page=${p}&exists[deletedAt]=true`);
      for (const x of b.member ?? []) deleted.add(x.uploadId);
      if (!(b.member ?? []).length || deleted.size >= (b.totalItems ?? 0)) break;
    }
    console.log(`[#3977] deleted uploads on staging: ${deleted.size} (e.g. ${[...deleted].slice(0, 6).join(', ')})`);
  });
  test.afterAll(async () => { await api?.dispose(); });

  async function fresh(browser: any): Promise<{ page: Page; reqs: string[] }> {
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    await new SaveRefreshPage(api, page).seedSession(ADMIN);
    const reqs: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/prescription_images?')) reqs.push(decodeURIComponent(r.url().replace(API, ''))); });
    return { page, reqs };
  }
  /** The upload IDs painted in the open dropdown, split into "Verfügbar" and "Bereits verknüpft" (with their VO). */
  async function readList(page: Page) {
    let last = '', out = { available: [] as string[], linked: [] as { id: string; vo: string }[] };
    await expect.poll(async () => {
      const leaves = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0).map((e) => (e.textContent || '').trim()).filter(Boolean));
      const a = leaves.findIndex((t) => /^Verfügbar/.test(t));
      const b = leaves.findIndex((t) => /^Bereits verknüpft/.test(t));
      const isId = (t: string) => /^(ADM-\d+|\d+-\d+)$/.test(t);
      const available = a < 0 ? [] : leaves.slice(a + 1, b < 0 ? undefined : b).filter(isId);
      const linked: { id: string; vo: string }[] = [];
      if (b >= 0) for (let i = b + 1; i < leaves.length; i++) if (isId(leaves[i]) && /^VO: /.test(leaves[i + 1] ?? '')) linked.push({ id: leaves[i], vo: leaves[i + 1].slice(4) });
      out = { available, linked };
      const key = JSON.stringify(out); const ok = key === last && (available.length + linked.length > 0 || a >= 0 || b >= 0); last = key; return ok;
    }, { timeout: 45_000, intervals: [1_500] }).toBe(true).catch(() => {});
    return out;
  }
  /** Opens the front field, retrying: a click before the form has settled opens nothing (seen on v1). */
  async function openField(page: Page) {
    await page.waitForTimeout(3_000);
    for (let i = 0; i < 4; i++) {
      await page.getByText('Vorderseiten-Upload suchen...', { exact: true }).first().click({ timeout: 30_000 });
      if (await page.getByText(/^(Verfügbar|Bereits verknüpft)$/).first().isVisible({ timeout: 8_000 }).catch(() => false)) return;
      await page.keyboard.press('Escape');
      await page.waitForTimeout(2_000);
    }
  }
  async function type(page: Page, q: string) {
    await page.locator('input:visible').last().fill(q);
    await page.waitForTimeout(3_000);
    return readList(page);
  }

  async function checkForm(page: Page, reqs: string[], label: string) {
    await openField(page);
    const open = await readList(page);
    const all = [...open.available, ...open.linked.map((x) => x.id)];
    const leak = all.filter((x) => deleted.has(x));
    console.log(`[#3977] ${label}: opened — Verfügbar ${JSON.stringify(open.available.slice(0, 8))}, Bereits verknüpft ${open.linked.length} (e.g. ${open.linked.slice(0, 3).map((x) => `${x.id}→${x.vo}`).join(', ')}); deleted among them ${JSON.stringify(leak)}`);
    expect(all.length, `${label}: the field lists uploads`).toBeGreaterThan(0);
    expect(leak, `${label}: AC1`).toEqual([]);
    for (const named of ['1-1', '1-3', '157-1', '1-4']) expect(all, `${label}: ${named} not listed`).not.toContain(named);
    const r1354 = await type(page, 'ADM-1354');
    const r11 = await type(page, '1-1');
    const r1359 = await type(page, 'ADM-1359');
    const r25526 = await type(page, '255-26');
    console.log(`[#3977] ${label}: ADM-1354 → ${JSON.stringify(r1354)}; 1-1 → avail ${JSON.stringify(r11.available)} linked ${r11.linked.length} (deleted among them ${JSON.stringify([...r11.available, ...r11.linked.map((x) => x.id)].filter((x) => deleted.has(x)))}); ADM-1359 → ${JSON.stringify(r1359)}; 255-26 → ${JSON.stringify(r25526)}`);
    expect([...r1354.available, ...r1354.linked.map((x) => x.id)], `${label}: AC2 the deleted ADM-1354`).not.toContain('ADM-1354');
    expect([...r11.available, ...r11.linked.map((x) => x.id)].filter((x) => deleted.has(x)), `${label}: AC2 no deleted upload for "1-1"`).toEqual([]);
    expect(r1359.available, `${label}: AC3 live unlinked ADM-1359 under Verfügbar`).toContain('ADM-1359');
    expect(r25526.linked.find((x) => x.id === '255-26')?.vo, `${label}: AC3 255-26 under Bereits verknüpft with its VO`).toBe('9137-1');
    const searchReqs = reqs.filter((r) => /search\[|page=1/.test(r));
    console.log(`[#3977] ${label}: ${searchReqs.length} field requests, all with exists[deletedAt]=false: ${searchReqs.every((r) => r.includes('exists[deletedAt]=false'))}`);
    expect(searchReqs.every((r) => r.includes('exists[deletedAt]=false'))).toBe(true);
  }

  test('AC1–AC4 — current VO form, edit (VO 100201-1)', { tag: ['@SuperAdmin', '@FrontUploadNoDeleted3977', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(400_000);
    const id = (await get('/prescriptions?exact[prescriptionId]=100201-1')).member[0].id;
    const { page, reqs } = await fresh(browser);
    await page.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 180_000 });
    await checkForm(page, reqs, 'current form, edit');
    await page.context().close();
  });

  test('AC4 — older v1 VO form, edit (VO 100201-1)', { tag: ['@SuperAdmin', '@FrontUploadNoDeleted3977', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(400_000);
    const id = (await get('/prescriptions?exact[prescriptionId]=100201-1')).member[0].id;
    const { page, reqs } = await fresh(browser);
    await page.goto(`/v1/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/^(Speichern|Save)$/).first().waitFor({ timeout: 180_000 });
    await checkForm(page, reqs, 'v1 form, edit');
    await page.context().close();
  });

  test('AC4 — current VO form, create without a scan', { tag: ['@SuperAdmin', '@FrontUploadNoDeleted3977', '@ReadOnly'] }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { page, reqs } = await fresh(browser);
    await page.goto('/vo-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vo-patient-select').click({ timeout: 120_000 });
    await page.locator('input:visible').last().fill('FT3307');
    await page.getByText(/ID:? ?9652\b/).first().click({ timeout: 60_000 });
    await page.getByTestId('vo-step-continue').click({ timeout: 30_000 });
    await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 120_000 });
    await checkForm(page, reqs, 'current form, create');
    await page.context().close();
  });
});
