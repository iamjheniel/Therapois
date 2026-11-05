import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';
import { BillingArchivedTabsPage } from '../../../Pages/superadmin/sa.billing-archived-tabs.page';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { pdfDocText } from '../../../Pages/util/pdf-layout';

/**
 * RC 3.16 #3852 (commit `f0cf7a422e`, PR #3894, merged 2026-09-30) — the Zahlungserinnerung's
 * debt-collection paragraph after the bank details is the billing team's new text.
 *
 * WRITES, narrowly: every reminder download stores a dated copy on its invoice (#3713) and changes no
 * status. The single download uses the PM's test invoice R1026-1 (VO 116000-1); the bulk download pairs
 * it with 426-16 (VO 7753-1), the PM's AC2 invoice — so two invoices that already carry test letters.
 * AC2 and AC3 read letters that are ALREADY stored, so they write nothing.
 *
 * Text is read with `pdfDocText` — `pdfText` drops a line of exactly this letter (#3559).
 */

const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;
const SEARCH = 'VO-Nr., Patient, Empfänger oder Rechnungs-Nr. suchen...';

const NEW = 'Wir möchten Sie freundlich darauf hinweisen, dass Sie von uns keine weitere Erinnerung erhalten. Sollte der offene Betrag nicht bis zum genannten Zahlungsziel bei uns eingehen, müssten wir die Forderung leider an ein Inkassounternehmen übergeben. Die dadurch entstehenden Kosten werden Ihnen zusätzlich in Rechnung gestellt.';
const OLD = 'Bitte beachten Sie, dass wir bei Überschreitung des genannten Zahlungsziels berechtigt sind, die Forderung an ein Inkassounternehmen zu übergeben. Die dadurch entstehenden Kosten werden Ihnen zusätzlich in Rechnung gestellt.';

const SINGLE = { vo: '116000-1', invoice: 'R1026-1' };
const BULK_PARTNER = { vo: '7753-1', invoice: '426-16' };
/**
 * The bulk pair: both on page 1 of "Überfällig" (117 overdue invoices, 10 per page) and both already
 * carrying test letters from #3963 — 426-15 is PKV and R426-98 Privat Basis, so the pair covers both.
 */
const BULK = [{ vo: '6104-2', invoice: '426-15' }, { vo: '4207-2', invoice: 'R426-98' }];
/** Invoices that carry stored letters from both sides of the change (20 Sep … 13 Oct). */
const CENSUS = ['6104-2', '7753-1', '116000-1', '116001-1'];

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const deDate = (iso: string) => new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso));

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const H = { Authorization: `Bearer ${token}` };
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { ...H, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  /** The billing row's invoice with its stored letters (oldest first), as PKV-Abrechnung reads it. */
  const invoiceOf = async (vo: string) => (await get(`/prescriptions?prescriptionId[]=${vo}&groups[]=billing:read`)).member[0]?.invoice;
  /** A STORED letter's PDF text: the signed URL the screen opens, then the file itself. */
  const storedText = async (letterId: number) => {
    const { contentUrl } = await get(`/invoice_reminder_letters/${letterId}/signed-url`);
    const url = String(contentUrl).startsWith('http') ? contentUrl : `${API}${contentUrl}`;
    for (let i = 0; ; i++) {
      const r = await request.get(url, { headers: String(contentUrl).startsWith('http') ? {} : H, timeout: 120_000 }).catch(() => null);
      if (r?.ok()) return flat(pdfDocText(await r.body()));
      if (i >= 3) throw new Error(`letter ${letterId}: ${r?.status()}`);
      await new Promise((z) => setTimeout(z, 3000));
    }
  };
  return { get, invoiceOf, storedText };
}

/**
 * The debt-collection paragraph, read from AFTER the bank details. Anchored past "Verwendungszweck"
 * because the letter's OPENING sentence also starts "Wir möchten Sie freundlich …" ("… daran erinnern").
 */
