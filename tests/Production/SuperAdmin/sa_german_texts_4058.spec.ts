import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API as API, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { dialogTexts, dialogButton, leaves } from '../../../Pages/superadmin/sa.billing-texts.page';

/**
 * PRODUCTION — RC 3.17 #4058 (PR #4095); staging: sa_german_texts_4058.spec.ts.
 *  row 1  the VO form's Therapiebericht link reads "Erstellt" / "Gesendet" and opens the report;
 *  row 2  "Rechnung stornieren & neu erstellen" names the new invoice "Nicht gesendet" (PKV and Zuzahlung);
 *  row 3  "Neue Rechnung erstellen" does the same;
 *  row 4  the ER save toasts are German;
 *  row 5  a refused ER save (403) shows the German refusal at once, once.
 *
 * STRICTLY READ-ONLY. Each test has its own context that answers every non-read API request in the browser
 * (418). Billing windows are closed with "Abbrechen"; row 4's PATCH/POST are answered 200/201 in the browser
 * with the ER's own body and row 5's PATCH 403, so nothing reaches production. Fixtures are picked live.
 * NO PATIENT DATA is logged: VO and invoice numbers only.
 */

const FORBIDDEN = 'Sie haben keine Berechtigung, diese Einrichtung zu ändern.';
const REGEN = 'Diese Rechnung wurde ausgestellt. Sie wird mit einer Stornorechnung storniert und eine neue Rechnung mit neuer Nummer wird als Nicht gesendet erstellt. Wählen Sie einen Grund für die Stornierung.';
const NEWINV = 'Diese VO hat eine stornierte Rechnung und keine aktive Rechnung. Eine neue Rechnung mit neuer Nummer wird als Nicht gesendet erstellt.';
const SENT = ['sent', 'overdue', 'reminded', 'paid', 'sent_to_dc', 'on_hold', 'sent_to_optica'];

let rq: APIRequestContext; let tok = '';
const get = (p: string) => prodGet(rq, tok, p);

