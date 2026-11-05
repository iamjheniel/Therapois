import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4064, three VO-form fixes. Staging: sa_vo_form_scan_fixes_4064.spec.ts.
 *  row 1 "Vorderseite Upload-ID" shows the scan's ID on EVERY opening of a scan form (new form and /v1);
 *  row 2 with a scan shown, the "Vorherige VOs zur Korrektur" line is on screen when the form opens (1440×900,
 *        1920×1080), nothing scrolled;
 *  row 3 "Änderungsprotokoll" › "Diese VO" names the six fields and the archived report in German.
 *
 * READ-ONLY: forms are opened and read, never saved; every write is answered 418 in the browser and the test fails
 * if the page tried one (compute-only form helpers allowed). One browser context per scan keeps the browser's saved
 * data between openings, which is what the bug needed. Fixtures picked on 3 Nov 2026: pending-review scans 81-296,
 * ADM-3762, ADM-3736; scan VOs 9351-3 / 5720-21 whose earlier VO is "Zur Korrektur" and unbilled; VOs 4885-6
 * (Versichertenstatus + Dringender Behandlungsbedarf changes) and 10919-2 (Diagnosegruppe), and the VO of the newest
 * archived therapy report. No patient name is logged.
 */
const SCANS: [string, number, '' | '/v1'][] = [['81-296', 28406, ''], ['ADM-3762', 28024, ''], ['ADM-3736', 27799, '/v1']];
const SCAN_VOS = ['9351-3', '5720-21'];
const RAW: Record<string, string> = { homeVisit: 'Hausbesuch', urgentTreatmentNeed: 'Dringender Behandlungsbedarf', treatmentEndedAt: 'Behandlungsende', lhbBvbStatus: 'LHB/BVB', diagnosisGroup: 'Diagnosegruppe', versichertenstatus: 'Versichertenstatus' };

