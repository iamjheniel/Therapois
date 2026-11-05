import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';
import { PROD_API, PROD_APP, prodLogin, prodGet } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { VoFormDriver } from '../../../Pages/superadmin/sa.vo-line-counts.page';
import { pickerOptions } from '../../../Pages/superadmin/sa.blanko-heilmittel.page';

/**
 * PRODUCTION — RC 3.17 #4143: on the VO form an Ergotherapie VO with "Blanko VO" on offers only the individual Blanko
 * Heilmittel of its Diagnosegruppe (SB1 → MFB-BV; PS3 / PS4 → NOB-BV, PFB-BV; any other or none → all three); fee and
 * flat lines stay offered; Heilmittel already chosen stay chosen when the group changes or another field is saved.
 * Staging: sa_blanko_vo_form_4143_4147.spec.ts.
 *
 * READ-ONLY: `VoFormDriver` in STRICT mode answers every non-GET in the browser (the save with a fake 422 — its BODY is
 * the AC2 evidence); a leak guard re-reads the fixtures' `updatedAt` and lines. Fixtures picked live: an Aktiv Ergo
 * Blanko PS4 VO listing NOB-BV + PFB-BV whose form can save (creation checks passed), and an Aktiv non-Blanko Ergo VO
 * as the control. The Diagnosegruppe is changed ON THE FORM only (SB1, PS3, EN1, back), never saved. AC3 (a scan's
 * proposal) is not driven: it needs a pending Ergo Blanko scan opened as a new VO. No patient name is logged.
 */
const ALLOWED: Record<string, string[]> = { SB1: ['MFB-BV'], PS3: ['NOB-BV', 'PFB-BV'], PS4: ['NOB-BV', 'PFB-BV'], EN1: ['MFB-BV', 'NOB-BV', 'PFB-BV'] };
const sorted = (a: string[]) => [...a].sort();

let rq: APIRequestContext; let tok = '';
const g = (p: string) => prodGet(rq, tok, p, 'application/json');

async function openForm(browser: any, id: number) {
  const ctx: BrowserContext = await browser.newContext({ baseURL: PROD_APP, viewport: { width: 1600, height: 1100 }, storageState: { cookies: [], origins: [] } });
  const p = await ctx.newPage();
  const d = new VoFormDriver(p, PROD_API, true); await d.block();
  await seedRefreshToken(p, (await prodLogin(rq)).refresh_token, { once: true });
  await p.goto('/', { waitUntil: 'domcontentloaded' });
  await p.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await p.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await p.getByText('Speichern', { exact: true }).last().waitFor({ timeout: 180_000 });
  await p.getByTestId('vo-field-treatmentCodes').waitFor({ timeout: 60_000 });
  await p.waitForTimeout(5_000);
  return { ctx, p, d, close: async () => { await d.quiesce(); await p.goto('about:blank').catch(() => {}); await ctx.close(); } };
}
async function panel(p: Page) {
  await p.getByTestId('vo-field-treatmentCodes').locator('[aria-label]').first().click({ timeout: 20_000 });
  const opts = await pickerOptions(p);
  await p.getByText('Fertig', { exact: true }).last().click({ timeout: 10_000 });
  await p.waitForTimeout(800);
  return opts;
}
async function setGroup(p: Page, grp: string) {
  await p.getByTestId('vo-field-diagnosisGroup').locator('[aria-label]').first().click({ timeout: 20_000 });
  await p.getByText(new RegExp(`^${grp} -- `)).last().click({ timeout: 20_000 });
  await p.waitForTimeout(1200);
}