function debtParagraph(text: string): string | null {
  const tail = text.slice(Math.max(0, text.indexOf('Verwendungszweck')));
  return tail.match(/(Wir möchten Sie freundlich darauf hinweisen[^]*?in Rechnung gestellt\.|Bitte beachten Sie, dass wir[^]*?in Rechnung gestellt\.)/)?.[0] ?? null;
}

async function searchPkv(page: Page, q: string) {
  const box = page.locator(`input[placeholder="${SEARCH}"]`).filter({ visible: true }).first();
  await box.fill(q, { timeout: 30_000 });
  await box.press('Enter');
  await expect(page.getByText(q, { exact: true }).first()).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(2_000);
}

test.describe('#3852 the Zahlungserinnerung carries the new debt-collection paragraph', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 single — "Zahlungserinnerung herunterladen" on an overdue invoice gives the new paragraph, word for word, and no old one', {
    tag: ['@SuperAdmin', '@ReminderDebtParagraph', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(400_000);
    const a = await api(request);
    const inv = await a.invoiceOf(SINGLE.vo);
    test.skip(inv.status !== 'overdue' || !!inv.remindedDate, `${SINGLE.invoice} no longer offers a reminder (${inv.status})`);
    const n0 = inv.reminderLetters.length;
    let reqUrl = '';
    page.on('request', (r) => { if (/\/invoices\/\d+\/reminder-letter(\?|$)/.test(r.url())) reqUrl = `${r.method()} ${r.url().replace(API, '')}`; });
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung', ADMIN);
    await BillingArchivedTabsPage.openStatusTab(page, 'Überfällig');
    await searchPkv(page, SINGLE.vo);
    // An attachment response has no readable body in Playwright — read the downloaded file.
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 120_000 }),
      page.getByLabel('Zahlungserinnerung herunterladen').first().click({ timeout: 30_000 }),
    ]);
    const pdf = readFileSync((await dl.path())!);
    const text = flat(pdfDocText(pdf));
    const para = debtParagraph(text);
    console.log(`[#3852] single: ${reqUrl} -> ${dl.suggestedFilename()} (${pdf.length} bytes); paragraph after the bank details: "${para}"`);
    expect(text).toContain(SINGLE.invoice);
    expect(para, 'the paragraph after the bank details').toBe(NEW);
    expect(text, 'the old paragraph is gone').not.toContain('berechtigt sind');
    expect(text.indexOf(NEW), 'it follows the bank details').toBeGreaterThan(text.indexOf('IBAN'));
    const after = await a.invoiceOf(SINGLE.vo);
    console.log(`[#3852] ${SINGLE.invoice}: status ${after.status}, stored letters ${n0} -> ${after.reminderLetters.length}`);
    expect(after.status, 'a download changes no status').toBe('overdue');
    expect(after.reminderLetters.length).toBe(n0 + 1);
  });

  test('AC1 bulk — "Zahlungserinnerungen" with two overdue invoices selected: both letters carry the new paragraph', {
    tag: ['@SuperAdmin', '@ReminderDebtParagraph', '@Mutating'],
  }, async ({ page, request }, testInfo) => {
    test.setTimeout(500_000);
    const a = await api(request);
    for (const f of BULK) {
      const inv = await a.invoiceOf(f.vo);
      test.skip(inv.status !== 'overdue' || !!inv.remindedDate, `${f.invoice} no longer offers a reminder (${inv.status})`);
    }
    let bulkReq = '';
    page.on('request', (r) => { if (r.url().includes('/invoices/reminder-letters/bulk/download')) bulkReq = `${r.method()} ${r.url().replace(API, '')} ${r.postData() ?? ''}`; });
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung', ADMIN);
    await BillingArchivedTabsPage.openStatusTab(page, 'Überfällig');
    for (const [i, f] of BULK.entries()) {
      const cell = page.getByText(f.vo, { exact: true }).first();
      await expect(cell, `${f.vo} on the "Überfällig" list`).toBeVisible({ timeout: 180_000 });
      await cell.scrollIntoViewIfNeeded();
      const c = (await cell.boundingBox())!;
      const boxes = await page.locator('[role="checkbox"]').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, cx: r.x + r.width / 2, w: r.width }; }));
      const box = boxes.filter((b) => b.w > 0 && Math.abs(b.y - (c.y + c.height / 2)) < 20 && b.x < c.x).sort((a, b) => a.x - b.x)[0];
      expect(box, `${f.vo}: the row has a select box`).toBeTruthy();
      await page.mouse.click(box.cx, box.y);
      await expect(page.getByText(new RegExp(`^${i + 1} (VO|VOs) ausgewählt`)).first()).toBeVisible({ timeout: 15_000 });
    }
    await expect(page.getByText(/^2 (VO|VOs) ausgewählt/).first()).toBeVisible({ timeout: 15_000 });
    const [bdl] = await Promise.all([
      page.waitForEvent('download', { timeout: 180_000 }),
      page.getByText('Zahlungserinnerungen', { exact: true }).filter({ visible: true }).first().click({ timeout: 15_000 }),
    ]);
    const zip = readFileSync((await bdl.path())!);
    console.log(`[#3852] bulk: ${bulkReq} -> ${bdl.suggestedFilename()}`);
    const dir = mkdtempSync(join(tmpdir(), 'ze3852-'));
    const zipPath = testInfo.outputPath('zahlungserinnerungen.zip');
    writeFileSync(zipPath, zip);
    execFileSync('unzip', ['-o', '-q', zipPath, '-d', dir]);
    const pdfs = readdirSync(dir).filter((n) => n.endsWith('.pdf'));
    console.log(`[#3852] bulk zip: ${zip.length} bytes, entries ${JSON.stringify(readdirSync(dir))}`);
    expect(pdfs.length).toBe(2);
    for (const f of BULK) {
      const name = pdfs.find((n) => n.includes(f.invoice));
      expect(name, `a letter for ${f.invoice}`).toBeTruthy();
      const text = flat(pdfDocText(readFileSync(join(dir, name!))));
      console.log(`[#3852]   ${name}: new paragraph ${debtParagraph(text) === NEW}, "berechtigt sind" ${text.includes('berechtigt sind')}`);
      expect(debtParagraph(text)).toBe(NEW);
      expect(text).not.toContain('berechtigt sind');
    }
  });

  test('AC2 — the rest of the letter is unchanged: a pre-change and a post-change letter of the SAME invoice differ only in the dates and that paragraph', {
    tag: ['@SuperAdmin', '@ReminderDebtParagraph', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const inv = await a.invoiceOf(BULK_PARTNER.vo);
    // Both letters are already stored on 426-16: 20.09 (before) and one written after the change.
    let oldText = '', newText = '', oldId = 0, newId = 0;
    for (const l of inv.reminderLetters) {
      const t = await a.storedText(l.id);
      if (!oldText && t.includes(OLD)) { oldText = t; oldId = l.id; }
      if (t.includes(NEW)) { newText = t; newId = l.id; }
    }
    expect(oldText, 'a stored pre-change letter').toBeTruthy();
    expect(newText, 'a stored post-change letter').toBeTruthy();
    const date = /\b\d{2}\.\d{2}\.\d{4}\b/g;
    const norm = (t: string, para: string) => t.replace(para, '«DEBT-PARAGRAPH»').replace(date, '«DATE»');
    const o = norm(oldText, OLD), n = norm(newText, NEW);
    const oldDates = oldText.match(date)!, newDates = newText.match(date)!;
    const changed = oldDates.map((d, i) => (d === newDates[i] ? null : `${d} -> ${newDates[i]}`)).filter(Boolean);
    console.log(`[#3852] 426-16 letter ${oldId} vs ${newId}: identical apart from the paragraph and dates ${o === n}; dates changed ${JSON.stringify(changed)}`);
    if (o !== n) {
      const ow = o.split(' '), nw = n.split(' ');
      const i = ow.findIndex((w, k) => w !== nw[k]);
      console.log(`[#3852]   first difference at word ${i}: old "${ow.slice(i - 5, i + 10).join(' ')}" | new "${nw.slice(i - 5, i + 10).join(' ')}"`);
    }
    expect(o).toBe(n);
    // The pieces AC2 lists, each present in the new letter.
    for (const piece of ['Sehr geehrte', 'Bitte überweisen Sie den offenen Betrag', 'IBAN', 'BIC', 'Mit freundlichen Grüßen']) {
      expect(newText, piece).toContain(piece);
    }
  });

  test('AC3 — an earlier letter opened from the invoice\'s list window still shows the old paragraph', {
    tag: ['@SuperAdmin', '@ReminderDebtParagraph', '@ReadOnly'],
  }, async ({ page, context, request }) => {
    test.setTimeout(400_000);
    const a = await api(request);
    const inv = await a.invoiceOf('6104-2');
    const first = inv.reminderLetters[0];
    const signed: { id: string; url: string }[] = [];
    page.on('response', async (r) => {
      const m = r.url().match(/\/invoice_reminder_letters\/(\d+)\/signed-url/);
      if (m) signed.push({ id: m[1], url: (await r.json().catch(() => ({}))).contentUrl ?? '' });
    });
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung', ADMIN);
    await searchPkv(page, '6104-2');
    await page.getByLabel('Zahlungserinnerungen zu Rechnung 426-15').first().click({ timeout: 15_000 });
    const title = page.getByText('Zahlungserinnerungen zu Rechnung 426-15', { exact: true }).last();
    await expect(title).toBeVisible({ timeout: 15_000 });
    const dialog = title.locator('xpath=ancestor::*[.//text()[normalize-space()="Schließen"]][1]');
    const [tab] = await Promise.all([
      context.waitForEvent('page', { timeout: 60_000 }),
      dialog.getByText(`Zahlungserinnerung vom ${deDate(first.generatedAt)}`, { exact: true }).first().click(),
    ]);
    await expect.poll(() => signed.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await tab.close();
    expect(signed.at(-1)!.id, 'the oldest stored letter was opened').toBe(String(first.id));
    const text = await a.storedText(first.id);
    console.log(`[#3852] 426-15 letter ${first.id} of ${deDate(first.generatedAt)} (opened from the list window): "${debtParagraph(text)}"`);
    expect(debtParagraph(text)).toBe(OLD);
    expect(text).not.toContain('keine weitere Erinnerung');
  });

  test('AC1 + AC3 across the change — every stored letter of four invoices: old paragraph before the switch, new after, never both', {
    tag: ['@SuperAdmin', '@ReminderDebtParagraph', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    const rows: { inv: string; id: number; at: string; kind: string }[] = [];
    for (const vo of CENSUS) {
      const inv = await a.invoiceOf(vo);
      for (const l of inv.reminderLetters) {
        const t = await a.storedText(l.id);
        const kind = t.includes(NEW) && t.includes(OLD) ? 'BOTH' : t.includes(NEW) ? 'new' : t.includes(OLD) ? 'old' : 'neither';
        rows.push({ inv: inv.invoiceNumber, id: l.id, at: l.generatedAt.slice(0, 16), kind });
      }
    }
    rows.sort((x, y) => x.at.localeCompare(y.at));
    for (const r of rows) console.log(`[#3852]   ${r.at} ${r.inv.padEnd(8)} letter ${String(r.id).padEnd(3)} ${r.kind}`);
    const firstNew = rows.find((r) => r.kind === 'new')!;
    const lastOld = [...rows].reverse().find((r) => r.kind === 'old')!;
    console.log(`[#3852] ${rows.length} letters: old ${rows.filter((r) => r.kind === 'old').length}, new ${rows.filter((r) => r.kind === 'new').length}; last old ${lastOld?.at}, first new ${firstNew?.at}`);
    expect(rows.filter((r) => r.kind === 'BOTH' || r.kind === 'neither')).toEqual([]);
    expect(lastOld.at < firstNew.at, 'one clean switch: every old letter predates every new one').toBe(true);
    expect(firstNew.at >= '2026-09-30', 'nothing new before the fix merged').toBe(true);
  });
});
