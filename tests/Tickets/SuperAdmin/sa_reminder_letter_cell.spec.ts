import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';
import { BillingArchivedTabsPage } from '../../../Pages/superadmin/sa.billing-archived-tabs.page';

/**
 * RC 3.16 #3963 (commits `5d0f1651117` app + `c06d90bfad0` api, "Ref #3963") — the PKV-Abrechnung invoice
 * cell shows only the NEWEST saved Zahlungserinnerung with the number of all letters; the number opens a
 * dated list, each letter opens in a new tab, and a download shows up in the cell without a reload.
 *
 * The oracle is the billing row's own `invoice.reminderLetters` (admin-only, `groups[]=billing:read`,
 * ordered generatedAt then id — so the newest is the LAST, a same-day tie going to the one saved last).
 *
 * Fixtures: invoice 426-15 (VO 6104-2) — 8 letters, the two newest both on 05.10.2026 (the tie) — and
 * R426-98 (VO 4207-2) — one letter. WRITES: AC5 downloads one reminder for 426-15 singly and one in bulk,
 * which each save a dated copy on the invoice (#3713); nothing else changes.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const MANY = { vo: '6104-2', invoice: '426-15' };
const ONE = { vo: '4207-2', invoice: 'R426-98' };
const SEARCH = 'VO-Nr., Patient, Empfänger oder Rechnungs-Nr. suchen...';

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string): Promise<any> => {
    const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 });
    expect(r.status(), `GET ${path}`).toBe(200);
    return r.json();
  };
  /** The billing row's invoice, with its saved letters, exactly as the PKV tab reads it. */
  const invoiceOf = async (vo: string) => (await get(`/prescriptions?prescriptionId[]=${vo}&groups[]=billing:read`)).member[0]?.invoice;
  return { get, invoiceOf };
}
const deDate = (iso: string) => new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso));

/** Narrows the PKV table to one VO with the table's own search. */
async function search(page: Page, vo: string) {
  // One search per tab: after Enter the box keeps the value behind a "✕" and takes no further typing.
  const box = page.locator(`input[placeholder="${SEARCH}"]`).first();
  await box.fill(vo, { timeout: 30_000 });
  await box.press('Enter');
  await expect(page.getByText(vo, { exact: true }).first()).toBeVisible({ timeout: 90_000 });
  await page.waitForTimeout(2_000);
}
/** The letter lines and count links painted in the table (after narrowing to one row). */
async function letterCell(page: Page) {
  return page.evaluate(() => {
    const leaves = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && e.getClientRects().length > 0);
    const lines = leaves.map((e) => (e.textContent || '').trim()).filter((t) => /^Zahlungserinnerung vom /.test(t));
    const counts = leaves.filter((e) => /^\(\d+\)$/.test((e.textContent || '').trim()) && /Zahlungserinnerungen zu Rechnung/.test(e.closest('[aria-label]')?.getAttribute('aria-label') ?? ''))
      .map((e) => ({ text: (e.textContent || '').trim(), label: e.closest('[aria-label]')!.getAttribute('aria-label')! }));
    return { lines, counts };
  });
}

