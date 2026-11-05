import { APIRequestContext } from '@playwright/test';
import { API_BASE, STAGING_CREDENTIALS } from '../util/api-token';
import { pdfDocText, pdfPages, PdfPage, TextRun } from '../util/pdf-layout';

/**
 * RC 3.17 #4387: the sender line and the recipient address on page 1 of every letter Flow makes
 * for PIN's eBrief service move into PIN's fields (sender line 48–52 mm at 6 pt, address 63–90 mm
 * at 10 pt, both from 25.4 mm), and a one-time command (`app:document:rebuild-unsent-pin-layout`)
 * re-renders the documents still "Not sent" at the deploy.
 *
 * Everything here is READ: stored invoice PDFs (`/invoices/{id}/download`, the Storno through its
 * original invoice), the S3 file of a pre-treatment notice (`signedFileUrl`) or fee agreement
 * (`honoDocumentContentUrl`), a stored therapy report (`contentUrl`) and a stored reminder copy
 * (`/invoice_reminder_letters/{id}/signed-url`). No letter is generated.
 *
 * ## Measuring
 *
 * `pdf-layout` gives each run's BASELINE in points from the bottom. A glyph box is taken as
 * baseline − 0.905 × size (Liberation Sans' ascent) to baseline + 0.212 × size (its descent).
 * The end of a line is computed from Arial/Liberation Sans advance widths, which the run does not
 * carry; the table below is the metric-compatible Helvetica set.
 *
 * Measured shapes on staging (2026-11-02), in mm from the top / left:
 *
 * | Layout | Sender line | Address lines | Date line | Subject |
 * |---|---|---|---|---|
 * | old (e.g. R1026-117) | baseline 39.7, 4.5 pt, x 24.6 | baselines 47.1…60.1, 8.25 pt, x 24.6 | 113.0 | 122.8 |
 * | PIN | baseline 50.5, 6 pt, x 25.6 | baselines 66.9…82.8 (5.3 mm pitch), 10 pt, x 25.6 | 113.0 | 122.8 |
 *
 * The rebrand banner (headline "Therapios heißt jetzt Curano!") sits UNDER the subject, in a
 * 160 × 23.5 mm box from 128.6 mm, so the date line and subject keep their place with it on.
 */

export const MM = 25.4 / 72;
const ASCENT = 0.905;
const DESCENT = 0.212;

// Helvetica/Arial advance widths (1/1000 em) for 32..126; Liberation Sans is metric-compatible.
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556,
  278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const EXTRA: Record<string, number> = { 'ä': 556, 'ö': 556, 'ü': 556, 'ß': 611, 'Ä': 667, 'Ö': 778, 'Ü': 722, 'é': 556, '–': 556, '·': 278 };
export function textWidthMm(text: string, size: number): number {
  let u = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    u += c >= 32 && c <= 126 ? W[c - 32] : EXTRA[ch] ?? 556;
  }
  return (u / 1000) * size * MM;
}

export interface Line {
  text: string;
  size: number;
  baseline: number; // mm from the top
  top: number;
  bottom: number;
  left: number;
  right: number;
  bold: boolean;
}

function lineOf(page: PdfPage, run: TextRun): Line {
  const baseline = (page.height - run.y) * MM;
  const s = run.size * MM;
  const left = run.x * MM;
  return {
    text: run.text, size: run.size, baseline,
    top: baseline - ASCENT * s, bottom: baseline + DESCENT * s,
    left, right: left + textWidthMm(run.text, run.size), bold: /Bold/i.test(run.font),
  };
}

export type Layout = 'pin' | 'old' | 'other';

export interface Page1 {
  layout: Layout;
  lines: Line[];
  sender?: Line;
  address: Line[];
  date?: Line;
  subject?: Line;
  /** Every line or filled rectangle inside PIN's window (46–92 mm × 23.3–112.3 mm) that is neither the sender nor the address. */
  windowIntruders: string[];
  /** Anything touching PIN's machine-code square (54–61 mm × 84–91 mm). */
  machineCodeIntruders: string[];
  bannerTop?: number;
  text: string;
}

const overlaps = (a1: number, a2: number, b1: number, b2: number) => a1 < b2 && b1 < a2;

