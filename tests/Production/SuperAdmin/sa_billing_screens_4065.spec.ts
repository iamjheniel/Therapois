import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_APP, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { dialogTexts, dialogButton } from '../../../Pages/superadmin/sa.billing-texts.page';

/**
 * PRODUCTION — RC 3.17 #4065: four billing screens.
 *  row 1  a long session note on the validation page wraps and shows in full; "Dauer"/"Preis (Tar. 1)" stay in view;
 *  row 2  the reset window of a validated VO in no package names no package (with/without an invoice that stays);
 *         a VO in a package keeps the package number;
 *  row 3  "Rechnungsentwurf ersetzen": a draft of another insurance group says it gets a new number; a same-group
 *         draft keeps today's text;
 *  row 4  an empty VO Slip search says "Keine Treffer".
 *
 * STRICTLY READ-ONLY. Each test has its own context that answers every non-read API request in the browser (418);
 * opening the validation page tries `POST …/check-billing-validation`, which is blocked like any other write.
 * Windows are closed with "Abbrechen". Fixtures are picked live. NO PATIENT DATA is logged: notes are measured,
 * never printed; window texts are printed without the patient line.
 */

let rq: APIRequestContext; let tok = '';
const get = (p: string) => prodGet(rq, tok, p);
const de = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.');
const RESET = 'Abrechnungsvalidierung zurücksetzen';
const SAME_GROUP = 'Diese Rechnung im Entwurf wurde nicht versendet und nie an DATEV übermittelt. Sie wird direkt ersetzt. Rechnungsnummern im aktuellen Format bleiben erhalten; alte Nummern erhalten die nächste Nummer im aktuellen Format. Es wird keine Stornorechnung erstellt.';
const CROSS_GROUP = 'Sie wurde unter einer anderen Versichertenart erstellt und wird storniert. Die neue Rechnung erhält eine neue Rechnungsnummer.';

