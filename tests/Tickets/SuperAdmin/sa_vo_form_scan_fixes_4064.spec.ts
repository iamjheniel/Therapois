import { test, expect, type Page, type BrowserContext, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';

/**
 * RC 3.17 #4064 — three fixes on the VO form:
 *  row 1 "Vorderseite Upload-ID" shows the scan's ID on EVERY opening of a scan form (new form and /v1), not
 *        only the first — the gap #3976 left open (a later opening was served from the cache and stayed empty);
 *  row 2 with a scan shown, the "Vorherige VOs zur Korrektur" warning is on screen when the form opens
 *        (1440×900, 1920×1080; checked at 1280×800 too), without scrolling the page or its column;
 *  row 3 the "Änderungsprotokoll" › "Diese VO" names the six fields and the archived report in German.
 *
 * READ-ONLY: forms are opened and read, never saved; any write the page sends fails the test (the
 * compute-only form helpers are allowed). One browser context per scan keeps the browser's saved data
 * between openings, which is what the bug needed; the session is seeded reload-safe (#3761).
 */
const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;
const COMPUTE_ONLY = /token\/refresh|\/auth$|lookup|detect-lhb|preview-creation|duplicate-check|check-creation|\/search(\?|$)|insurance-number-check/;

/** [upload id, scan database id, form] — the ticket's two scans plus two more unlinked/linked ones. */
const SCANS: [string, number, '' | '/v1'][] = [
  ['ADM-1388', 17139, ''],
  ['ADM-1385', 17136, ''],
  ['ADM-1382', 17133, ''],
  ['ADM-1389', 17140, '/v1'],
  ['ADM-1385', 17136, '/v1'],
];

/** What "Vorderseite Upload-ID" shows: the scan's ID, or its placeholder ("Vorderseiten-Upload suchen..."). */
async function frontUpload(page: Page, form: string): Promise<string> {
  return page.evaluate((v1) => {
    if (!v1) {
      const el = document.querySelector('[aria-label^="Vorderseite Upload-ID"]');
      return el ? (el.getAttribute('aria-label') || '').replace(/^Vorderseite Upload-ID:\s*/, '') : '(no field)';
    }
    // The old form names no field: take the text painted in the field box right under its label.
    const leaves = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length);
    const label = leaves.find((e) => /^Vorderseite Upload-ID/.test((e.textContent || '').trim()));
    if (!label) return '(no field)';
    const lb = label.getBoundingClientRect();
    const near = leaves.map((e) => ({ t: (e.textContent || '').trim(), b: e.getBoundingClientRect() }))
      .filter((x) => x.t && x.b.top > lb.top + 2 && x.b.top < lb.bottom + 70 && Math.abs(x.b.left - lb.left) < 260 && /ADM-\d+|\d+-\d+|Upload suchen/.test(x.t));
    const inputs = [...document.querySelectorAll('input')].map((i) => ({ t: (i as HTMLInputElement).value || (i as HTMLInputElement).placeholder, b: i.getBoundingClientRect() }))
      .filter((x) => x.b.top > lb.top + 2 && x.b.top < lb.bottom + 70 && Math.abs(x.b.left - lb.left) < 260 && x.t);
    return (near[0] ?? inputs[0])?.t ?? '(empty)';
  }, form === '/v1');
}

async function openForm(page: Page, how: () => Promise<unknown>) {
  await how();
  await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 180_000 });
}

