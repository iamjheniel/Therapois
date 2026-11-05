import { test, expect, type Page, type Browser } from '../../fixtures/session';
import { request as pwRequest } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';
import { PROD_API, PROD_APP, prodLogin } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { VoLineCounts, VoFormDriver, fmt, byCode } from '../../../Pages/superadmin/sa.vo-line-counts.page';

/**
 * PRODUCTION — RC 3.17 #4059: a Heilmittel line added to an existing Blanko VO is saved with 0, and the lines already on
 * the VO keep their counts, on the new form and on the old one (/v1). Staging: sa_blanko_new_line_zero_4059.spec.ts.
 *
 * READ-ONLY: `VoFormDriver` in STRICT mode answers every non-GET in the browser (the save with a fake 422, the form's
 * check calls with an empty result); the save BODY is the evidence — what the server would store. A leak guard
 * re-reads each fixture's `updatedAt`. AC1 (a new Blanko VO made on the form) is not driven: creating means picking a
 * real patient on production. Fixtures (3 Nov 2026): Ergo Blanko 7729-4 (SB1: HBH-E-BV 6, MFB-BV 6), 8583-2 (PS4:
 * HBH-E-BV 1, NOB-BV 1, PFB-BV 1) and the all-zero 8179-6 (HBH-E-BV, NOB-BV, PFB-BV, AB-E-BV, all 0). The first all-zero pick, 7460-7, keeps "Speichern" disabled (it cannot be saved at all), so it proves nothing. Their Diagnosegruppe already holds every treatment code it
 * allows (#4143), so the added lines are the Blanko fee / passive codes; the ticket's rule covers any added line.
 */
const WATCH = ['7729-4', '8583-2', '8179-6'];

async function openEditAny(f: VoFormDriver, form: '' | '/v1', id: number) {
  const page = (f as any).page as Page;
  f.saves = [];
  await page.goto(`${form}/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Speichern', { exact: true }).last().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(6_000);
}
async function saveAny(f: VoFormDriver): Promise<any> {
  const page = (f as any).page as Page;
  if (await page.getByText('Zur Korrektur speichern', { exact: true }).last().isVisible().catch(() => false)) return f.saveForFixing();
  const dismiss = async () => { for (const l of ['Ablehnen', 'Bestätigen']) { const b = page.getByText(l, { exact: true }); if ((await b.count()) && (await b.last().isVisible().catch(() => false))) await b.last().click({ timeout: 5_000 }).catch(() => {}); } };
  for (let i = 0; i < 5; i++) { await dismiss(); await page.waitForTimeout(1_000); }
  await page.getByText('Speichern', { exact: true }).last().click({ timeout: 30_000 });
  for (let i = 0; i < 30 && !f.saves.length; i++) {
    await page.waitForTimeout(1_000); await dismiss();
    if (await page.getByText('Speichern bestätigen', { exact: true }).count()) await page.getByText('Speichern', { exact: true }).last().click({ timeout: 5_000 }).catch(() => {});
    if (i === 8 && !f.saves.length && (await page.getByText('Zur Korrektur speichern', { exact: true }).last().isVisible().catch(() => false))) return f.saveForFixing();
  }
  expect(f.saves.length, 'the form sent its save (answered in the browser)').toBeGreaterThan(0);
  return f.saves[0].body;
}
/** The old form's Heilmittel picker: open "Heilmittel/s", type the code, tick it, "Fertig". */
async function addCodesV1(page: Page, codes: string[]) {
  for (const code of codes) {
    const label = page.getByText(/^Heilmittel\/s/).filter({ visible: true }).first();
    const b = (await label.boundingBox())!;
    await page.mouse.click(b.x + 80, b.y + b.height + 22);
    await page.waitForTimeout(1500);
    await page.locator('input:visible').last().fill(code);
    await page.waitForTimeout(3000);
    await page.getByText(new RegExp(`^${code.replace(/-/g, '\\-')}$`)).filter({ visible: true }).last().click({ timeout: 20_000 });
    const done = page.getByText('Fertig', { exact: true }).filter({ visible: true });
    if (await done.count()) await done.last().click({ timeout: 10_000 }); else await page.keyboard.press('Escape');
    await page.waitForTimeout(1200);
  }
}

test.describe('PRODUCTION #4059 a newly added Blanko line starts at 0 (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let c: VoLineCounts;
  let before: Record<string, string> = {};
  const snapshot = async () => Object.fromEntries(await Promise.all(WATCH.map(async (n) => [n, String((await c.vo(n)).updatedAt)])));
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    c = new VoLineCounts(await pwRequest.newContext(), PROD_API);
    await c.loadCatalog();
    before = await snapshot();
  });
  test.afterEach(async () => {
    const now = await snapshot(); const moved = WATCH.filter((n) => now[n] !== before[n]);
    console.log(`  leak guard: fixtures changed ${JSON.stringify(moved)}`);
    expect(moved, 'no fixture was written').toEqual([]);
  });

  async function addCase(browser: Browser, o: { vo: string; form: '' | '/v1'; codes: string[] }) {
    const s = await c.stored(o.vo);
    const ctx = await browser.newContext({ baseURL: PROD_APP, // The old form puts "Heilmittel/s" at the window's bottom edge on production (an extra Vorabinfo row), so its option
    // list opens off-screen at 1000 px and the code cannot be clicked — give /v1 a taller window.
    viewport: { width: 1440, height: o.form ? 1600 : 1000 }, storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    const f = new VoFormDriver(page, PROD_API, true);
    await f.block();
    try {
      const rq = await pwRequest.newContext();
      await seedRefreshToken(page, (await prodLogin(rq)).refresh_token, { once: true }); await rq.dispose();
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
      await openEditAny(f, o.form, s.id);
      if (o.form) await addCodesV1(page, o.codes); else await f.addCodes(o.codes);
      const sent = c.linesOf(await saveAny(f));
      console.log(`  ${o.form ? 'v1 ' : ''}${o.vo}: stored ${fmt(s.lines)} + ${o.codes.join(' + ')} → sent ${fmt(sent)}; other writes answered in the browser ${f.others.length}`);
      const want = { ...byCode(s.lines), ...Object.fromEntries(o.codes.map((k) => [k, 0])) };
      expect(byCode(sent), `${o.vo}: added lines 0, existing lines unchanged`).toEqual(want);
      for (const k of o.codes) expect(sent.find((l) => l.code === k)?.isNew, `${k} is a new line`).toBe(true);
    } finally { await f.quiesce(); await ctx.close(); }
  }
  const pace = () => new Promise((z) => setTimeout(z, 13_000));

  test('AC2 row 1 — one code added to 7729-4 (counts 6): it is sent with 0, the others keep 6', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await addCase(browser, { vo: '7729-4', form: '', codes: ['AB-E-BV'] });
  });

  test('AC2 row 2 + row 3 — two codes together on 8583-2: 0 each; the all-zero 8179-6 stays all 0', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await pace();
    await addCase(browser, { vo: '8583-2', form: '', codes: ['AB-E-BV', 'VBP-BV'] });
    await pace();
    await addCase(browser, { vo: '8179-6', form: '', codes: ['AEB-BV'] });
  });

  test('AC3 — the same on the old form (/v1)', {
    tag: ['@SuperAdmin', '@BlankoNewLine4059', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await pace();
    await addCase(browser, { vo: '7729-4', form: '/v1', codes: ['AB-E-BV'] });
  });
});