test.describe('#3963 — PKV-Abrechnung: only the newest Zahlungserinnerung, with a count', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 — one letter: the date line and no count; several: the newest letter (same-day tie → saved last) and the count of all', {
    tag: ['@SuperAdmin', '@ReminderLetterCell', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    const many = await a.invoiceOf(MANY.vo); const one = await a.invoiceOf(ONE.vo);
    const newest = many.reminderLetters.at(-1);
    const sameDay = many.reminderLetters.filter((l: any) => deDate(l.generatedAt) === deDate(newest.generatedAt));
    console.log(`  ${MANY.invoice}: ${many.reminderLetters.length} letters, newest #${newest.id} ${deDate(newest.generatedAt)} (${sameDay.length} that day: ids ${sameDay.map((l: any) => l.id).join(', ')}); ${ONE.invoice}: ${one.reminderLetters.length} letter(s)`);
    expect(sameDay.length, 'the fixture holds a same-day tie for the newest').toBeGreaterThan(1);

    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung');
    await search(page, MANY.vo);
    const m = await letterCell(page);
    console.log(`  cell ${MANY.invoice}: ${JSON.stringify(m)}`);
    expect(m.lines, 'one letter line, the newest').toEqual([`Zahlungserinnerung vom ${deDate(newest.generatedAt)}`]);
    expect(m.counts.map((c) => c.text), 'the count of ALL letters, same-day ones included').toEqual([`(${many.reminderLetters.length})`]);
    expect(m.counts[0].label).toBe(`Zahlungserinnerungen zu Rechnung ${MANY.invoice}`);

    const second = await page.context().newPage(); // a fresh tab for the second search
    await BillingArchivedTabsPage.openBillingTab(second, 'PKV-Abrechnung');
    await search(second, ONE.vo);
    const o = await letterCell(second);
    console.log(`  cell ${ONE.invoice}: ${JSON.stringify(o)}`);
    expect(o.lines).toEqual([`Zahlungserinnerung vom ${deDate(one.reminderLetters[0].generatedAt)}`]);
    expect(o.counts, 'one letter: no count').toEqual([]);
  });

  test('AC2/AC3/AC4 — the count opens the dated list (oldest first); a line and the cell\'s date line each open their letter in a new tab; Schließen leaves the table as it was', {
    tag: ['@SuperAdmin', '@ReminderLetterCell', '@ReadOnly'],
  }, async ({ page, context, request }) => {
    test.setTimeout(400_000);
    const a = await api(request);
    const inv = await a.invoiceOf(MANY.vo);
    const letterRequests: string[] = [];
    const apiCalls: string[] = [];
    // The tab is handed the letter's signed URL; headless Chrome downloads a PDF rather than showing it,
    // so the tab's own address stays blank and the URL is checked by fetching it instead.
    const signed: { id: string; url: string }[] = [];
    page.on('response', async (r) => {
      const m = r.url().match(/\/invoice_reminder_letters\/(\d+)\/signed-url/);
      if (m) signed.push({ id: m[1], url: (await r.json().catch(() => ({}))).contentUrl ?? '' });
    });
    const fetchPdf = async (url: string) => {
      for (let i = 0; ; i++) {
        try {
          const r = await request.get(url.startsWith('http') ? url : `${API}${url}`, { timeout: 60_000 });
          return { status: r.status(), pdf: (await r.body()).subarray(0, 5).toString() === '%PDF-' };
        } catch (e) { if (i >= 3) throw e; await new Promise((z) => setTimeout(z, 3_000)); } // a dropped connection is retried
      }
    };
    page.on('request', (r) => { if (r.url().startsWith(API)) apiCalls.push(`${r.method()} ${r.url().replace(API, '')}`); const m = r.url().match(/\/invoice_reminder_letters\/(\d+)\/signed-url/); if (m) letterRequests.push(`ze-${m[1]}`); });
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung');
    await search(page, MANY.vo);
    const before = await letterCell(page);

    // AC2: the window.
    await page.getByLabel(`Zahlungserinnerungen zu Rechnung ${MANY.invoice}`).first().click({ timeout: 15_000 });
    const title = page.getByText(`Zahlungserinnerungen zu Rechnung ${MANY.invoice}`, { exact: true }).last();
    await expect(title).toBeVisible({ timeout: 15_000 });
    // The window has no role="dialog": it is the title's nearest ancestor that also holds "Schließen".
    const dialog = title.locator('xpath=ancestor::*[.//text()[normalize-space()="Schließen"]][1]');
    const lines = (await dialog.innerText({ timeout: 15_000 })).split('\n').map((l) => l.trim()).filter((l) => /^Zahlungserinnerung vom /.test(l));
    console.log(`  window: ${JSON.stringify(lines)}`);
    expect(lines, 'every letter, oldest first').toEqual(inv.reminderLetters.map((l: any) => `Zahlungserinnerung vom ${deDate(l.generatedAt)}`));

    // AC3: a line opens its letter in a new tab.
    const first = inv.reminderLetters[0];
    const [tab] = await Promise.all([
      context.waitForEvent('page', { timeout: 60_000 }),
      dialog.getByText(`Zahlungserinnerung vom ${deDate(first.generatedAt)}`, { exact: true }).first().click(),
    ]);
    await tab.waitForLoadState('domcontentloaded').catch(() => {});
    await expect.poll(() => signed.length, { timeout: 30_000 }).toBeGreaterThan(0);
    const f1 = await fetchPdf(signed.at(-1)!.url);
    console.log(`  list line 1 → GET /invoice_reminder_letters/${signed.at(-1)!.id}/signed-url → ${signed.at(-1)!.url.replace(/\?.*/, '?…')} → ${f1.status}, PDF ${f1.pdf}; new tab opened`);
    expect(f1).toEqual({ status: 200, pdf: true });
    expect(letterRequests.at(-1), 'the oldest letter was opened').toBe(`ze-${first.id}`);
    await tab.close();
    await dialog.getByText('Schließen', { exact: true }).click({ timeout: 15_000 });
    await expect(title).toBeHidden({ timeout: 15_000 });
    expect(await letterCell(page), 'the table is unchanged').toEqual(before);

    // AC4: the date line opens the NEWEST letter (the tie goes to the one saved last).
    const newest = inv.reminderLetters.at(-1);
    const [tab2] = await Promise.all([
      context.waitForEvent('page', { timeout: 60_000 }),
      page.getByLabel(`Zahlungserinnerung vom ${deDate(newest.generatedAt)}`, { exact: true }).first().click(),
    ]);
    await expect.poll(() => letterRequests.at(-1), { timeout: 30_000 }).toBe(`ze-${newest.id}`);
    await page.waitForTimeout(1_500);
    const f2 = await fetchPdf(signed.at(-1)!.url);
    console.log(`  date line → letter ${letterRequests.at(-1)} (newest is ze-${newest.id}, the later of the two on ${deDate(newest.generatedAt)}) → ${f2.status}, PDF ${f2.pdf}; new tab opened`);
    expect(f2).toEqual({ status: 200, pdf: true });
    expect(letterRequests.at(-1)).toBe(`ze-${newest.id}`);
    await tab2.close();
  });

  test('AC5 — a single and a bulk reminder download each show in the cell right away: newest date today, count +1, no reload', {
    tag: ['@SuperAdmin', '@ReminderLetterCell', '@Mutating'],
  }, async ({ page, request }) => {
    test.setTimeout(500_000);
    const a = await api(request);
    const inv = await a.invoiceOf(MANY.vo);
    test.skip(inv.status !== 'overdue' || !!inv.remindedDate, `${MANY.invoice} no longer offers a reminder (status ${inv.status})`);
    const n0 = inv.reminderLetters.length;
    const today = deDate(new Date().toISOString());
    let navigations = 0;
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations++; });
    await BillingArchivedTabsPage.openBillingTab(page, 'PKV-Abrechnung');
    await search(page, MANY.vo);
    const navAfterOpen = navigations;

    // Single: the row's own download action.
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 120_000 }).catch(() => null),
      page.getByLabel('Zahlungserinnerung herunterladen').first().click({ timeout: 15_000 }),
    ]);
    await expect.poll(async () => (await letterCell(page)).counts[0]?.text, { timeout: 90_000, message: 'single: the count moved' }).toBe(`(${n0 + 1})`);
    const s = await letterCell(page);
    console.log(`  single download (${dl ? dl.suggestedFilename() : 'opened inline'}): cell ${JSON.stringify(s)}`);
    expect(s.lines).toEqual([`Zahlungserinnerung vom ${today}`]);

    // Bulk: select the row, "Zahlungserinnerungen".
    // The row's select box sits at the far left of the 6104-2 row (the table has no labelled checkboxes).
    // The bulk "Zahlungserinnerungen" action is offered on the "Überfällig" status tab only.
    await page.getByText('Überfällig', { exact: true }).first().click({ timeout: 15_000 }); // the chip; its "(n)" is a separate leaf
    await expect(page.getByText(MANY.vo, { exact: true }).first()).toBeVisible({ timeout: 90_000 });
    await page.waitForTimeout(2_000);
    // The single download scrolled the table to the invoice column: bring the VO column back first.
    await page.getByText(MANY.vo, { exact: true }).first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(800);
    const voCell = (await page.getByText(MANY.vo, { exact: true }).first().boundingBox())!;
    const boxes = await page.locator('[role="checkbox"]').evaluateAll((els) => els.map((e, i) => { const r = e.getBoundingClientRect(); return { i, x: r.x, y: r.y + r.height / 2, cx: r.x + r.width / 2 }; }));
    const rowBox = boxes.filter((b) => Math.abs(b.y - (voCell.y + voCell.height / 2)) < 20 && b.x < voCell.x).sort((a, b) => a.x - b.x)[0];
    expect(rowBox, 'the row has a select box').toBeTruthy();
    await page.mouse.click(rowBox.cx, rowBox.y); // the box itself is not clickable as an element (covered)
    await expect(page.getByText('Zahlungserinnerungen', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await Promise.all([
      page.waitForEvent('download', { timeout: 180_000 }).catch(() => null),
      page.getByText('Zahlungserinnerungen', { exact: true }).first().click({ timeout: 15_000 }),
    ]);
    await expect.poll(async () => (await letterCell(page)).counts[0]?.text, { timeout: 180_000, message: 'bulk: the count moved' }).toBe(`(${n0 + 2})`);
    console.log(`  bulk download: cell ${JSON.stringify(await letterCell(page))}; page navigations since opening: ${navigations - navAfterOpen}`);
    expect(navigations - navAfterOpen, 'no reload').toBe(0);
    expect((await a.invoiceOf(MANY.vo)).reminderLetters.length, 'both downloads were saved (#3713)').toBe(n0 + 2);
  });

  test('AC6 — Zuzahlungsverwaltung: invoice cells carry no reminder line and no count', {
    tag: ['@SuperAdmin', '@ReminderLetterCell', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    await BillingArchivedTabsPage.openBillingTab(page, 'Zuzahlungsverwaltung');
    await page.waitForTimeout(5_000);
    const c = await letterCell(page);
    const invoices = await page.evaluate(() => [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && /^R?\d{3,4}-\d+$/.test((e.textContent || '').trim())).length);
    console.log(`  Zuzahlungsverwaltung: ${invoices} invoice/VO numbers painted; reminder lines ${c.lines.length}, counts ${c.counts.length}`);
    expect(invoices).toBeGreaterThan(0);
    expect(c).toEqual({ lines: [], counts: [] });
  });
});
