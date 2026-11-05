import { test, expect } from '../../fixtures/session';
import {
  PinLetterLayoutPage, Page1, readPage1, pinViolations, utcDate, euro, InvoiceRow,
} from '../../../Pages/superadmin/sa.pin-letter-layout.page';

/**
 * RC 3.17 #4387 — letters sent through PIN print the sender line and the address in PIN's fields.
 *
 * READ-ONLY: every letter measured is a stored PDF (invoices, Stornos, fee agreements,
 * pre-treatment notices, therapy reports, saved reminder copies). Nothing is generated, so no
 * invoice state, letter or reminder copy is added. The fresh letters are the PM's FT ones of
 * 31 Oct 2026 (notices 10945–10949, fee agreements 814/815, reports 7178–7180, reminder copy 79);
 * the "Not sent" documents are the ones the 1 Nov `--force` run of
 * `app:document:rebuild-unsent-pin-layout` re-rendered.
 */
const BEFORE_DEPLOY = '2026-10-29T00:00:00Z'; // 3.17.0 reached staging on 29/30 Oct; the first rebuild ran 30 Oct
const RUN_STARTED = '2026-11-01T03:00:00Z';   // the 1 Nov --force run (about 3 h 53 min)

const FRESH = {
  noticeStandard: 10945, noticeBlanko: 10946, noticeStandardBanner: 10948, noticeBlankoBanner: 10949,
  hono: [814, 815], reports: [7178, 7179, 7180], reminder: { prescription: 35603, letter: 79, oldLetter: 39 },
  invoices: ['R1026-13', 'R126-165', 'R1026-3', 'R126-132', 'S1026-1'],
};
const OLD = { invoice: 'R1026-117', archivedNotice: 10891, sentReport: 7174 };

