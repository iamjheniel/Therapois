import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PinLetterLayoutPage, readPage1, pinViolations, berlinDate, euro } from '../../../Pages/superadmin/sa.pin-letter-layout.page';

/**
 * RC 3.17 #4441 (commits 176c1dcb68 + 176cc6e126, staging deploy 2026-11-04 06:33 UTC): the one-time
 * console command `app:document:redraw-pin-layout` redraws, in the PIN layout, the PDFs #4387's rebuild
 * left old — letters marked sent from 29 Oct and unsent documents (incl. ones DATEV had).
 *
 * READ-ONLY. The command is console-only and only a developer can run it, so this file checks the
 * FOOTPRINT of the developer's narrowed staging run (06:09 UTC invoices, 06:50 UTC fee agreement and
 * notice — the second after the restore fix 176cc6e126) against criteria 3 and 4, and records how much
 * of criterion 2's table staging can exercise at all. The backup / CSV (criteria 8, 9) live in S3 only.
 *
 * Old vs new: an invoice PDF carries its own /CreationDate, and a redraw writes a fresh one, so a PDF
 * made today with every older field unchanged IS the redraw.
 */
const SENT_FROM = '2026-10-28T23:00:00+00:00';
const DEPLOY_FINISHED = '2026-11-03T00:06:02Z';
const creation = (b: Buffer) => {
  const m = b.toString('latin1').match(/\/CreationDate\s*\(D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : '';
};

// The developer's staging fixtures: every one issued 00:00–01:00 German time, i.e. the date-shift case of criterion 4.
const INVOICES = [
  { id: 689, number: 'R126-132', kind: 'PKV invoice, Not Sent', status: 'not_sent' },
  { id: 735, number: 'R226-81', kind: 'copayment invoice, On Hold, never marked sent', status: 'on_hold' },
  { id: 751, number: 'S1126-1', kind: 'credit note, Not Sent', status: 'not_sent' },
];

let rq: APIRequestContext; let p: PinLetterLayoutPage;

test.describe('#4441 PIN-layout redraw (staging footprint, read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  test.beforeAll(async () => { rq = await pwRequest.newContext(); p = new PinLetterLayoutPage(rq); await p.login(); });
  test.afterAll(async () => { await rq?.dispose(); });

  test('criteria 3/4 — the three redrawn invoices: PIN layout, no banner, same number / amount / status / sent date, German-day date, no log, nothing to DATEV', {
    tag: ['@SuperAdmin', '@PinRedraw4441', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const all = await p.invoices();
    for (const f of INVOICES) {
      const it = await p.json(`/invoices/${f.id}`);
      const logs = (await p.json(`/invoice_logs?invoice=/invoices/${f.id}&itemsPerPage=100`)).member as { createdAt: string; type: string }[];
      const list = all.find((x) => x.id === f.id)!;
      const buf = await p.invoicePdf({ id: f.id, invoiceType: list.invoiceType });
      expect(buf, `${f.number}: stored PDF`).not.toBeNull();
      const pg = readPage1(buf!);
      const made = creation(buf!);
      // A Storno prints its own creation day, an invoice its issue day — on the German calendar day since RC 3.17.
      const dateSource = list.invoiceType === 'storno' ? it.createdAt : (it.issueDate ?? it.createdAt);
      const printed = berlinDate(dateSource);
      const oldPrinted = `${dateSource.slice(8, 10)}.${dateSource.slice(5, 7)}.${dateSource.slice(0, 4)}`;
      console.log(`  ${f.number} (${f.kind}): made ${made}, updatedAt ${it.updatedAt}, layout ${pg.layout}, banner ${pg.bannerTop !== undefined}, `
        + `amount ${it.invoiceAmount}, date ${oldPrinted} → ${printed}, status ${it.status}, sentDate ${it.sentDate ?? '-'}, logs ${logs.length} (newest ${logs.map((l) => l.createdAt).sort().at(-1)}), DATEV attempts ${it.datevSyncAttempts}`);

      expect(it.invoiceNumber).toBe(f.number);
      expect(made > DEPLOY_FINISHED, `${f.number}: PDF redrawn after the deploy`).toBe(true);
      expect(it.updatedAt.slice(0, 16), `${f.number}: last-changed time = the redraw (Scope Summary)`).toBe(made.slice(0, 16));
      expect(pinViolations(pg), `${f.number}: PIN layout`).toEqual([]);
      expect(pg.bannerTop, `${f.number}: no rebrand notice on an invoice / credit note`).toBeUndefined();
      expect(pg.text, `${f.number}: number printed`).toContain(f.number);
      expect(pg.text, `${f.number}: saved amount printed`).toContain(euro(it.invoiceAmount));
      expect(oldPrinted, `${f.number}: a date-shift fixture (issued 00:00–01:00 German time)`).not.toBe(printed);
      expect(pg.text, `${f.number}: German-day date printed`).toContain(printed);
      // Status and sent date unchanged; no status log, no new document.
      expect(it.status).toBe(f.status);
      expect(it.sentDate ?? null).toBeNull();
      expect(logs.filter((l) => l.createdAt >= '2026-11-04'), `${f.number}: no log entry from the redraw`).toEqual([]);
      expect(it.datevSyncAttempts, `${f.number}: no DATEV attempt`).toBe(0);
    }
  });

  test('criteria 3/4 — the redrawn fee agreement (Hono 317) and pre-treatment notice 10068: PIN layout, own letter date, status unchanged, no log', {
    tag: ['@SuperAdmin', '@PinRedraw4441', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const hono = await p.json('/honos/317');
    const doc = await p.json(`/patient_documents/${hono.honoDocumentId}`);
    const notice = await p.json('/pre_treatment_notices/10068');
    const cases = [
      { what: `fee agreement 317 (document ${doc.id})`, status: hono.status, docStatus: doc.status, updatedAt: doc.updatedAt, letterDay: berlinDate(hono.createdAt), logs: hono.logs?.length ?? 0, buf: await p.honoPdf(317) },
      { what: 'pre-treatment notice 10068', status: notice.status, docStatus: notice.status, updatedAt: notice.updatedAt, letterDay: berlinDate(notice.createdAt), logs: notice.logs.length, buf: await p.noticePdf(10068) },
    ];
    for (const c of cases) {
      expect(c.buf, `${c.what}: stored PDF`).not.toBeNull();
      const pg = readPage1(c.buf!);
      console.log(`  ${c.what}: updatedAt ${c.updatedAt}, status ${c.status}/${c.docStatus}, layout ${pg.layout}, banner ${pg.bannerTop !== undefined}, `
        + `date line "${pg.date?.text.trim()}", sender "${pg.sender?.text.replace(/^.*?(Curano|Therapios)/, '$1').slice(0, 60)}", logs ${c.logs}`);
      expect(c.updatedAt >= '2026-11-04T06:33', `${c.what}: redrawn after the restore-fix deploy`).toBe(true);
      expect(pinViolations(pg), `${c.what}: PIN layout`).toEqual([]);
      expect(pg.date?.text, `${c.what}: letter date kept`).toContain(c.letterDay);
      expect(c.status).toBe('not_sent');
      expect(c.docStatus).toBe('not_sent');
      expect(c.logs, `${c.what}: no log entry`).toBe(0);
      // Staging keeps the rebrand switch ON, so a Curano fee agreement / notice may carry the notice (ticket trap); it must sit below the window.
      if (pg.bannerTop !== undefined) expect(pg.bannerTop).toBeGreaterThan(92);
    }
  });

  test('criterion 2 coverage on staging — which rows have a live document; what a full run would still take', {
    tag: ['@SuperAdmin', '@PinRedraw4441', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    const inv = await p.all('/invoices');
    const sentFrom29 = inv.filter((i: any) => i.sentDate && i.sentDate >= SENT_FROM);
    const newestSent = inv.map((i: any) => i.sentDate).filter(Boolean).sort().at(-1);
    const onHold = inv.filter((i: any) => i.status === 'on_hold');
    console.log(`  invoices ${inv.length}: marked sent from 29 Oct ${sentFrom29.length} (newest sent date ${newestSent}); On Hold ${onHold.length} `
      + `(never marked sent ${onHold.filter((i: any) => !i.sentDate).length}, sent before 29 Oct ${onHold.filter((i: any) => i.sentDate && i.sentDate < SENT_FROM).length})`);
    const notices = await p.all('/pre_treatment_notices');
    const nSent = notices.filter((n: any) => n.status === 'sent' && n.sentDate >= SENT_FROM);
    console.log(`  notices ${notices.length}: Sent from 29 Oct ${nSent.map((n: any) => `${n.id} (${n.sentDate})`).join(', ') || 'none'}`);

    // Unsent invoices / credit notes still in the old layout: what a full (un-narrowed) run would take or skip.
    const list = await p.invoices();
    const unsent = list.filter((i) => ['not_sent', 'on_hold'].includes(i.status));
    const old: string[] = [];
    await p.pool(unsent, 6, async (i) => {
      const b = await p.invoicePdf(i);
      if (b && readPage1(b).layout === 'old') old.push(`${i.invoiceNumber ?? `#${i.id} (no number)`} ${i.invoiceType} ${i.status}`);
    });
    console.log(`  unsent invoices / credit notes ${unsent.length}, still in the old layout ${old.length}:\n    ${old.sort().join('\n    ')}`);
    for (const f of INVOICES) expect(old.join(' '), `${f.number} is no longer old`).not.toContain(f.number);
    test.info().annotations.push({ type: 'not covered on staging', description: `no invoice marked sent from 29 Oct (${sentFrom29.length}); the narrowed run did not take the ${old.length} old unsent invoices` });
  });
});