async function frontUpload(page: Page, form: string): Promise<string> {
  return page.evaluate((v1) => {
    if (!v1) {
      const el = document.querySelector('[aria-label^="Vorderseite Upload-ID"]');
      return el ? (el.getAttribute('aria-label') || '').replace(/^Vorderseite Upload-ID:\s*/, '') : '(no field)';
    }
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
const openForm = async (page: Page, how: () => Promise<unknown>) => { await how(); await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 180_000 }); };
const pace = () => new Promise((z) => setTimeout(z, 13_000)); // each context logs in; POST /auth is 5/min

test.describe('PRODUCTION #4064 VO form: scan upload ID stays, previous-VO warning shows, change log in German (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let rq: APIRequestContext; let tok = '';
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });
  const voId = async (n: string) => (await prodGet(rq, tok, `/prescriptions?prescriptionId[]=${n}`, 'application/json'))[0].id as number;

  for (const [upload, imageId, form] of SCANS) {
    test(`row 1 — ${form ? 'old form /v1' : 'new form'}, scan ${upload}: the ID shows on the first opening, reload, leave and return, browser back, a new tab and a second reload`, {
      tag: ['@SuperAdmin', '@VoFormScan4064', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      await pace();
      const img = await prodGet(rq, tok, `/prescription_images/${imageId}`, 'application/json');
      expect(img.uploadId, 'fixture').toBe(upload);
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 900 });
      const url = `${form}/vo-management/add?imageId=${imageId}`;
      const read = async (p: Page, label: string) => {
        let v = '';
        await expect.poll(async () => (v = await frontUpload(p, form)), { timeout: 60_000, intervals: [1_000, 2_000], message: `${upload} ${label}` }).toBe(upload);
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
        expect(unexpected(), 'nothing saved').toEqual([]);
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    });
  }

  test('row 2 — scan VOs with an earlier "Zur Korrektur" VO: the warning line is on screen at 1440×900 and 1920×1080, nothing scrolled', {
    tag: ['@SuperAdmin', '@VoFormScan4064', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const measure = (page: Page) => page.evaluate(() => {
      const el = document.querySelector('[data-testid="vo-previous-vos-to-fix"]') as HTMLElement | null;
      if (!el) return null;
      const b = el.getBoundingClientRect();
      let top = 0, bottom = innerHeight, scrolled = scrollY; let n = el.parentElement;
      while (n) {
        const s = getComputedStyle(n);
        if (/(auto|scroll|hidden)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) { const nb = n.getBoundingClientRect(); top = Math.max(top, nb.top); bottom = Math.min(bottom, nb.bottom); scrolled += n.scrollTop; }
        n = n.parentElement;
      }
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), visTop: Math.round(top), visBottom: Math.round(bottom), scrolled, text: el.innerText.replace(/\s+/g, ' ').replace(/^[^A-Za-zÄÖÜ]+/, '').trim() };
    });
    for (const vo of SCAN_VOS) {
      const id = await voId(vo);
      for (const [w, h] of [[1440, 900], [1920, 1080]]) {
        await pace();
        const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: w, height: h });
        try {
          await openForm(page, () => page.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' }));
          let m: any = null;
          await expect.poll(async () => (m = await measure(page))?.text ?? null, { timeout: 90_000, message: `${vo} ${w}×${h}: the warning line` }).toMatch(/^Vorherige VOs zur Korrektur: /);
          await page.waitForTimeout(3_000); m = await measure(page);
          const scanShown = await page.getByText(/^Verordnungsbild - /).filter({ visible: true }).count();
          console.log(`  ${vo} at ${w}×${h}: line y ${m.top}–${m.bottom} (visible ${m.visTop}–${m.visBottom}, scrolled ${m.scrolled}), scan shown ${scanShown > 0}, "${m.text}"`);
          expect(scanShown, 'the scan is shown beside the form').toBeGreaterThan(0);
          expect(m.scrolled, 'nothing scrolled').toBe(0);
          expect(m.top >= m.visTop && m.bottom <= m.visBottom, `${w}×${h}: the whole line is on screen`).toBe(true);
          expect(unexpected(), 'nothing saved').toEqual([]);
        } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
      }
    }
  });

  test('row 3 — "Änderungsprotokoll" › "Diese VO" names the logged fields in German and the archived report as "Therapiebericht … → Archiviert"; no raw field name', {
    tag: ['@SuperAdmin', '@VoFormScan4064', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const arch = (await prodGet(rq, tok, '/prescription_logs?type=therapy_report_archived&order[createdAt]=desc&itemsPerPage=1')).member[0];
    const archVo = (await prodGet(rq, tok, String(arch.prescription?.['@id'] ?? arch.prescription), 'application/json')).prescriptionId;
    for (const vo of ['4885-6', '10919-2', archVo]) {
      const id = await voId(vo);
      const logs: any[] = (await prodGet(rq, tok, `/prescription_logs?prescription=/prescriptions/${id}&itemsPerPage=300`)).member ?? [];
      const fields = [...new Set(logs.map((l) => l.meta?.field ?? l.field).filter((f: string) => f in RAW))];
      const archived = logs.some((l) => l.type === 'therapy_report_archived');
      console.log(`  ${vo}: ${logs.length} log entries; of the six: ${JSON.stringify(fields)}; archived report: ${archived}`);
      expect(fields.length + (archived ? 1 : 0), `${vo} carries a case of row 3`).toBeGreaterThan(0);
      await pace();
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 900 });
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
        await expect.poll(async () => { win = (await page.evaluate(() => document.body.innerText)).split('Änderungsprotokoll').pop() ?? ''; return /VO erstellt|Diese VO/.test(win) && win.length > 200; }, { timeout: 60_000, message: 'the window lists its entries' }).toBe(true);
        await page.waitForTimeout(2_000);
        win = (await page.evaluate(() => document.body.innerText)).split('Änderungsprotokoll').pop() ?? '';
        const flat = win.replace(/\s+/g, ' ');
        expect(win, 'tab "Diese VO"').toMatch(/Diese VO/);
        for (const f of fields) expect(flat, `${f} shows as "${RAW[f]}"`).toContain(RAW[f]);
        for (const raw of Object.keys(RAW)) expect(win, `no raw name "${raw}"`).not.toMatch(new RegExp(`(^|\\n)${raw}(\\n|$)`));
        const tb = flat.match(/Therapiebericht [^ ]+ → Archiviert/)?.[0];
        if (archived) {
          expect(tb, 'archived report in German').toBeTruthy();
          expect(flat, 'no "sent → archived"').not.toMatch(/\b(sent|created) ?→ ?archived\b/i);
        }
        const shown = ['Dringender Behandlungsbedarf', 'Versichertenstatus', 'Diagnosegruppe'].map((k) => flat.match(new RegExp(`${k} (\\S+(?: [-–] \\S+)? → \\S+(?: [-–] \\S+)?)`))?.[0]).filter(Boolean);
        console.log(`  window: ${[...shown, tb].filter(Boolean).join(' | ')}`);
        expect(unexpected(), 'nothing saved').toEqual([]);
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    }
  });
});