export function readPage1(buf: Buffer): Page1 {
  const page = pdfPages(buf)[0];
  const lines = page.runs.filter((r) => r.text.trim()).map((r) => lineOf(page, r)).sort((a, b) => a.baseline - b.baseline || a.left - b.left);
  const near = (l: Line, size: number) => Math.abs(l.size - size) < 0.05;
  const pinSender = lines.find((l) => near(l, 6) && l.baseline > 44 && l.baseline < 56);
  const oldSender = lines.find((l) => near(l, 4.5) && l.baseline < 44);
  const layout: Layout = pinSender ? 'pin' : oldSender ? 'old' : 'other';
  const sender = pinSender ?? oldSender;
  const addrSize = layout === 'pin' ? 10 : 8.25;
  const address = lines.filter((l) => near(l, addrSize) && sender && l.baseline > sender.baseline && l.baseline < 95);
  const date = lines.find((l) => /\d{2}\.\d{2}\.\d{4}\s*$/.test(l.text) && l.baseline > 100 && l.baseline < 118);
  const subject = lines.find((l) => l.bold && l.baseline > 115 && l.baseline < 130);

  const known = new Set<Line>([...(sender ? [sender] : []), ...address]);
  const windowIntruders: string[] = [];
  const machineCodeIntruders: string[] = [];
  for (const l of lines) {
    if (!known.has(l) && overlaps(l.top, l.bottom, 46, 92) && overlaps(l.left, l.right, 23.3, 112.3)) windowIntruders.push(`text "${l.text}" @${l.top.toFixed(1)}mm`);
    if (overlaps(l.top, l.bottom, 54, 61) && overlaps(l.left, l.right, 84, 91)) machineCodeIntruders.push(`text "${l.text}"`);
  }
  for (const r of page.rects) {
    const top = (page.height - r.y - r.h) * MM, bottom = (page.height - r.y) * MM, left = r.x * MM, right = (r.x + r.w) * MM;
    if (overlaps(top, bottom, 46, 92) && overlaps(left, right, 23.3, 112.3)) windowIntruders.push(`rect @${top.toFixed(1)}mm`);
    if (overlaps(top, bottom, 54, 61) && overlaps(left, right, 84, 91)) machineCodeIntruders.push(`rect @${top.toFixed(1)}mm`);
  }
  const banner = lines.find((l) => /Therapios heißt jetzt Curano/.test(l.text));
  return {
    layout, lines, sender, address, date, subject, windowIntruders, machineCodeIntruders,
    bannerTop: banner?.top, text: pdfDocText(buf),
  };
}

/** Criteria 2–4 for one page 1, as a list of violations (empty = pass). */
export function pinViolations(p: Page1): string[] {
  const v: string[] = [];
  if (p.layout !== 'pin') return [`layout is ${p.layout}`];
  const s = p.sender!;
  if (s.top < 48 || s.bottom > 52) v.push(`sender ${s.top.toFixed(2)}–${s.bottom.toFixed(2)} mm, not inside 48–52`);
  if (s.left < 25.4) v.push(`sender starts at ${s.left.toFixed(2)} mm`);
  if (s.right >= 103) v.push(`sender ends at ${s.right.toFixed(2)} mm`);
  if (s.bold) v.push('sender is bold');
  if (p.address.length < 1) v.push('no address line'); // a patient with no saved address prints the name alone (fee agreements 642–645)
  for (const a of p.address) {
    if (a.top < 63 || a.bottom > 90) v.push(`address "${a.text}" ${a.top.toFixed(2)}–${a.bottom.toFixed(2)} mm`);
    if (a.left < 25.4) v.push(`address "${a.text}" starts at ${a.left.toFixed(2)} mm`);
    if (a.right >= 110) v.push(`address "${a.text}" ends at ${a.right.toFixed(2)} mm`);
    if (a.bold) v.push(`address "${a.text}" is bold`);
  }
  for (let i = 1; i < p.address.length; i++) {
    const gap = p.address[i].top - p.address[i - 1].bottom;
    if (gap < 0.5 || gap > 2.5) v.push(`gap ${gap.toFixed(2)} mm between address lines ${i} and ${i + 1}`);
  }
  v.push(...p.windowIntruders.map((x) => `in window: ${x}`), ...p.machineCodeIntruders.map((x) => `on machine code: ${x}`));
  if (p.bannerTop !== undefined && p.bannerTop < 92) v.push(`banner starts at ${p.bannerTop.toFixed(1)} mm`);
  return v;
}

export type InvoiceRow = { id: number; invoiceNumber?: string; status: string; invoiceType: string; createdAt: string; issueDate?: string; invoiceAmount?: number; prescription: { '@id': string; prescriptionId: string } };

export class PinLetterLayoutPage {
  private token = '';
  constructor(private readonly request: APIRequestContext) {}

