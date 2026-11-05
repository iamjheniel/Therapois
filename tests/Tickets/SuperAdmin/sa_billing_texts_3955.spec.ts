import { test, expect } from '../../fixtures/session';
import {
  BillingTextsApi,
  TEXT,
  dialogButton,
  dialogTexts,
  leaves,
  searchBilling,
  tickRow,
  watchToasts,
} from '../../../Pages/superadmin/sa.billing-texts.page';
import { BillingArchivedTabsPage } from '../../../Pages/superadmin/sa.billing-archived-tabs.page';
import { mintUiSession, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3955 (commit `0e013c2061`, Ref #3955) — billing texts say what really happens.
 *
 * NOTHING IRREVERSIBLE IS DONE. Cancelling an invoice creates a credit note number that is never
 * released, so:
 *  - AC1 reads the credit notes that ALREADY exist (the PM's post-fix S1026-2/-3/-4 and S126-16, the
 *    pre-fix S126-8 as the "before"), plus a sweep of every credit note on staging;
 *  - AC2 opens the REAL cancel window on real invoices and reads it, but the confirm's
 *    `POST /invoices/{id}/cancel` is answered in the browser (`page.route`) — it never reaches the server;
 *  - AC4 feeds the Regenerate dialog a stale or a live Gesellschaft by rewriting responses in the
 *    browser; no Gesellschaft is changed and the dialog is never confirmed;
 *  - AC5 drives the VO form with every write aborted in the browser;
 *  - AC6 clicks a "Rechnung erstellen" the SERVER must refuse — a refusal writes nothing, and that no
 *    invoice appeared is re-read afterwards.
 * AC3's reset button is checked to be offered and to open its question, which is answered "Nein".
 */

/**
 * Picks a Versicherungsart on the VO form. The options paint as radio rows (no flatlist), which the
 * shared VoFormPage helper waits for forever — `actionTimeout` is 0, so every click here is bounded.
 */
async function pickInsurance(page: any, label: string) {
  // The field is a button named "Versicherungsart: <value>"; a text/xpath route can land on another control.
  const field = page.getByRole('button', { name: /^Versicherungsart: / }).first();
  await field.click({ timeout: 30_000 });
  await page.getByText(label, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  // On an existing VO with sessions the form first asks "Behandlungen neu bepreisen?" (#3562). Its "Ja"
  // only changes the form — the repricing happens on save, and every save is aborted by the caller.
  const reprice = page.getByText('Behandlungen neu bepreisen?', { exact: true });
  if (await reprice.isVisible({ timeout: 8_000 }).catch(() => false)) {
    await page.getByText('Ja', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  }
  await expect(page.getByRole('button', { name: `Versicherungsart: ${label}` }).first(), `Versicherungsart is now ${label}`).toBeVisible({ timeout: 15_000 });
}

const ADMIN = STAGING_CREDENTIALS.admin;
const SA = STAGING_CREDENTIALS.superadmin;

/** AC1: credit notes created AFTER the fix (by the PM's run, 12 Oct) and the pre-fix "before". */
const CREDIT_NOTES = [
  { vo: '116003-1', original: 'R1026-4', storno: 'S1026-2', kind: 'PKV', copayment: false },
  { vo: '116007-1', original: 'R1026-8', storno: 'S1026-3', kind: 'Privat Basis', copayment: false },
  { vo: '116008-1', original: 'R1026-44', storno: 'S1026-4', kind: 'copayment', copayment: true },
  { vo: '3899-13', original: 'R126-86', storno: 'S126-16', kind: 'PKV, Not Sent but in DATEV', copayment: false },
];
const PRE_FIX = { vo: '100114-1', original: 'R126-145', storno: 'S126-8' };

test.describe('#3955 billing texts say what really happens', () => {
  test.describe.configure({ mode: 'serial' });

  let api: BillingTextsApi;
  test.beforeAll(async ({ playwright }) => {
    api = new BillingTextsApi(await playwright.request.newContext());
  });

  test('DEPLOYED — the served bundle carries the new texts, and the preview serves a live Gesellschaft', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ request }) => {
    const index = await (await request.get('https://staging.therapios.de/')).text();
    const entry = index.match(/src="(\/_expo\/static\/js\/web\/entry-[^"]+\.js)"/)![1];
    const js = await (await request.get(`https://staging.therapios.de${entry}`, { timeout: 120_000 })).text();
    // The bundle escapes non-ASCII (`für` → `f\xfcr`), so compare on an escaped copy too.
    const esc = (s: string) => s.replace(/[\u0080-￿]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
    const has = (s: string) => js.includes(s) || js.includes(esc(s));
    const found = {
      message_no_storno: has(TEXT.cancelMsgNoStorno),
      success_no_storno: has(TEXT.successNoStorno),
      success_german: has('Stornorechnung {{number}} erstellt (Nicht gesendet).'),
      success_english_tail_gone_de: !js.includes('Rechnung storniert. Stornorechnung {{number}} erstellt (Not Sent).'),
      locked_banner_de: has(TEXT.bannerDe),
      locked_banner_en: has(TEXT.bannerEn),
      not_eligible_reason: has('Die VO erfüllt die Voraussetzungen nicht mehr.'),
    };
    console.log(`[#3955] ${entry}: ${JSON.stringify(found)}`);
    for (const [k, v] of Object.entries(found)) expect(v, k).toBe(true);

    // API half: the regenerate preview carries `billingEntity` read live from the Gesellschaft.
    const [complete, incomplete] = await api.billingRows(['6351-3', '115300-1']).then((r) => ['6351-3', '115300-1'].map((n) => r.find((x) => x.prescriptionId === n)));
    const a = await api.regenerationPreview(complete.id);
    const b = await api.regenerationPreview(incomplete.id);
    console.log(`[#3955] preview 6351-3: ${a.status} ${JSON.stringify(a.body?.billingEntity)}; 115300-1: ${b.status} ${JSON.stringify(b.body?.billingEntity)}`);
    expect(a.status).toBe(200);
    expect(a.body.billingEntity).toEqual({ name: complete.billingEntity.name, missingBillingFields: [] });
    if (b.status === 200) expect(b.body.billingEntity?.missingBillingFields).toEqual(['iban', 'bic', 'address', 'phone']);
  });

  test('AC1 — post-fix credit notes: PKV and Privat Basis name the cancelled invoice without copayment wording; copayment unchanged', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const rows = await api.billingRows([...CREDIT_NOTES.map((c) => c.vo), PRE_FIX.vo]);
    for (const c of CREDIT_NOTES) {
      const vo = rows.find((r) => r.prescriptionId === c.vo);
      const inv = (await api.invoicesOf(vo.id)).find((i) => i.invoiceNumber === c.original);
      expect(inv, `${c.original} exists`).toBeTruthy();
      const text = await api.stornoText(inv.id);
      const heading = text.match(/Stornierung der [^.]*? für/)?.[0] ?? '';
      const sentence = text.match(/Die stornierte Rechnung betraf die .*?umfassend:/)?.[0] ?? '';
      console.log(`[#3955] ${c.storno} (${c.kind}, cancels ${c.original}, VO ${c.vo}): "${heading} …" | "${sentence.slice(0, 90)}…"`);
      expect(text, `${c.storno} is the credit note of ${c.original}`).toContain(`Stornorechnung ${c.storno}`);
      if (c.copayment) {
        expect(heading).toBe('Stornierung der Zuzahlung zur Heilmittelbehandlung für');
        expect(sentence).toMatch(/^Die stornierte Rechnung betraf die Zuzahlung zur Heilmittelbehandlung auf Grundlage der ärztlichen Verordnung \(116008-1\)/);
      } else {
        expect(heading).toBe(`Stornierung der Rechnung ${c.original} für`);
        expect(sentence).toMatch(new RegExp(`^Die stornierte Rechnung betraf die Heilmittelbehandlung auf Grundlage der ärztlichen Verordnung \\(${c.vo}\\)`));
        expect(text, `${c.storno}: no copayment wording anywhere`).not.toContain('Zuzahlung');
      }
    }
    // The "before": S126-8 (PKV, 4 Oct, pre-fix) keeps its stored wording — Out of Scope: never re-rendered.
    const pre = rows.find((r) => r.prescriptionId === PRE_FIX.vo);
    const preInv = (await api.invoicesOf(pre.id)).find((i) => i.invoiceNumber === PRE_FIX.original);
    const preText = await api.stornoText(preInv.id);
    console.log(`[#3955] pre-fix ${PRE_FIX.storno} (PKV): ${preText.match(/Stornierung der [^.]*? für/)?.[0]}`);
    expect(preText).toContain('Stornierung der Zuzahlung zur Heilmittelbehandlung für');
  });

  test('AC1 at scale — every credit note on staging, by the kind of invoice it cancels', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    const all = await api.allInvoices();
    const stornos = all.filter((i) => i.invoiceType === 'storno');
    const byId = new Map(all.map((i) => [i.id, i]));
    const out: { storno: string; created: string; kind: string; wording: 'copayment' | 'names-invoice' | 'other'; ok: boolean }[] = [];
    for (const s of stornos) {
      const item = await api.get(`/invoices/${s.id}`);
      const origId = Number(String(item.originalInvoice?.['@id'] ?? item.originalInvoice).match(/(\d+)$/)?.[1]);
      const orig = byId.get(origId);
      if (!orig) continue;
      const text = await api.stornoText(origId).catch(() => '');
      if (!text) continue;
      const wording = /Stornierung der Zuzahlung zur Heilmittelbehandlung für/.test(text) ? 'copayment'
        : new RegExp(`Stornierung der Rechnung ${orig.invoiceNumber} für`).test(text) ? 'names-invoice' : 'other';
      const ok = orig.invoiceType === 'copayment' ? wording === 'copayment' : wording === 'names-invoice' && !text.includes('Zuzahlung');
      out.push({ storno: s.invoiceNumber, created: String(s.createdAt).slice(0, 16), kind: orig.invoiceType, wording, ok });
    }
    out.sort((a, b) => a.created.localeCompare(b.created));
    for (const o of out) console.log(`[#3955]   ${o.created} ${o.storno.padEnd(9)} cancels ${o.kind.padEnd(9)} wording ${o.wording.padEnd(13)} ${o.ok ? 'OK' : 'old/wrong'}`);
    // Credit notes are stored at creation (#3332), so the rule must hold for every one created after the
    // FIRST correct non-copayment note — and none may be correct before the fix existed (2026-10-06).
    const firstFixed = out.find((o) => o.kind !== 'copayment' && o.wording === 'names-invoice');
    expect(firstFixed, 'at least one post-fix PKV/Privat Basis credit note exists').toBeTruthy();
    expect(firstFixed!.created >= '2026-10-06').toBe(true);
    const after = out.filter((o) => o.created >= firstFixed!.created);
    console.log(`[#3955] ${out.length} credit notes; since ${firstFixed!.created}: ${after.length}, ${after.filter((o) => !o.ok).length} wrong`);
    expect(after.filter((o) => !o.ok).map((o) => o.storno)).toEqual([]);
    expect(out.filter((o) => o.kind === 'copayment' && o.wording !== 'copayment').map((o) => o.storno), 'copayment credit notes never changed').toEqual([]);
  });

  /** Opens the cancel window for one VO's invoice on a billing tab, reads it, optionally confirms against a stubbed response. */
  async function cancelWindow(page: any, tab: 'PKV-Abrechnung' | 'Zuzahlungsverwaltung', vo: string, stub?: { stornoNumber: string | null }) {
    let reached = 0;
    await page.route('**/invoices/*/cancel', async (route: any) => {
      reached++;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stornoId: stub?.stornoNumber ? 999999 : null, stornoNumber: stub?.stornoNumber ?? null }) });
    });
    const writes: string[] = [];
    page.on('request', (r: any) => { if (r.method() !== 'GET' && r.url().includes('api.staging')) writes.push(`${r.method()} ${r.url().replace(/^https:\/\/[^/]+/, '')}`); });
    await BillingArchivedTabsPage.openBillingTab(page, tab, ADMIN);
    await searchBilling(page, vo);
    await tickRow(page, vo);
    await page.getByText('Rechnung stornieren', { exact: true }).filter({ visible: true }).first().click({ timeout: 15_000 });
    const anchor = /^Wählen Sie einen Grund für die Stornierung/;
    await expect(page.getByText(anchor).first()).toBeVisible({ timeout: 30_000 });
    const texts = await dialogTexts(page, anchor);
    // The window's TITLE is also "Rechnung stornieren", so the confirm button is read by position:
    // the control painted right after "Abbrechen".
    const button = texts[texts.indexOf('Abbrechen') + 1];
    let toasts: string[] = [];
    if (stub) {
      const read = await watchToasts(page);
      await page.getByText('Grund auswählen', { exact: true }).last().click({ timeout: 15_000 });
      await page.getByText('Doppelte Rechnungsstellung', { exact: true }).last().click({ timeout: 15_000 });
      // The dialog is a portal painted after the bulk bar and its title, so its button is the LAST visible one.
      await page.getByText(button, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
      await expect.poll(async () => reached, { timeout: 30_000, message: 'the confirm sent its cancel request' }).toBe(1).catch((e) => { console.log('[#3955] writes seen:', JSON.stringify(writes)); throw e; });
      await expect.poll(read, { timeout: 30_000 }).not.toEqual([]);
      toasts = await read();
    } else {
      await dialogButton(page, anchor, 'Abbrechen').click({ timeout: 15_000 });
    }
    return { texts, button, toasts, reached };
  }

  test('AC2 row 1 — PKV-Abrechnung, Not Sent and never in DATEV: window and button promise no credit note; message has no blank number', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const [row] = await api.billingRows(['6351-3']);
    console.log(`[#3955] 6351-3: invoice ${row.invoice?.invoiceNumber} ${row.invoice?.status}, datevSyncedAt ${row.invoice?.datevSyncedAt ?? 'null'}`);
    expect(row.invoice.status).toBe('not_sent');
    expect(row.invoice.datevSyncedAt ?? null).toBeNull();
    const r = await cancelWindow(page, 'PKV-Abrechnung', '6351-3', { stornoNumber: null });
    console.log(`[#3955] window: ${JSON.stringify(r.texts)}`);
    console.log(`[#3955] toast: ${JSON.stringify(r.toasts)}; cancel requests answered in the browser: ${r.reached}`);
    expect(r.texts).toContain(TEXT.cancelMsgNoStorno);
    expect(r.button, 'the confirm button').toBe(TEXT.confirmNoStorno);
    // "…keine Stornorechnung erstellt" is the required wording, so the check is for a PROMISE of one.
    expect(r.texts, 'no "Storno erstellen" anywhere').not.toContain(TEXT.confirm);
    expect(r.texts.some((t) => /wird automatisch eine Stornorechnung erstellt/.test(t)), 'nothing promises a credit note').toBe(false);
    expect(r.toasts).toContain(TEXT.successNoStorno);
    expect(r.reached).toBe(1);
    const [after] = await api.billingRows(['6351-3']);
    expect(after.invoice.status, 'the invoice was not touched').toBe('not_sent');
  });

  test('AC2 row 1 — Zuzahlungsverwaltung shows the same window for a Not Sent copayment invoice', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const b = await api.get(`/prescriptions?groups[]=billing:read&itemsPerPage=50&copaymentBilling[invoiceStatus]=not_sent&copaymentBilling[hideArchived]=true`);
    const row = (b.member ?? []).find((v: any) => v.invoice && !v.invoice.datevSyncedAt);
    expect(row, 'a Not Sent copayment invoice never passed to DATEV').toBeTruthy();
    console.log(`[#3955] copayment fixture ${row.prescriptionId} / ${row.invoice.invoiceNumber}`);
    const r = await cancelWindow(page, 'Zuzahlungsverwaltung', row.prescriptionId, { stornoNumber: null });
    console.log(`[#3955] window: ${JSON.stringify(r.texts)}; toast ${JSON.stringify(r.toasts)}`);
    expect(r.texts).toContain(TEXT.cancelMsgNoStorno);
    expect(r.button, 'the confirm button').toBe(TEXT.confirmNoStorno);
    expect(r.toasts).toContain(TEXT.successNoStorno);
    const [after] = await api.billingRows([row.prescriptionId]);
    expect(after.invoice.status).toBe('not_sent');
  });

  test('AC2 row 2 — Not Sent but already in DATEV: credit-note wording; the message names the number in German', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const [row] = await api.billingRows(['7548-5']);
    console.log(`[#3955] 7548-5: invoice ${row.invoice?.invoiceNumber} ${row.invoice?.status}, datevSyncedAt ${row.invoice?.datevSyncedAt}`);
    expect(row.invoice.status).toBe('not_sent');
    expect(row.invoice.datevSyncedAt, 'the discriminating fixture: Not Sent yet in DATEV').toBeTruthy();
    const r = await cancelWindow(page, 'PKV-Abrechnung', '7548-5', { stornoNumber: 'S9999-1' });
    console.log(`[#3955] window: ${JSON.stringify(r.texts)}; toast ${JSON.stringify(r.toasts)}`);
    expect(r.texts).toContain(TEXT.cancelMsg);
    expect(r.button, 'the confirm button').toBe(TEXT.confirm);
    expect(r.toasts).toContain(TEXT.success('S9999-1'));
    expect(r.toasts.join(' ')).not.toContain('Not Sent');
    const [after] = await api.billingRows(['7548-5']);
    expect(after.invoice.status).toBe('not_sent');
  });

  test('AC2 row 2 — a sent invoice: credit-note wording and "Storno erstellen" (window read, then Abbrechen)', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const [row] = await api.billingRows(['99816-1']);
    expect(row.invoice.status).toBe('sent');
    const r = await cancelWindow(page, 'PKV-Abrechnung', '99816-1');
    console.log(`[#3955] 99816-1 / ${row.invoice.invoiceNumber} (sent) window: ${JSON.stringify(r.texts)}`);
    expect(r.texts).toContain(TEXT.cancelMsg);
    expect(r.button, 'the confirm button').toBe(TEXT.confirm);
    expect(r.reached).toBe(0);
  });

  test('AC3 — validation screen of a validated VO: regular Admin reads the Admins banner; Super Admin none; reset still offered', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page, browser }) => {
    test.setTimeout(600_000);
    const [vo] = await api.billingRows(['116003-1']);
    expect(vo.validationStatus).toBe('validated');
    await page.route(/api\.staging\.therapios\.de\/.*reset-billing-validation/, (r) => r.abort());
    await mintUiSession(page, ADMIN);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`/billing/validate/${vo.id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(TEXT.bannerDe).first()).toBeVisible({ timeout: 120_000 });
    const l = await leaves(page);
    console.log(`[#3955] Admin, /billing/validate/${vo.id} (116003-1): banner "${l.find((t) => t.startsWith('Diese VO ist gesperrt'))}"`);
    expect(l.some((t) => t.includes(TEXT.bannerOldDe))).toBe(false);
    const reset = page.getByText('Abrechnungsvalidierung zurücksetzen', { exact: true }).filter({ visible: true }).first();
    await expect(reset).toBeVisible({ timeout: 30_000 });
    await reset.click({ timeout: 15_000 });
    const question = await page.getByText(/^(Ja|Nein)$/).filter({ visible: true }).count();
    console.log(`[#3955] reset opens its question (Ja/Nein visible: ${question})`);
    expect(question).toBeGreaterThan(0);
    await page.getByText('Nein', { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 }).catch(() => page.keyboard.press('Escape'));

    // Super Admin: no banner.
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1920, height: 1080 } });
    const sa = await ctx.newPage();
    await mintUiSession(sa, SA);
    await sa.goto(`/billing/validate/${vo.id}`, { waitUntil: 'domcontentloaded' });
    await expect(sa.getByText('Abrechnungsvalidierung zurücksetzen', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    await sa.waitForTimeout(3000);
    const sl = await leaves(sa);
    console.log(`[#3955] Super Admin: banner present ${sl.some((t) => t.startsWith('Diese VO ist gesperrt'))}`);
    expect(sl.some((t) => t.startsWith('Diese VO ist gesperrt'))).toBe(false);
    await ctx.close();
    const [after] = await api.billingRows(['116003-1']);
    expect(after.validationStatus, 'nothing was reset').toBe('validated');
  });

  /** Opens "Rechnung neu erstellen" for a VO on PKV-Abrechnung and returns the dialog's texts and its confirm state. */
  async function regenerateDialog(page: any, vo: string) {
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung', ADMIN);
    await searchBilling(page, vo);
    const preview = page.waitForResponse((r: any) => r.url().includes('invoice-regeneration-preview'), { timeout: 120_000 });
    await page.getByText('Rechnung neu erstellen', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
    await preview;
    await page.waitForTimeout(2500);
    const anchor = /^(Rechnungsentwurf ersetzen|Rechnung neu erstellen)$/;
    const texts = await dialogTexts(page, anchor);
    const blocked = texts.find((t) => t.startsWith('Rechnung kann nicht erstellt werden')) ?? null;
    const confirm = page.getByText(/^(Entwurf ersetzen|Rechnung stornieren & neu erstellen)$/).filter({ visible: true }).last();
    const disabled = await confirm.evaluate((e: Element) => {
      let el: Element | null = e;
      while (el) { if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) return true; el = el.parentElement; }
      return false;
    });
    return { texts, blocked, disabled };
  }

  test('AC4 — the Regenerate dialog shows the Gesellschaft as it is NOW: a stale "missing" copy is overruled by the live preview', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const VO = '6351-3';
    // Never confirm: abort any write the dialog could send.
    await page.route(/api\.staging\.therapios\.de\/.*(generate-invoice|regenerate|\/cancel)/, (r) => r.abort());
    // The STALE copy: the billing list (what the persisted cache holds) says the Gesellschaft misses all four.
    let staleRows = 0;
    await page.route(/api\.staging\.therapios\.de\/prescriptions\?.*billing/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      for (const m of body.member ?? []) {
        if (m.prescriptionId === VO && m.billingEntity) { m.billingEntity = { ...m.billingEntity, missingBillingFields: ['iban', 'bic', 'address', 'phone'] }; staleRows++; }
      }
      await route.fulfill({ response: res, json: body });
    });
    const d = await regenerateDialog(page, VO);
    const title = (await leaves(page)).includes('Rechnungsentwurf ersetzen');
    console.log(`[#3955] stale list (rows rewritten: ${staleRows}) + live preview: dialog "Rechnungsentwurf ersetzen" open ${title}, block ${JSON.stringify(d.blocked)}, confirm disabled ${d.disabled}`);
    expect(staleRows, 'the stale copy really reached the row').toBeGreaterThan(0);
    expect(title).toBe(true);
    expect(d.blocked, 'the live (complete) Gesellschaft decides: no block').toBeNull();
    expect(d.disabled, 'confirm enabled').toBe(false);
  });

  test('AC4 — still missing: the dialog lists exactly the details missing now, with confirm disabled', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const VO = '6351-3';
    const [row] = await api.billingRows([VO]);
    await page.route(/api\.staging\.therapios\.de\/.*(generate-invoice|regenerate|\/cancel)/, (r) => r.abort());
    // The LIVE answer now says two details are missing (what a fixed-but-not-quite Gesellschaft looks like).
    await page.route(/invoice-regeneration-preview/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.billingEntity = { name: row.billingEntity.name, missingBillingFields: ['bic', 'phone'] };
      await route.fulfill({ response: res, json: body });
    });
    const d = await regenerateDialog(page, VO);
    console.log(`[#3955] live preview missing BIC+phone: block ${JSON.stringify(d.blocked)}, confirm disabled ${d.disabled}`);
    // The app joins with an em dash ("— BIC, Telefon"); the PM's notes transcribe it as "-".
    expect(d.blocked).toMatch(new RegExp(`^Rechnung kann nicht erstellt werden\\. ${row.billingEntity.name}: fehlende Angaben [-—] BIC, Telefon$`));
    expect(d.disabled).toBe(true);
  });

  test('AC5 — an existing Fertig Behandelt VO switched to PKV says nothing about For Review; a new PKV VO still does', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const [vo] = await api.billingRows(['116035-1']);
    const patientId = Number(String(vo.patient?.['@id'] ?? vo.patient?.id ?? vo.patient).match(/(\d+)$/)?.[1]);
    const honos = (await api.get(`/honos?patient=${patientId}&itemsPerPage=20`)).member ?? [];
    console.log(`[#3955] 116035-1: ${vo.treatmentStatus}, ${vo.insuranceType}; patient ${patientId} Honos ${JSON.stringify(honos.map((h: any) => h.status))}`);
    expect(vo.treatmentStatus).toBe('Fertig Behandelt');
    expect(honos.some((h: any) => h.status === 'signed')).toBe(false);

    // Every write is aborted in the browser; only sign-in and the transient previews may pass.
    const aborted: string[] = [];
    const guard = async (route: any) => {
      const req = route.request();
      if (req.method() === 'GET' || /\/auth$|token\/refresh|preview-creation-validation|detect-lhb-bvb|duplicate-check/.test(req.url())) return route.continue();
      aborted.push(`${req.method()} ${req.url().replace(/^https:\/\/[^/]+/, '')}`);
      return route.abort();
    };
    // A fresh context with ONLY the Admin's session: on the project's page the saved Super Admin token
    // can win the race and the form opens as the wrong user (seen: avatar "SJ", skeleton never left).
    const ctx1 = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1920, height: 1080 } });
    const page = await ctx1.newPage();
    await page.route(/api\.staging\.therapios\.de\//, guard);
    await mintUiSession(page, ADMIN);
    await page.goto(`/vo-management/${vo.id}/edit`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Speichern', { exact: true }).first()).toBeVisible({ timeout: 180_000 });
    await expect(page.getByText(/^Versicherungsart/).first()).toBeVisible({ timeout: 60_000 });
    const before = await leaves(page);
    expect(before.some((t) => t.includes(TEXT.hono)), 'no Hono message before the switch').toBe(false);
    await pickInsurance(page, 'PKV');
    await page.waitForTimeout(3000);
    const edit = await leaves(page);
    console.log(`[#3955] edit form after GKV -> PKV: PKV shown ${edit.includes('PKV')}; Hono message ${edit.some((t) => t.includes(TEXT.hono))}; status leaves ${JSON.stringify(edit.filter((t) => /^(Fertig Behandelt|Zur Prüfung)$/.test(t)))}; aborted ${JSON.stringify(aborted)}`);
    expect(edit).toContain('PKV');
    expect(edit.some((t) => t.includes(TEXT.hono)), 'no "Hono nicht unterschrieben" on the edit form').toBe(false);
    expect(edit).toContain('Fertig Behandelt');

    // Control: a NEW VO for the same patient, PKV — the form really sets "Zur Prüfung" and says so.
    // Its own context: the minted refresh token is single-use, so a second navigation needs a fresh one.
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1920, height: 1080 } });
    const p2 = await ctx.newPage();
    await p2.route(/api\.staging\.therapios\.de\//, guard);
    await mintUiSession(p2, ADMIN);
    await p2.goto('/vo-management/add', { waitUntil: 'domcontentloaded' });
    await p2.getByTestId('vo-patient-select').click({ timeout: 120_000 });
    await p2.locator('input:visible').last().fill('Honolos');
    // The picker shows the patient NUMBER (the VO number's prefix), not the API id (#3790's trap).
    const patientNumber = vo.prescriptionId.split('-')[0];
    await p2.getByText(new RegExp(`ID:? ?${patientNumber}\\b`)).first().click({ timeout: 60_000 });
    await p2.getByTestId('vo-step-continue').click({ timeout: 30_000 });
    await expect(p2.getByText(/^Versicherungsart/).first()).toBeVisible({ timeout: 120_000 });
    await pickInsurance(p2, 'PKV');
    await expect.poll(async () => (await leaves(p2)).some((t) => t.includes(TEXT.hono)), { timeout: 30_000 }).toBe(true);
    const add = await leaves(p2);
    console.log(`[#3955] new VO for patient ${vo.prescriptionId.split('-')[0]}, PKV: "${add.find((t) => t.includes(TEXT.hono))}"; VO-Status leaves ${JSON.stringify(add.filter((t) => /^(Zur Prüfung|Aktiv)$/.test(t)))}; aborted ${JSON.stringify(aborted)}`);
    await ctx.close();
    await ctx1.close();
    const [after] = await api.billingRows(['116035-1']);
    expect(after.treatmentStatus, 'nothing saved').toBe('Fertig Behandelt');
    expect(after.insuranceType).toBe(vo.insuranceType);
  });

  test('AC6 — a refused "Rechnung erstellen" gives the row\'s reason (PKV: zero revenue; copayment: missing details)', {
    tag: ['@SuperAdmin', '@BillingTexts3955', '@ReadOnly'],
  }, async ({ page, browser }) => {
    test.setTimeout(600_000);
    const cases = [
      { tab: 'PKV-Abrechnung' as const, vo: '116036-1' },
      { tab: 'Zuzahlungsverwaltung' as const, vo: '115300-1' },
    ];
    for (const c of cases) {
      const [row] = await api.billingRows([c.vo]);
      const before = await api.invoicesOf(row.id);
      console.log(`[#3955] ${c.vo}: row errors ${JSON.stringify(row.invoiceErrors)}, Gesellschaft ${JSON.stringify(row.billingEntity)}, invoices ${before.length}`);
      expect(before.length, `${c.vo} holds no invoice — the refusal is the expected answer`).toBe(0);
      const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1920, height: 1080 } });
      const p = await ctx.newPage();
      const statuses: string[] = [];
      p.on('response', async (r) => { if (r.url().includes('generate-invoice')) statuses.push(`${r.status()} ${await r.text().catch(() => '')}`.slice(0, 220)); });
      await BillingArchivedTabsPage.openBillingTab(p, c.tab, ADMIN);
      if (c.tab === 'Zuzahlungsverwaltung') await BillingArchivedTabsPage.openStatusTab(p, 'Alle');
      await searchBilling(p, c.vo);
      const rowLeaves = await leaves(p);
      const read = await watchToasts(p);
      await p.getByText('Rechnung erstellen', { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
      await expect.poll(read, { timeout: 60_000 }).not.toEqual([]);
      const toasts = await read();
      const rowReason = rowLeaves.find((t) => /^(Umsatz ist null|Fehlende Angaben: )/.test(t)) ?? '';
      console.log(`[#3955] ${c.tab} ${c.vo}: row reason "${rowReason}"; server ${JSON.stringify(statuses)}; toast ${JSON.stringify(toasts)}`);
      expect(statuses[0]?.startsWith('422'), 'the server refused').toBe(true);
      if (c.tab === 'PKV-Abrechnung') {
        expect(rowReason).toBe('Umsatz ist null');
        expect(toasts).toContain(`${TEXT.generateFailed}: Umsatz ist null`);
      } else {
        expect(rowReason).toBe('Fehlende Angaben: IBAN, BIC, Adresse, Telefon');
        expect(toasts.some((t) => new RegExp(`^Rechnung kann nicht erstellt werden\\. ${row.billingEntity.name}: fehlende Angaben [-—] IBAN, BIC, Adresse, Telefon$`).test(t))).toBe(true);
      }
      expect((await api.invoicesOf(row.id)).length, 'still no invoice').toBe(0);
      await ctx.close();
    }
  });
});