test.describe('#4387 PIN letter layout', () => {
  test.describe.configure({ mode: 'serial' });
  let pin: PinLetterLayoutPage;
  let invoices: InvoiceRow[];
  const byNumber = (n: string) => invoices.find((i) => i.invoiceNumber === n)!;

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    pin = new PinLetterLayoutPage(await playwright.request.newContext());
    await pin.login();
    invoices = await pin.invoices();
  });

  const show = (label: string, p: Page1) =>
    console.log(`${label}: ${p.layout} | sender ${p.sender?.top.toFixed(1)}–${p.sender?.bottom.toFixed(1)}mm ${p.sender?.size}pt x${p.sender?.left.toFixed(1)}–${p.sender?.right.toFixed(1)}`
      + ` | address ${p.address.length} lines ${p.address[0]?.top.toFixed(1)}–${p.address.at(-1)?.bottom.toFixed(1)}mm ${p.address[0]?.size}pt, right ≤ ${Math.max(...p.address.map((a) => a.right)).toFixed(1)}`
      + ` | date ${p.date?.baseline.toFixed(1)} subject ${p.subject?.baseline.toFixed(1)} | banner ${p.bannerTop?.toFixed(1) ?? '-'}`);

  test('AC1–AC4: page 1 of every letter type made after the deploy is in PIN\'s fields', { tag: ['@SuperAdmin', '@PinLayout4387', '@ReadOnly'] }, async () => {
    test.setTimeout(300_000);
    const docs: [string, Buffer | null][] = [
      ['notice standard 10945', await pin.noticePdf(FRESH.noticeStandard)],
      ['notice Blanko 10946', await pin.noticePdf(FRESH.noticeBlanko)],
      ['notice standard+banner 10948', await pin.noticePdf(FRESH.noticeStandardBanner)],
      ['notice Blanko+banner 10949', await pin.noticePdf(FRESH.noticeBlankoBanner)],
      ...await Promise.all(FRESH.hono.map(async (id) => [`fee agreement ${id}`, await pin.honoPdf(id)] as [string, Buffer | null])),
      ...await Promise.all(FRESH.reports.map(async (id) => [`therapy report ${id}`, await pin.therapyReportPdf(id)] as [string, Buffer | null])),
      ['reminder copy 79 (R126-149, 31 Oct)', await pin.reminderPdf(FRESH.reminder.letter)],
      ...await Promise.all(FRESH.invoices.map(async (n) => [`invoice ${n} (${byNumber(n).invoiceType})`, await pin.invoicePdf(byNumber(n))] as [string, Buffer | null])),
    ];
    const failures: string[] = [];
    for (const [label, buf] of docs) {
      expect(buf, `${label}: PDF readable`).not.toBeNull();
      const p = readPage1(buf!);
      show(label, p);
      failures.push(...pinViolations(p).map((v) => `${label}: ${v}`));
      expect(p.sender!.size, `${label}: sender size`).toBeCloseTo(6, 1);
      for (const a of p.address) expect(a.size, `${label}: address size`).toBeCloseTo(10, 1);
    }
    expect(failures).toEqual([]);

    // The two notice versions stay distinct (AC1's "standard and Blanko versions").
    const text = async (id: number) => readPage1((await pin.noticePdf(id))!).text;
    expect(await text(FRESH.noticeBlanko)).toContain('Blanko');
    expect(await text(FRESH.noticeBlankoBanner)).toContain('Blanko');
    expect(await text(FRESH.noticeStandard)).not.toContain('Blanko');
    // The therapy report addresses the doctor (doctor, practice, street, postcode + city).
    const report = readPage1((await pin.therapyReportPdf(7180))!);
    expect(report.address.map((a) => a.text)).toEqual(['Frau Pia Laudahn', 'JhenQA Medical Center', 'Alt Lübras 6-7', '13469 Berlin']);
  });

  test('AC5 + AC8: the banner prints below the window; date line, subject and greeting keep today\'s place', { tag: ['@SuperAdmin', '@PinLayout4387', '@ReadOnly'] }, async () => {
    test.setTimeout(180_000);
    const old = readPage1((await pin.invoicePdf(byNumber(OLD.invoice)))!);
    expect(old.layout).toBe('old');
    show('old R1026-117', old);

    const banner = [
      ['notice 10948', readPage1((await pin.noticePdf(FRESH.noticeStandardBanner))!)],
      ['notice 10949', readPage1((await pin.noticePdf(FRESH.noticeBlankoBanner))!)],
      ['R126-132 (Curano)', readPage1((await pin.invoicePdf(byNumber('R126-132')))!)],
    ] as const;
    for (const [label, p] of banner) {
      expect(p.bannerTop, `${label}: carries the banner`).toBeDefined();
      expect(p.bannerTop!, `${label}: banner below the window`).toBeGreaterThan(92);
      expect(p.date!.baseline, `${label}: date line`).toBeCloseTo(old.date!.baseline, 1);
      expect(p.subject!.baseline, `${label}: subject`).toBeCloseTo(old.subject!.baseline, 1);
      expect(pinViolations(p), label).toEqual([]);
    }

    // Therapios-branded ("FT3815 Testentität") letters: no banner, and from 111 mm down the page
    // reads as before — date, subject and the greeting at the old letter's positions.
    const plain = [
      ['R1026-13 copayment', readPage1((await pin.invoicePdf(byNumber('R1026-13')))!)],
      ['R1026-3 PKV', readPage1((await pin.invoicePdf(byNumber('R1026-3')))!)],
      ['report 7180', readPage1((await pin.therapyReportPdf(7180))!)],
    ] as const;
    const greeting = (p: Page1) => p.lines.find((l) => /^Sehr geehrte/.test(l.text))?.baseline;
    for (const [label, p] of plain) {
      expect(p.sender!.text, `${label}: Therapios-branded`).toMatch(/FT3815 Testentität/);
      expect(p.bannerTop, `${label}: no banner`).toBeUndefined();
      expect(p.date!.baseline, `${label}: date line`).toBeCloseTo(old.date!.baseline, 1);
      expect(p.subject!.baseline, `${label}: subject`).toBeCloseTo(old.subject!.baseline, 1);
    }
    const pkv = plain[1][1];
    if (greeting(pkv) !== undefined) expect(greeting(pkv)!, 'PKV greeting at the old position').toBeCloseTo(greeting(old)!, 1);
  });

  test('AC6 row 1: documents issued before the deploy keep their stored old layout', { tag: ['@SuperAdmin', '@PinLayout4387', '@ReadOnly'] }, async () => {
    test.setTimeout(300_000);
    const r117 = readPage1((await pin.invoicePdf(byNumber(OLD.invoice)))!);
    show('R1026-117 (sent)', r117);
    expect(r117.layout).toBe('old');
    expect(r117.address[0].top, 'address still starts at ~45 mm').toBeLessThan(46);

    const reminderOld = readPage1((await pin.reminderPdf(FRESH.reminder.oldLetter))!);
    show('reminder copy 39 (4 Oct)', reminderOld);
    expect(reminderOld.layout).toBe('old');

    const report = readPage1((await pin.therapyReportPdf(OLD.sentReport))!);
    show('therapy report 7174 (sent, 23 Oct)', report);
    expect(report.layout).toBe('old');

    const notice = await pin.noticePdf(OLD.archivedNotice);
    if (notice) { const p = readPage1(notice); show('notice 10891 (archived)', p); expect(p.layout).toBe('old'); }

    // Every invoice that left "Not sent" before the deploy still serves its old PDF.
    const issued = invoices.filter((i) => i.status !== 'not_sent' && i.status !== 'cancelled' && i.invoiceType !== 'storno' && i.createdAt < BEFORE_DEPLOY);
    const sample = issued.filter((_, k) => k % Math.max(1, Math.floor(issued.length / 40)) === 0);
    const layouts = await pin.pool(sample, 6, async (i) => [i.invoiceNumber, (await pin.invoicePdf(i).then((b) => b && readPage1(b)))?.layout ?? 'missing'] as const);
    const count = (l: string) => layouts.filter(([, x]) => x === l).length;
    console.log(`issued pre-deploy invoices: ${sample.length} of ${issued.length} read — old ${count('old')}, pin ${count('pin')}, missing ${count('missing')}`);
    expect(layouts.filter(([, l]) => l === 'pin'), 'issued invoices re-rendered').toEqual([]);
    expect(count('old')).toBeGreaterThan(sample.length * 0.8);
  });

  test('AC7: every "Not sent" invoice and Storno off DATEV has the PIN layout, number, date and amount unchanged, except the skipped PKV ones', { tag: ['@SuperAdmin', '@PinLayout4387', '@ReadOnly', '@Slow'] }, async () => {
    test.setTimeout(1_800_000);
    const unsent = invoices.filter((i) => i.status === 'not_sent');
    type Row = { inv: InvoiceRow; datev: boolean; p: Page1 | null; amount?: number; issue?: string };
    const rows: Row[] = await pin.pool(unsent, 8, async (inv) => {
      const item = await pin.json(`/invoices/${inv.id}`);
      const buf = await pin.invoicePdf(inv);
      return { inv, datev: !!item.datevSyncedAt, p: buf && readPage1(buf), amount: item.invoiceAmount ?? inv.invoiceAmount, issue: item.issueDate ?? inv.issueDate ?? item.createdAt };
    });
    const target = rows.filter((r) => !r.datev && r.inv.createdAt < RUN_STARTED);
    const tally: Record<string, Record<string, number>> = {};
    const problems: string[] = [];
    const oldOnes: Row[] = [];
    for (const r of target) {
      const t = r.inv.invoiceType;
      const l = r.p?.layout ?? 'missing';
      (tally[t] ??= {})[l] = (tally[t][l] ?? 0) + 1;
      if (l === 'old') { oldOnes.push(r); continue; }
      if (l !== 'pin') { problems.push(`${r.inv.invoiceNumber}: ${l}`); continue; }
      const v = pinViolations(r.p!);
      if (v.length) problems.push(`${r.inv.invoiceNumber}: ${v.join('; ')}`);
      if (r.inv.invoiceNumber && !r.p!.subject?.text.includes(r.inv.invoiceNumber)) problems.push(`${r.inv.invoiceNumber}: subject "${r.p!.subject?.text}"`);
      if (r.issue && r.p!.date && !r.p!.date.text.includes(utcDate(r.issue))) problems.push(`${r.inv.invoiceNumber}: date "${r.p!.date.text}" vs issue ${utcDate(r.issue)}`);
      if (r.amount && t !== 'storno' && !r.p!.text.includes(euro(r.amount))) problems.push(`${r.inv.invoiceNumber}: amount ${euro(r.amount)} not printed`);
    }
    const datevUnsent = rows.filter((r) => r.datev);
    console.log('targets by type/layout', JSON.stringify(tally));
    console.log(`not sent but in DATEV: ${datevUnsent.length} — ${datevUnsent.map((r) => `${r.inv.invoiceNumber}:${r.p?.layout}`).join(', ')}`);
    console.log(`old layout among targets: ${oldOnes.map((r) => `${r.inv.invoiceNumber} (${r.inv.invoiceType}, ${r.amount ?? 'no amount'})`).join(', ')}`);
    console.log(`created after the run: ${rows.filter((r) => r.inv.createdAt >= RUN_STARTED).map((r) => `${r.inv.invoiceNumber}:${r.p?.layout}`).join(', ') || 'none'}`);
    expect(problems).toEqual([]);
    // Only PKV / Privat Basis invoices may be skipped, and the run reported 12.
    expect(oldOnes.filter((r) => r.inv.invoiceType !== 'pkv').map((r) => r.inv.invoiceNumber)).toEqual([]);
    expect(oldOnes.length).toBeLessThanOrEqual(12);
    // An unsent invoice already in DATEV is not rebuilt.
    expect(datevUnsent.filter((r) => r.inv.createdAt < BEFORE_DEPLOY && r.p?.layout === 'pin').map((r) => r.inv.invoiceNumber)).toEqual([]);
  });

  test('AC7: "Not sent" fee agreements and pre-treatment notices are rebuilt with their letter date', { tag: ['@SuperAdmin', '@PinLayout4387', '@ReadOnly', '@Slow'] }, async () => {
    test.setTimeout(1_800_000);
    for (const kind of ['honos', 'pre_treatment_notices'] as const) {
      const list = (await pin.all<any>(`/${kind}?status=not_sent`)).filter((d) => d.createdAt < RUN_STARTED);
      const res = await pin.pool(list, 10, async (d) => {
        const url = kind === 'honos' ? d.honoDocumentContentUrl : d.signedFileUrl;
        const buf = url ? await pin.pdf(url, false) : null;
        return { d, p: buf && readPage1(buf) };
      });
      const tally: Record<string, number> = {};
      const problems: string[] = [];
      for (const { d, p } of res) {
        const l = p?.layout ?? 'missing';
        tally[l] = (tally[l] ?? 0) + 1;
        if (l !== 'pin') continue;
        const v = pinViolations(p!);
        if (v.length) problems.push(`${kind} ${d.id}: ${v.join('; ')}`);
        if (p!.date && !p!.date.text.includes(utcDate(d.createdAt))) problems.push(`${kind} ${d.id}: date "${p!.date.text}" vs created ${utcDate(d.createdAt)}`);
      }
      console.log(`${kind}: ${list.length} not sent — ${JSON.stringify(tally)}`);
      expect(problems, kind).toEqual([]);
      // The run's failures: 1 fee agreement; 210 notices (163 file missing, 47 VO no longer newest).
      const notPin = list.length - (tally.pin ?? 0);
      expect(notPin, `${kind} not rebuilt`).toBeLessThanOrEqual(kind === 'honos' ? 1 : 210);
    }
  });
});