async function openValidation(page: Page, id: number) {
  await page.goto(`/billing/validate/${id}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('VO Slip').first().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(3_000);
}
const redact = (texts: string[]) => texts.filter((t, i) => texts[i - 1] !== 'Patient*in' && texts[i - 1] !== 'Patient');

/** The served app's page scripts, concatenated. */
async function appScripts(): Promise<string> {
  const html = await (await rq.get(`${PROD_APP}/`)).text();
  let out = '';
  for (const m of html.matchAll(/src="([^"]+\.js)"/g)) out += await (await rq.get(new URL(m[1], PROD_APP).toString())).text();
  return out;
}

type Fix = { note?: { vo: any; date: string; len: number }; noInvoice?: any; withInvoice?: any; inBatch?: any; draft?: any };
const fx: Fix = {};

test.describe('PRODUCTION #4065 billing screens (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(400_000);
  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext();
    tok = (await prodLogin(rq)).token;
    // Row 1: the longest recent session note (≥ 250 characters) on a VO.
    const at = (await get('/activities?itemsPerPage=1')).totalItems;
    for (let p = Math.ceil(at / 500); p >= Math.ceil(at / 500) - 8 && !fx.note; p--) {
      const a = ((await get(`/activities?itemsPerPage=500&page=${p}`)).member as any[]).filter((x) => (x.notes ?? '').length >= 250 && x.prescription);
      a.sort((x, y) => y.notes.length - x.notes.length);
      for (const x of a.slice(0, 5)) {
        const vo = (await get(`/prescriptions?id[]=${String(x.prescription['@id'] ?? x.prescription).split('/').pop()}`)).member[0];
        if (vo) { fx.note = { vo, date: de(x.date), len: x.notes.length }; break; }
      }
    }
    // Row 2: validated VOs — no package without invoice, no package with invoice, in a package.
    const vt = (await get('/prescriptions?validationStatus=validated&itemsPerPage=1')).totalItems;
    for (let p = Math.ceil(vt / 100); p >= 1 && !(fx.noInvoice && fx.withInvoice && fx.inBatch); p--) {
      for (const v of (await get(`/prescriptions?validationStatus=validated&itemsPerPage=100&page=${p}`)).member as any[]) {
        // The window opens only with no invoice or an unsent draft; a sent invoice is refused with a toast.
        const draftOrNone = !v.invoice || v.invoice.status === 'not_sent';
        if (v.billingBatchCount === 0 && !v.invoice && !fx.noInvoice) fx.noInvoice = v;
        if (v.billingBatchCount === 0 && v.invoice?.status === 'not_sent' && !fx.withInvoice) fx.withInvoice = v;
        if (v.billingBatchCount > 0 && draftOrNone && !fx.inBatch) fx.inBatch = v;
      }
      if (Math.ceil(vt / 100) - p > 40) break;
    }
    // Row 3: a not-sent copayment draft on a GKV VO (same group); production has no cross-group draft (checked below).
    const inv: any[] = []; const it = (await get('/invoices?itemsPerPage=1')).totalItems;
    for (let p = 1; p <= Math.ceil(it / 500); p++) inv.push(...(await get(`/invoices?itemsPerPage=500&page=${p}&groups[]=invoice-list:read`)).member);
    const drafts = inv.filter((i) => i.status === 'not_sent' && i.invoiceType !== 'storno');
    const cross: string[] = [];
    for (const d of drafts) {
      const vo = (await get(`/prescriptions?id[]=${String(d.prescription?.['@id'] ?? d.prescription).split('/').pop()}`)).member[0];
      if (!vo) continue;
      const group = ['private', 'privat_basis'].includes(vo.insuranceType) ? 'pkv' : 'copayment';
      if (group !== d.invoiceType) cross.push(`${d.invoiceNumber} (${d.invoiceType}) on ${vo.prescriptionId} (${vo.insuranceType})`);
      else if (!fx.draft && d.invoiceType === 'copayment' && (await get(`/prescriptions?copaymentBilling=true&exact[prescriptionId]=${vo.prescriptionId}&itemsPerPage=1`)).totalItems) fx.draft = { vo, invoice: d };
    }
    for (const d of drafts) {
      if (fx.withInvoice && fx.inBatch) break;
      const vo = (await get(`/prescriptions?id[]=${String(d.prescription?.['@id'] ?? d.prescription).split('/').pop()}`)).member[0];
      if (vo?.validationStatus !== 'validated') continue;
      if (vo.billingBatchCount === 0 && !fx.withInvoice) fx.withInvoice = vo;
      if (vo.billingBatchCount > 0 && !fx.inBatch) fx.inBatch = vo;
    }
    (fx as any).cross = cross; (fx as any).drafts = drafts.length;
    console.log(`  fixtures: note ${fx.note ? `${fx.note.vo.prescriptionId} ${fx.note.date} (${fx.note.len} chars)` : '-'}; validated no package/no invoice ${fx.noInvoice?.prescriptionId ?? '-'}, no package/invoice ${fx.withInvoice?.prescriptionId ?? '-'} (${fx.withInvoice?.invoice?.invoiceNumber ?? ''}), in a package ${fx.inBatch?.prescriptionId ?? '-'}; drafts ${drafts.length}, cross-group ${cross.length}, same-group ${fx.draft?.vo.prescriptionId ?? '-'} ${fx.draft?.invoice.invoiceNumber ?? ''}`);
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('row 1 — a long session note wraps and shows in full; "Dauer" and "Preis (Tar. 1)" stay in view at 1440 px', {
    tag: ['@SuperAdmin', '@BillingScreens4065', '@ReadOnly'],
  }, async ({ browser }) => {
    test.skip(!fx.note, 'no recent long session note on production');
    const { ctx, page } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
    try {
      await openValidation(page, fx.note!.vo.id);
      const cells = page.getByText(fx.note!.date, { exact: true });
      for (let i = 0; i < (await cells.count()); i++) { const b = await cells.nth(i).boundingBox(); if (b && b.x < 600) { await cells.nth(i).click({ timeout: 15_000 }); break; } }
      await expect(page.getByText(/^Notiz: /).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(1_500);
      const g = await page.evaluate(() => {
        const note = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && /^Notiz: /.test((e.textContent || '').trim()) && (e as HTMLElement).getClientRects().length)
          .sort((a, b) => (b.textContent || '').length - (a.textContent || '').length)[0] as HTMLElement;
        const r = note.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(note).lineHeight) || 18;
        const head = (t: string) => { const e = [...document.querySelectorAll('body *')].find((x) => x.childElementCount === 0 && (x.textContent || '').trim() === t && (x as HTMLElement).getClientRects().length); const b = e?.getBoundingClientRect(); return b ? Math.round(b.right) : null; };
        let clip = false; for (let el: HTMLElement | null = note; el; el = el.parentElement) { const s = getComputedStyle(el); if (el.scrollWidth > el.clientWidth + 1 && s.overflowX !== 'visible') { clip = true; break; } }
        return { len: (note.textContent || '').length, lines: Math.round(r.height / lh), right: Math.round(r.right), sw: note.scrollWidth, cw: note.clientWidth, clip, dauer: head('Dauer'), preis: head('Preis (Tar. 1)'), doc: document.documentElement.scrollWidth };
      });
      console.log(`  ${fx.note!.vo.prescriptionId} ${fx.note!.date}: note ${g.len - 7} chars painted on ${g.lines} lines, right ${g.right}, cut ${g.sw > g.cw + 1}; "Dauer" ends ${g.dauer}, "Preis (Tar. 1)" ends ${g.preis}; document ${g.doc}`);
      expect(g.len - 'Notiz: '.length, 'the whole note is painted').toBe(fx.note!.len);
      expect(g.lines, 'the note wraps').toBeGreaterThan(1);
      expect(g.sw, 'not cut').toBeLessThanOrEqual(g.cw + 1);
      expect(g.right).toBeLessThanOrEqual(1440);
      for (const h of [g.dauer, g.preis]) { expect(h, 'column header painted').not.toBeNull(); expect(h!).toBeLessThanOrEqual(1440); }
    } finally { await ctx.close(); }
  });

  for (const c of [
    { key: 'noInvoice', label: 'no package, no invoice' },
    { key: 'withInvoice', label: 'no package, an invoice that stays' },
    { key: 'inBatch', label: 'in a package (unchanged text)' },
  ] as const) {
    test(`row 2 — reset window, ${c.label}`, { tag: ['@SuperAdmin', '@BillingScreens4065', '@ReadOnly'] }, async ({ browser }) => {
      const vo = fx[c.key];
      test.skip(!vo, `no validated VO "${c.label}" among the newest validated VOs on production`);
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1600, height: 1100 });
      try {
        await openValidation(page, vo.id);
        await page.getByText(RESET, { exact: true }).filter({ visible: true }).first().click({ timeout: 60_000 });
        const anchor = /Abrechnungsvalidierung zurücksetzen\?|wird zur Bearbeitung entsperrt/;
        await expect(page.getByText(anchor).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
        const texts = await dialogTexts(page, /wird zur Bearbeitung entsperrt/);
        const body = texts.find((t) => /wird zur Bearbeitung entsperrt/.test(t)) ?? '';
        console.log(`  ${vo.prescriptionId}: "${body}"`);
        await dialogButton(page, /wird zur Bearbeitung entsperrt/, 'Abbrechen').click({ timeout: 15_000 });
        if (c.key === 'noInvoice') expect(body).toBe('Die VO wird zur Bearbeitung entsperrt.');
        if (c.key === 'withInvoice') expect(body).toBe(`Rechnung ${vo.invoice.invoiceNumber} bleibt erhalten und die VO wird zur Bearbeitung entsperrt.`);
        if (c.key === 'inBatch') expect(body).toMatch(vo.invoice ? new RegExp(`^Die VO wird aus Abrechnungspaket [^\\s–—-]\\S* entfernt, Rechnung ${vo.invoice.invoiceNumber} bleibt erhalten und die VO wird zur Bearbeitung entsperrt\\.$`) : /^Die VO wird aus Abrechnungspaket [^\s–—-]\S* entfernt und die VO wird zur Bearbeitung entsperrt\.$/);
        expect(body, 'no dash where a package number belongs').not.toMatch(/Abrechnungspaket [–—-]/);
        expect(unexpected().filter((b) => !/check-billing-validation/.test(b)), 'no write but the blocked re-check').toEqual([]);
      } finally { await ctx.close(); }
    });
  }

  test('row 2 — the two no-package sentences ship in the served app (no live fixture is needed for this half)', {
    tag: ['@SuperAdmin', '@BillingScreens4065', '@ReadOnly'],
  }, async () => {
    const js = await appScripts();
    for (const t of ['confirm_no_batch:"Die VO wird zur Bearbeitung entsperrt."', 'confirm_no_batch_with_invoice:"Rechnung {{invoiceNumber}} bleibt erhalten und die VO wird zur Bearbeitung entsperrt."']) {
      console.log(`  ${t.split(':')[0]}: ${js.includes(t) ? 'shipped' : 'MISSING'}`);
      expect(js, t).toContain(t);
    }
  });

  test('row 3 — "Rechnungsentwurf ersetzen": a same-group draft keeps today\'s text; the cross-group text ships', {
    tag: ['@SuperAdmin', '@BillingScreens4065', '@ReadOnly'],
  }, async ({ browser }) => {
    const cross = (fx as any).cross as string[];
    console.log(`  not-sent drafts ${(fx as any).drafts}; billed under another insurance group than the VO has now: ${cross.length ? cross.join(', ') : 'none'}`);
    // The cross-group sentence is a frontend text: it must be in the served app.
    // The build escapes non-ASCII ("erhält" → "erh\\xe4lt"), so the escaped form is searched.
    const found = (await appScripts()).includes(CROSS_GROUP.replace('ä', '\\xe4')) ? 1 : 0;
    console.log(`  cross-group sentence in the served app scripts: ${found}`);
    expect(found, 'the new cross-group text is deployed').toBeGreaterThan(0);
    test.skip(!fx.draft, 'no same-group copayment draft listed on Zuzahlungsverwaltung');
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1920, height: 1080 });
    try {
      await page.goto('/billing', { waitUntil: 'domcontentloaded' });
      await page.getByText(/^Zuzahlungsverwaltung/).first().click({ timeout: 180_000 });
      await page.getByText(/Archivierte VOs ausblenden/).first().waitFor({ timeout: 180_000 });
      await page.getByText('Alle', { exact: true }).first().click({ timeout: 120_000 });
      await page.waitForTimeout(3_000);
      const box = page.getByPlaceholder(/Rechnungs-Nr\. suchen/).filter({ visible: true }).first();
      await box.fill(fx.draft.vo.prescriptionId, { timeout: 60_000 }); await box.press('Enter');
      await expect(page.getByText(fx.draft.vo.prescriptionId, { exact: true }).first()).toBeVisible({ timeout: 120_000 });
      await page.waitForTimeout(2_000);
      await page.getByText('Rechnung neu erstellen', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await expect(page.getByText(/^Rechnungsentwurf ersetzen$/).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(2_000);
      const texts = redact(await dialogTexts(page, /^Rechnungsentwurf ersetzen$/));
      console.log(`  ${fx.draft.vo.prescriptionId} ${fx.draft.invoice.invoiceNumber}: ${texts.join(' | ')}`);
      await dialogButton(page, /^Rechnungsentwurf ersetzen$/, 'Abbrechen').click({ timeout: 15_000 });
      expect(texts).toContain(SAME_GROUP);
      expect(texts.join(' ')).not.toContain(CROSS_GROUP);
      expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  test('row 4 — an empty VO Slip search says "Keine Treffer" under the headings', {
    tag: ['@SuperAdmin', '@BillingScreens4065', '@ReadOnly'],
  }, async ({ browser }) => {
    const vo = fx.noInvoice ?? fx.withInvoice ?? fx.note?.vo;
    const { ctx, page } = await signedInReadOnly(browser, rq, { width: 1600, height: 1100 });
    try {
      await openValidation(page, vo.id);
      await page.getByText('VO Nr oder Upload ID suchen...', { exact: true }).first().click({ timeout: 30_000 });
      await page.locator('input:visible').last().fill('ZZQ-4065-KEIN');
      await expect(page.getByText('Keine Treffer', { exact: true }).filter({ visible: true }).first(), '"Keine Treffer"').toBeVisible({ timeout: 30_000 });
      const g = await page.evaluate(() => {
        const at = (t: string) => { const e = [...document.querySelectorAll('body *')].find((x) => x.childElementCount === 0 && (x.textContent || '').trim().toUpperCase() === t.toUpperCase() && (x as HTMLElement).getClientRects().length); return e ? Math.round(e.getBoundingClientRect().y) : null; };
        return { head: at('VO NR'), empty: at('Keine Treffer') };
      });
      console.log(`  ${vo.prescriptionId}: "VO NR" at y ${g.head}, "Keine Treffer" at y ${g.empty}`);
      if (g.head != null) expect(g.empty!, 'under the headings').toBeGreaterThan(g.head);
      await page.keyboard.press('Escape');
    } finally { await ctx.close(); }
  });
});