test.describe('PRODUCTION #4143 the VO form on Ergo Blanko VOs (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  const kinds = new Map<string, string>(); const idByCode = new Map<string, number>();
  let blanko: any; let control: any;
  const snap = async (id: number) => { const v = await g(`/prescriptions/${id}`); return JSON.stringify([v.updatedAt, (v.prescribedTreatments ?? []).map((l: any) => `${l.treatment?.code}:${l.numberOfTreatments}`).sort(), v.diagnosisGroup?.code ?? v.diagnosisGroup]); };
  const before: Record<number, string> = {};
  const treatments = (codes: string[]) => codes.filter((c) => kinds.get(c) === 'treatment');

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    for (let p = 1; p < 10; p++) { const x = await g(`/treatments?itemsPerPage=100&page=${p}`); for (const t of x) { kinds.set(t.code, t.kind); idByCode.set(t.code, t.id); } if (x.length < 100) break; }
    const tot = (await prodGet(rq, tok, '/prescriptions?treatmentStatus=Aktiv&itemsPerPage=1')).totalItems;
    for (let pg = Math.ceil(tot / 200); pg >= 1 && !(blanko && control); pg--) for (const v of await g(`/prescriptions?treatmentStatus=Aktiv&itemsPerPage=200&page=${pg}`)) {
      if (v.therapyType !== 'ergotherapy') continue;
      const codes = (v.prescribedTreatments ?? []).map((l: any) => l.treatment?.code);
      if (!blanko && v.blankoVO && (v.diagnosisGroup?.code ?? v.diagnosisGroup) === 'PS4' && v.creationValidationStatus === 'validated' && sorted(treatments(codes)).join() === 'NOB-BV,PFB-BV') blanko = v;
      if (!control && !v.blankoVO && v.creationValidationStatus === 'validated') control = v;
    }
    expect(blanko, 'an Aktiv Ergo Blanko PS4 VO listing NOB-BV + PFB-BV').toBeTruthy();
    for (const v of [blanko, control].filter(Boolean)) before[v.id] = await snap(v.id);
    console.log(`  fixtures: Blanko ${blanko.prescriptionId} (PS4, ${(blanko.prescribedTreatments ?? []).map((l: any) => l.treatment?.code).join('+')}); control ${control?.prescriptionId ?? '-'}`);
  });
  test.afterAll(async () => {
    for (const v of [blanko, control].filter(Boolean)) expect(await snap(v.id), `${v.prescriptionId} unchanged`).toBe(before[v.id]);
    console.log('  leak guard: fixtures unchanged');
    await rq?.dispose();
  });

  test('AC1 + AC2 — the open list follows the Diagnosegruppe; the chosen NOB-BV + PFB-BV stay chosen and are still sent', {
    tag: ['@SuperAdmin', '@ErgoBlanko4143', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const h = await openForm(browser, blanko.id);
    try {
      const field = async () => (await h.p.getByTestId('vo-field-treatmentCodes').innerText()).replace(/\s+/g, ' ');
      const chosen0 = await field();
      for (const grp of ['PS4', 'SB1', 'PS3', 'EN1']) {
        if (grp !== 'PS4') await setGroup(h.p, grp);
        const opts = await panel(h.p);
        const codes = opts.map((o) => o.code); const t = treatments(codes);
        console.log(`  Diagnosegruppe ${grp}: treatment codes ${t.join(', ')} | fees/passiv ${codes.filter((c) => kinds.get(c) !== 'treatment').join(', ')} | field "${await field()}"`);
        expect(sorted(t), `AC1 ${grp}: the individual Blanko Heilmittel of the group, nothing else`).toEqual(sorted(ALLOWED[grp]));
        expect(codes.filter((c) => /-(2|G)-H-BV$/.test(c) || (kinds.get(c) === 'treatment' && !/-BV$/.test(c))), `${grp}: no group / two-person / non-Blanko code`).toEqual([]);
        expect(codes.filter((c) => kinds.get(c) !== 'treatment').length, `${grp}: fee and flat lines stay offered`).toBeGreaterThan(0);
        expect(await field(), `AC2 ${grp}: a group change removes nothing`).toBe(chosen0);
      }
      // AC2: save with the group now EN1 → SB1 (both chosen codes outside SB1's list), save answered in the browser.
      await setGroup(h.p, 'SB1');
      const body = await (async () => {
        if (await h.p.getByText('Zur Korrektur speichern', { exact: true }).last().isVisible().catch(() => false)) return h.d.saveForFixing();
        await h.p.getByText('Speichern', { exact: true }).last().click({ timeout: 30_000 });
        for (let i = 0; i < 30 && !h.d.saves.length; i++) {
          await h.p.waitForTimeout(1000);
          for (const l of ['Ablehnen', 'Bestätigen']) { const b = h.p.getByText(l, { exact: true }).filter({ visible: true }); if (await b.count()) await b.last().click({ timeout: 5_000 }).catch(() => {}); }
          if (await h.p.getByText('Speichern bestätigen', { exact: true }).count()) await h.p.getByText('Speichern', { exact: true }).last().click({ timeout: 5_000 }).catch(() => {});
        }
        expect(h.d.saves.length, 'the form sent its save (answered in the browser)').toBeGreaterThan(0);
        return h.d.saves[0].body;
      })();
      const sentIds = (body?.prescribedTreatments ?? []).map((x: any) => String(x.treatment ?? x?.['@id'] ?? x));
      console.log(`  intercepted save: diagnosisGroup ${JSON.stringify(body?.diagnosisGroup)}; ${sentIds.length} lines`);
      const want = ['NOB-BV', 'PFB-BV'].map((c) => `/treatments/${idByCode.get(c)}`);
      expect(body?.prescribedTreatments, 'the save body carries the lines').toBeTruthy();
      for (const w of want) expect(sentIds.join(' '), `AC2: ${w} still sent with group SB1`).toContain(w);
    } finally { await h.close(); }
  });

  test('control — a non-Blanko Ergo VO is not narrowed (non-Blanko Heilmittel offered)', {
    tag: ['@SuperAdmin', '@ErgoBlanko4143', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    test.skip(!control, 'no non-Blanko Ergo control');
    await new Promise((z) => setTimeout(z, 13_000));
    const h = await openForm(browser, control.id);
    try {
      const codes = (await panel(h.p)).map((o) => o.code);
      const nonBlanko = treatments(codes).filter((c) => !/-BV$/.test(c));
      console.log(`  ${control.prescriptionId}: ${treatments(codes).length} treatment codes, ${nonBlanko.length} non-Blanko (e.g. ${nonBlanko.slice(0, 5).join(', ')})`);
      expect(nonBlanko.length, 'control: without Blanko, non-Blanko Heilmittel are offered').toBeGreaterThan(0);
      expect(h.d.saves).toEqual([]);
    } finally { await h.close(); }
  });
});