test.describe('#4064 VO form: scan upload ID stays, previous-VO warning shows, change log in German', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let tok = '';
  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await api.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
  });
  test.afterAll(async () => { await api?.dispose(); });
  const get = async (path: string) => (await api.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 120_000 })).json();
  const voId = async (number: string) => ((await get(`/prescriptions?prescriptionId[]=${number}`)).member ?? [])[0]?.id as number;

  const newCtx = async (browser: any, w = 1440, h = 900) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    await new SaveRefreshPage(api, page).seedSession(ADMIN);
    const writes: string[] = [];
    ctx.on('request', (r) => { if (r.url().startsWith(API) && !['GET', 'OPTIONS'].includes(r.method()) && !COMPUTE_ONLY.test(r.url())) writes.push(`${r.method()} ${r.url().replace(API, '')}`); });
    return { ctx, page, writes };
  };

  for (const [upload, imageId, form] of SCANS) {
    test(`row 1 — ${form ? 'old form /v1' : 'new form'}, scan ${upload}: "Vorderseite Upload-ID" shows ${upload} on the first opening, reload, leave and return, browser back, a new tab and a second reload`, {
      tag: ['@SuperAdmin', '@VoFormScan4064', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      const { ctx, page, writes } = await newCtx(browser);
      const url = `${form}/vo-management/add?imageId=${imageId}`;
      const read = async (p: Page, label: string) => {
        // Poll: the field fills a little after the form paints; a value that never comes is the bug.
        let v = '';
        await expect.poll(async () => (v = await frontUpload(p, form)), { timeout: 60_000, intervals: [1_000, 2_000], message: `${upload} ${label}: Vorderseite Upload-ID` }).toBe(upload);
        // …and it stays (the old bug could also blank a filled field).
        await p.waitForTimeout(3_000);
        v = await frontUpload(p, form);
        console.log(`  ${form || 'new'} ${upload} ${label}: "${v}"`);
        expect(v, `${upload} ${label}: still shown 3 s later`).toBe(upload);
      };
      try {
        await openForm(page, () => page.goto(url, { waitUntil: 'domcontentloaded' })); await read(page, 'opening 1');
        await openForm(page, () => page.reload({ waitUntil: 'domcontentloaded' })); await read(page, 'reload');
        await page.goto('/dashboard', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(4_000);
        await openForm(page, () => page.goto(url, { waitUntil: 'domcontentloaded' })); await read(page, 'leave and return');
        await page.goto('/dashboard', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(4_000);
        await openForm(page, () => page.goBack({ waitUntil: 'domcontentloaded' })); await read(page, 'browser back');
        const tab = await ctx.newPage();
        await openForm(tab, () => tab.goto(url, { waitUntil: 'domcontentloaded' })); await read(tab, 'new tab');
        await openForm(page, () => page.reload({ waitUntil: 'domcontentloaded' })); await read(page, 'second reload');
        expect(writes, 'nothing saved').toEqual([]);
      } finally { await ctx.close(); }
    });
  }

  test('row 2 — VO 7121-6 (scan, earlier VOs 7121-4/7121-5 "Zur Korrektur"): the warning line is on screen when the form opens at 1440×900, 1920×1080 and 1280×800, no scrolling; control 7121-5 without a scan keeps the card in the right column', {
    tag: ['@SuperAdmin', '@VoFormScan4064', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const [scanVo, control] = [await voId('7121-6'), await voId('7121-5')];
    const measure = async (page: Page) => page.evaluate(() => {
      const el = document.querySelector('[data-testid="vo-previous-vos-to-fix"]') as HTMLElement | null;
      if (!el) return null;
      const b = el.getBoundingClientRect();
      let top = 0, bottom = innerHeight, scrolled = scrollY; let n = el.parentElement;
      while (n) {
        const s = getComputedStyle(n);
        if (/(auto|scroll|hidden)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) { const nb = n.getBoundingClientRect(); top = Math.max(top, nb.top); bottom = Math.min(bottom, nb.bottom); scrolled += n.scrollTop; }
        n = n.parentElement;
      }
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), visTop: Math.round(top), visBottom: Math.round(bottom), scrolled, text: el.innerText.replace(/\s+/g, ' ').replace(/^[^A-Za-zÄÖÜ]+/, '').trim() };
    });
    for (const [w, h] of [[1440, 900], [1920, 1080], [1280, 800]]) {
      const { ctx, page, writes } = await newCtx(browser, w, h);
      try {
        await openForm(page, () => page.goto(`/vo-management/${scanVo}/edit`, { waitUntil: 'domcontentloaded' }));
        let m: any = null;
        await expect.poll(async () => (m = await measure(page))?.text ?? null, { timeout: 90_000, message: `${w}×${h}: the warning line` }).toMatch(/^Vorherige VOs zur Korrektur: .*7121-4.*7121-5|^Vorherige VOs zur Korrektur: .*7121-5.*7121-4/);
        await page.waitForTimeout(3_000); m = await measure(page);
        console.log(`  7121-6 at ${w}×${h}: line y ${m.top}–${m.bottom} (visible area ${m.visTop}–${m.visBottom}, scrolled ${m.scrolled}) "${m.text}"`);
        expect(m.scrolled, 'nothing scrolled').toBe(0);
        expect(m.top >= m.visTop && m.bottom <= m.visBottom, `${w}×${h}: the whole line is inside what is on screen`).toBe(true);
        expect(writes, 'nothing saved').toEqual([]);
      } finally { await ctx.close(); }
    }
    const { ctx, page } = await newCtx(browser, 1920, 1080);
    try {
      await openForm(page, () => page.goto(`/vo-management/${control}/edit`, { waitUntil: 'domcontentloaded' }));
      let m: any = null;
      await expect.poll(async () => (m = await measure(page))?.text ?? null, { timeout: 90_000 }).toMatch(/^Vorherige VOs zur Korrektur/);
      console.log(`  control 7121-5 (no scan) at 1920×1080: line at x ${m.left}, y ${m.top}`);
      expect(m.left, 'without a scan the card stays in the right column').toBeGreaterThan(900);
    } finally { await ctx.close(); }
  });

  for (const [vo, expectEntries] of [
    ['115900-2', ['Hausbesuch', 'Dringender Behandlungsbedarf', 'LHB/BVB', 'Behandlungsende', 'Diagnosegruppe', 'Versichertenstatus']],
    ['96530903-7', ['Diagnosegruppe', 'Versichertenstatus']],
  ] as const) {
    test(`row 3 — VO ${vo}: "Änderungsprotokoll" › "Diese VO" names the logged fields in German (${expectEntries.join(', ')})${vo === '115900-2' ? ' and the archived report as "Therapiebericht Gesendet → Archiviert"' : ''}; no raw field name`, {
      tag: ['@SuperAdmin', '@VoFormScan4064', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(400_000);
      const id = await voId(vo);
      // Oracle: which of the six fields the VO's own log carries.
      const RAW: Record<string, string> = { homeVisit: 'Hausbesuch', urgentTreatmentNeed: 'Dringender Behandlungsbedarf', treatmentEndedAt: 'Behandlungsende', lhbBvbStatus: 'LHB/BVB', diagnosisGroup: 'Diagnosegruppe', versichertenstatus: 'Versichertenstatus' };
      const logs: any[] = (await get(`/prescription_logs?prescription=/prescriptions/${id}&itemsPerPage=200`)).member ?? [];
      const fields = [...new Set(logs.map((l) => l.meta?.field ?? l.field).filter((f: string) => f in RAW))];
      const archived = logs.some((l) => l.type === 'therapy_report_archived');
      console.log(`  ${vo}: ${logs.length} log entries; fields of the six: ${JSON.stringify(fields)}; archived report: ${archived}`);
      for (const f of expectEntries) expect(fields.map((x) => RAW[x]), `${vo}'s log carries ${f}`).toContain(f);

      const { ctx, page, writes } = await newCtx(browser);
      try {
        await openForm(page, () => page.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' }));
        await page.waitForTimeout(5_000);
        for (let i = 0; i < 5; i++) {
          const dup = page.getByText('Kein Duplikat bestätigen', { exact: true }).filter({ visible: true });
          if (!(await dup.count())) break;
          await dup.first().click({ timeout: 5_000 }).catch(() => {}); await page.waitForTimeout(1_500);
        }
        await page.getByText('Änderungsprotokoll', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
        let win = '';
        await expect.poll(async () => { win = (await page.evaluate(() => document.body.innerText)).split('Änderungsprotokoll').pop() ?? ''; return /VO erstellt/.test(win); }, { timeout: 60_000, message: 'the window lists its entries' }).toBe(true);
        await page.waitForTimeout(2_000);
        win = (await page.evaluate(() => document.body.innerText)).split('Änderungsprotokoll').pop() ?? '';
        expect(win, 'tab "Diese VO"').toMatch(/Diese VO/);
        const flat = win.replace(/\s+/g, ' ');
        for (const f of fields) expect(flat, `${f} shows as "${RAW[f]}"`).toContain(RAW[f]);
        for (const raw of Object.keys(RAW)) expect(win, `no raw name "${raw}"`).not.toMatch(new RegExp(`(^|\\n)${raw}(\\n|$)`));
        if (archived) {
          expect(flat, 'archived report in German').toMatch(/Therapiebericht Gesendet → Archiviert/);
          expect(flat, 'no "sent → archived"').not.toMatch(/\bsent\b ?→ ?\barchived\b/);
        }
        if (vo === '96530903-7') expect(flat, 'Versichertenstatus shows the form\'s option text').toMatch(/Versichertenstatus 10000 [-–] Mitglied → 50000 [-–] Rentner/)  // the form's option text (an en dash);
        const lines = ['Hausbesuch', 'Dringender Behandlungsbedarf', 'LHB/BVB', 'Behandlungsende', 'Diagnosegruppe', 'Versichertenstatus', 'Therapiebericht']
          .map((k) => { const m = flat.match(new RegExp(`${k.replace('/', '\\/')} (.{1,60}?)(?= \\d\\d:\\d\\d| [A-ZÄÖÜ][a-zäöü]+ [A-ZÄÖÜ]|$)`)); return m ? `${k} ${m[1]}` : null; }).filter(Boolean);
        console.log(`  window: ${lines.join(' | ')}`);
        expect(writes, 'nothing saved').toEqual([]);
      } finally { await ctx.close(); }
    });
  }
});