/** Collects every leaf text matching `re` that appears from now on (toasts vanish within seconds). */
async function watch(page: Page, re: RegExp): Promise<() => Promise<string[]>> {
  await page.evaluate((src) => {
    const w = window as any; const r = new RegExp(src); w.__seen = [];
    const scan = () => { for (const e of document.querySelectorAll('body *')) { if (e.childElementCount) continue; const t = (e.textContent || '').trim(); if (r.test(t) && !w.__seen.includes(t)) w.__seen.push(t); } };
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, re.source);
  return () => page.evaluate(() => (window as any).__seen as string[]);
}

type Fix = { pkvSent: string; copSent: string; pkvCancelled: string; copCancelled: string; created: number; sent: number; er: any };
let fx: Fix;

test.describe('PRODUCTION #4058 German texts and messages (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(400_000);
  test.beforeAll(async () => {
    test.setTimeout(400_000);
    rq = await pwRequest.newContext();
    tok = (await prodLogin(rq)).token;
    const inv: any[] = []; const total = (await get('/invoices?itemsPerPage=1')).totalItems;
    for (let p = 1; p <= Math.ceil(total / 500); p++) inv.push(...(await get(`/invoices?itemsPerPage=500&page=${p}&groups[]=invoice-list:read`)).member);
    const byVo = new Map<number, any[]>();
    for (const i of inv.filter((x) => x.invoiceType !== 'storno')) { const id = Number(String(i.prescription?.['@id'] ?? i.prescription).split('/').pop()); byVo.set(id, [...(byVo.get(id) ?? []), i]); }
    const pick = async (type: string, want: 'sent' | 'cancelled') => {
      for (const [id, list] of [...byVo].reverse()) {
        const own = list.filter((i) => i.invoiceType === type);
        if (!own.length || own.length !== list.length) continue;
        const ok = want === 'sent' ? own.some((i) => SENT.includes(i.status)) && own.every((i) => i.status !== 'not_sent') : own.every((i) => i.status === 'cancelled');
        if (!ok) continue;
        const vo = (await get(`/prescriptions?id[]=${id}`)).member[0];
        if (!vo || !(type === 'pkv' ? ['private', 'privat_basis'] : ['public']).includes(vo.insuranceType)) continue;
        // It must be on the tab the window is opened from ("Alle" lists only VOs eligible for billing).
        const tab = type === 'pkv' ? 'pkvBilling=true' : 'copaymentBilling=true';
        const extra = want === 'sent' && type === 'pkv' ? '&pkvBilling[allWithInvoice]=true' : '';
        if ((await get(`/prescriptions?${tab}${extra}&exact[prescriptionId]=${vo.prescriptionId}&itemsPerPage=1`)).totalItems) return vo.prescriptionId as string;
      }
      return '';
    };
    const acts = new Map<string, number>();
    for (const p of [100, 200, 300, 380]) for (const v of (await get(`/prescriptions?itemsPerPage=100&page=${p}`)).member) if (!acts.has(v.action)) acts.set(v.action, v.id);
    fx = {
      pkvSent: await pick('pkv', 'sent'), copSent: await pick('copayment', 'sent'),
      pkvCancelled: await pick('pkv', 'cancelled'), copCancelled: await pick('copayment', 'cancelled'),
      created: acts.get('Created') ?? 29908, sent: acts.get('Sent') ?? 31,
      er: (await get('/elderly_care_homes?itemsPerPage=50')).member.find((e: any) => e.echId && e.name),
    };
    console.log(`  fixtures: PKV sent ${fx.pkvSent}, Zuzahlung sent ${fx.copSent}, PKV cancelled-only ${fx.pkvCancelled}, Zuzahlung cancelled-only ${fx.copCancelled}; TB Created VO id ${fx.created}, Sent VO id ${fx.sent}; ER ${fx.er.id}`);
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('row 1 — the Therapiebericht link reads "Erstellt" / "Gesendet" on both VO forms and opens the report', {
    tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { height: 1300 });
    try {
      for (const c of [{ id: fx.created, word: 'Erstellt', english: 'Created' }, { id: fx.sent, word: 'Gesendet', english: 'Sent' }]) {
        for (const path of [`/vo-management/${c.id}/edit`, `/v1/vo-management/${c.id}/edit`]) {
          await page.goto(path, { waitUntil: 'domcontentloaded' });
          await expect(page.getByText('Therapiebericht', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
          const label = (await page.getByText('Therapiebericht', { exact: true }).filter({ visible: true }).first().boundingBox())!;
          const words = page.getByText(c.word, { exact: true }).filter({ visible: true });
          await expect(words.first(), `${path}: "${c.word}"`).toBeVisible({ timeout: 30_000 });
          let pick = -1;
          for (let k = 0; k < (await words.count()); k++) { const b = await words.nth(k).boundingBox(); if (b && b.y > label.y && b.y - label.y < 70 && Math.abs(b.x - label.x) < 300) { pick = k; break; } }
          expect(pick, `${path}: "${c.word}" on the Therapiebericht line`).toBeGreaterThanOrEqual(0);
          const l = await leaves(page); const i = l.indexOf('Therapiebericht');
          console.log(`  ${path}: ${l.slice(i, i + 3).join(' | ')}`);
          expect(l.includes(c.english), `${path}: no English "${c.english}"`).toBe(false);
          await words.nth(pick).click({ timeout: 15_000 });
          await expect(page.getByText(/^PDF Vorschau [–-] Therapiebericht/).first(), `${path}: the report opens`).toBeVisible({ timeout: 60_000 });
          await page.keyboard.press('Escape');
        }
      }
      expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });

  for (const c of [
    { row: 2, tab: 'PKV-Abrechnung', key: 'pkvSent', chip: 'Alle mit Rechnung', button: 'Rechnung neu erstellen', title: /^Rechnung stornieren & neu erstellen$/, text: REGEN },
    { row: 2, tab: 'Zuzahlungsverwaltung', key: 'copSent', chip: 'Alle', button: 'Rechnung neu erstellen', title: /^Rechnung stornieren & neu erstellen$/, text: REGEN },
    { row: 3, tab: 'PKV-Abrechnung', key: 'pkvCancelled', chip: 'Alle', button: 'Neue Rechnung', title: /^Neue Rechnung erstellen$/, text: NEWINV },
    { row: 3, tab: 'Zuzahlungsverwaltung', key: 'copCancelled', chip: 'Alle', button: 'Neue Rechnung', title: /^Neue Rechnung erstellen$/, text: NEWINV },
  ] as const) {
    test(`row ${c.row} — ${c.tab}: "${c.button}" names the new invoice "Nicht gesendet"`, {
      tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
    }, async ({ browser }) => {
      const vo = fx[c.key];
      test.skip(!vo, `no ${c.key} VO on the ${c.tab} "${c.chip}" tab on production`);
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1920, height: 1080 });
      try {
        await page.goto('/billing', { waitUntil: 'domcontentloaded' });
        await page.getByText(new RegExp(`^${c.tab}`)).first().click({ timeout: 180_000 });
        await page.getByText(/Archivierte VOs ausblenden|Hide archived/).first().waitFor({ timeout: 180_000 });
        await page.getByText(c.chip, { exact: true }).first().click({ timeout: 120_000 });
        await page.waitForTimeout(3_000);
        const box = page.getByPlaceholder(/Rechnungs-Nr\. suchen/).filter({ visible: true }).first();
        await box.fill(vo, { timeout: 60_000 }); await box.press('Enter');
        await expect(page.getByText(vo, { exact: true }).first(), `${vo} listed`).toBeVisible({ timeout: 120_000 });
        await page.waitForTimeout(2_000);
        await page.getByText(c.button, { exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
        await expect(page.getByText(c.title).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
        await page.waitForTimeout(2_000);
        const texts = await dialogTexts(page, c.title);
        // The window names the patient: drop that value before printing.
        const shown = texts.filter((t, i) => texts[i - 1] !== 'Patient*in');
        console.log(`  ${c.tab} ${vo}: ${shown.join(' | ')}`);
        await dialogButton(page, c.title, 'Abbrechen').click({ timeout: 15_000 });
        expect(texts).toContain(c.text);
        expect(texts.join(' ').includes('Not Sent'), 'no English status').toBe(false);
        expect(unexpected(), 'no write left the browser').toEqual([]);
      } finally { await ctx.close(); }
    });
  }

  test('row 4 — the ER save toasts are German (update and create, both answered in the browser)', {
    tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { height: 1300 });
    const er = fx.er;
    try {
      await page.route(new RegExp(`api\\.app\\.therapios\\.de/elderly_care_homes(/${er.id})?$`), async (route) => {
        const m = route.request().method();
        if (m === 'PATCH') return route.fulfill({ status: 200, contentType: 'application/ld+json', body: JSON.stringify(er) });
        if (m === 'POST') return route.fulfill({ status: 201, contentType: 'application/ld+json', body: JSON.stringify(er) });
        return route.fallback();
      });
      for (const path of [`/ech/${er.id}/edit`, `/v1/ech/${er.id}/edit`]) {
        await page.goto(path, { waitUntil: 'domcontentloaded' });
        const name = path.startsWith('/v1') ? page.getByPlaceholder('e.g. Korian') : page.getByTestId('ech-field-name');
        await expect(name.first()).toBeVisible({ timeout: 120_000 });
        await expect.poll(() => name.first().inputValue(), { timeout: 60_000 }).not.toBe('');
        await name.first().fill(`${er.name} Q`);
        const seen = await watch(page, /^(Einrichtung|Facility|Etwas)/);
        await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
        await expect.poll(seen, { timeout: 30_000 }).not.toEqual([]);
        console.log(`  ${path}: toast ${JSON.stringify(await seen())}`);
        expect((await seen()).some((t) => /^Einrichtung (erfolgreich )?aktualisiert$/.test(t)), 'German update toast').toBe(true);
        expect((await seen()).some((t) => /^Facility/.test(t)), 'no English toast').toBe(false);
      }
      await page.goto('/ech/add', { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('ech-field-name')).toBeVisible({ timeout: 120_000 });
      await page.getByTestId('ech-field-echId').fill('ZZQA4058');
      await page.getByTestId('ech-field-name').fill('ZZ QA4058 nicht gespeichert');
      const seen = await watch(page, /^(Einrichtung|Facility|Etwas|Sie haben)/);
      await page.getByText(/^(Hinzufügen|Speichern|ER hinzufügen)$/).filter({ visible: true }).last().click({ timeout: 15_000 });
      await expect.poll(seen, { timeout: 30_000 }).not.toEqual([]);
      console.log(`  /ech/add: toast ${JSON.stringify(await seen())}`);
      expect((await seen()).some((t) => /^Einrichtung (erfolgreich )?erstellt$/.test(t)), 'German create toast').toBe(true);
      expect(unexpected(), 'no write left the browser').toEqual([]);
      expect((await get(`/elderly_care_homes/${er.id}`)).name, 'the ER is unchanged').toBe(er.name);
    } finally { await ctx.close(); }
  });

  test('row 5 — a refused ER save (403) shows the German refusal at once, once, and "Speichern" is usable again', {
    tag: ['@SuperAdmin', '@GermanTexts4058', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { height: 1300 });
    const er = fx.er;
    try {
      const attempts: number[] = [];
      await page.route(new RegExp(`api\\.app\\.therapios\\.de/elderly_care_homes/${er.id}$`), async (route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        attempts.push(Date.now());
        await route.fulfill({ status: 403, contentType: 'application/ld+json', body: JSON.stringify({ '@type': 'Error', title: 'An error occurred', detail: 'Access Denied.', status: 403 }) });
      });
      for (const path of [`/ech/${er.id}/edit`, `/v1/ech/${er.id}/edit`]) {
        attempts.length = 0;
        await page.goto(path, { waitUntil: 'domcontentloaded' });
        const name = path.startsWith('/v1') ? page.getByPlaceholder('e.g. Korian') : page.getByTestId('ech-field-name');
        await expect(name.first()).toBeVisible({ timeout: 120_000 });
        await expect.poll(() => name.first().inputValue(), { timeout: 60_000 }).not.toBe('');
        await name.first().fill(`${er.name} R`);
        const seen = await watch(page, /^(Sie haben|Etwas|Access|Einrichtung)/);
        const t0 = Date.now();
        const save = page.getByText('Speichern', { exact: true }).filter({ visible: true }).last();
        await save.click({ timeout: 15_000 });
        await expect.poll(seen, { timeout: 30_000 }).toContain(FORBIDDEN);
        const shownAt = Date.now() - t0;
        await page.waitForTimeout(12_000);
        const usable = await save.evaluate((e: Element) => { let el: Element | null = e; while (el) { if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) return false; el = el.parentElement; } return true; });
        console.log(`  ${path}: message after ${(shownAt / 1000).toFixed(1)} s; PATCH sent ${attempts.length}×; Speichern usable ${usable}`);
        expect(attempts.length, 'one request, not retried').toBe(1);
        expect(shownAt).toBeLessThan(5_000);
        expect(usable).toBe(true);
        expect((await seen()).some((t) => /Access Denied/.test(t)), 'no English server detail').toBe(false);
      }
      expect(unexpected(), 'no write left the browser').toEqual([]);
    } finally { await ctx.close(); }
  });
});