  async login(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      const r = await this.request.post(`${API_BASE}/auth`, {
        data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password },
      });
      if (r.ok()) { this.token = (await r.json()).token; return; }
      await new Promise((res) => setTimeout(res, 15_000));
    }
    throw new Error('POST /auth failed');
  }

  private get h() { return { authorization: `Bearer ${this.token}`, accept: 'application/ld+json' }; }

  async json(path: string): Promise<any> {
    for (let i = 0; ; i++) {
      try {
        const r = await this.request.get(`${API_BASE}${path}`, { headers: this.h, timeout: 120_000 });
        if (r.status() >= 500 && i < 3) { await new Promise((res) => setTimeout(res, 3000 * (i + 1))); continue; }
        if (!r.ok()) throw new Error(`GET ${path} → ${r.status()}`);
        return r.json();
      } catch (e) {
        if (i >= 3 || /→ 4\d\d/.test(String(e))) throw e;
        await new Promise((res) => setTimeout(res, 3000 * (i + 1)));
      }
    }
  }

  /** A PDF, or null on 403/404 (a file missing from staging storage). `auth` false for S3 URLs. */
  async pdf(url: string, auth = true): Promise<Buffer | null> {
    for (let i = 0; ; i++) {
      try {
        const r = await this.request.get(url.startsWith('http') ? url : `${API_BASE}${url}`, { headers: auth ? { authorization: `Bearer ${this.token}` } : {}, timeout: 120_000 });
        if (r.status() === 403 || r.status() === 404) return null;
        if (r.status() >= 500 && i < 3) { await new Promise((res) => setTimeout(res, 3000 * (i + 1))); continue; }
        if (!r.ok()) throw new Error(`GET ${url} → ${r.status()}`);
        const b = await r.body();
        return b.subarray(0, 5).toString() === '%PDF-' ? b : null;
      } catch (e) {
        if (i >= 3) throw e;
        await new Promise((res) => setTimeout(res, 3000 * (i + 1)));
      }
    }
  }

  async all<T = any>(path: string, per = 200): Promise<T[]> {
    const out: T[] = [];
    for (let p = 1; ; p++) {
      const sep = path.includes('?') ? '&' : '?';
      const r = await this.json(`${path}${sep}itemsPerPage=${per}&page=${p}`);
      out.push(...r.member);
      if (r.member.length < per) return out;
    }
  }

  invoices(): Promise<InvoiceRow[]> { return this.all('/invoices?groups[]=invoice-list:read'); }

  /** The stored PDF of an invoice; a Storno is served through its original invoice. */
  async invoicePdf(inv: { id: number; invoiceType: string }): Promise<Buffer | null> {
    if (inv.invoiceType !== 'storno') return this.pdf(`/invoices/${inv.id}/download`);
    const item = await this.json(`/invoices/${inv.id}`);
    return this.pdf(`/invoices/${item.originalInvoice.id}/storno/download`);
  }

  async noticePdf(id: number): Promise<Buffer | null> {
    const n = await this.json(`/pre_treatment_notices/${id}`);
    return n.signedFileUrl ? this.pdf(n.signedFileUrl, false) : null;
  }

  async honoPdf(id: number): Promise<Buffer | null> {
    const h = await this.json(`/honos/${id}`);
    return h.honoDocumentContentUrl ? this.pdf(h.honoDocumentContentUrl, false) : null;
  }

  async therapyReportPdf(id: number): Promise<Buffer | null> {
    const r = await this.json(`/therapy_reports/${id}`);
    return this.pdf(r.contentUrl);
  }

  /** Stored reminder copies of the invoice on this VO, oldest first. */
  async reminderLetters(prescriptionId: number): Promise<{ id: number; generatedAt: string }[]> {
    const r = await this.json(`/prescriptions?id[]=${prescriptionId}&groups[]=billing:read`);
    return r.member[0]?.invoice?.reminderLetters ?? [];
  }

  async reminderPdf(letterId: number): Promise<Buffer | null> {
    const r = await this.json(`/invoice_reminder_letters/${letterId}/signed-url`);
    const url = r.url ?? r.signedUrl ?? r.contentUrl;
    return url ? this.pdf(url, false) : null;
  }

  /** Runs `fn` over `items` with `n` in flight. */
  async pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
    }));
    return out;
  }
}

/** "dd.mm.yyyy" of an ISO instant in Berlin time. */
export function berlinDate(iso: string): string {
  return new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso));
}

/**
 * "dd.mm.yyyy" of an ISO instant's UTC day. Letters print the issue/letter date this way — an invoice
 * issued at 22:40 UTC on 2 Oct prints "02.10.2026" although it is 3 Oct in Berlin, on never-rebuilt
 * invoices too (R126-134), so this is the date the rebuild must keep.
 */
export function utcDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
}

/** 24.8 → "24,80", 1234.5 → "1.234,50". */
export function euro(n: number): string {
  return new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(n));
}
