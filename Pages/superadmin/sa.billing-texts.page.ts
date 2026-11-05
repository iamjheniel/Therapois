import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { STAGING_CREDENTIALS, type Credentials } from '../util/api-token';
import { pdfDocText } from '../util/pdf-layout';

/**
 * RC 3.16 #3955 — billing texts: credit notes, the cancel window and four billing messages say what
 * really happens. Shipped as ONE commit, `0e013c2061` ("fix(app): correct the billing texts of storno,
 * cancel, lock, regenerate and generate", Ref #3955, 2026-10-06) on `release/3.16.0`.
 *
 *  - AC1 `storno.html.twig` + `StornoInvoiceRenderer` (`is_copayment` from the ORIGINAL invoice's type).
 *    Credit notes are rendered once and stored (#3332), so only those created after the deploy carry it.
 *  - AC2 `CancelInvoiceDialog`: `needsStorno = !isDraftTierInvoice(invoice)` (Not Sent AND never synced
 *    to DATEV → no credit note) drives text + button; the toast reads the cancel RESPONSE's `stornoNumber`.
 *  - AC3 the validation screen's banner moved to its own key `billing.reset_validation.locked_banner`.
 *  - AC4 `GET /prescriptions/{id}/invoice-regeneration-preview` now carries a LIVE `billingEntity`, and
 *    the Regenerate dialog lets it override the row's (possibly stale, persisted) copy once loaded.
 *  - AC5 the Hono warning in Status & Workflow renders only when `!isEdit`.
 *  - AC6 a refused "Rechnung erstellen" appends the row's reason (`invoiceGenerationFailureDetail`).
 */

export const API_BASE = 'https://api.staging.therapios.de';
export const PKV_SEARCH = /Rechnungs-Nr\. suchen/;

export const TEXT = {
  cancelMsg: 'Wählen Sie einen Grund für die Stornierung dieser Rechnung. Zusammen mit der Stornierung wird automatisch eine Stornorechnung erstellt.',
  cancelMsgNoStorno: 'Wählen Sie einen Grund für die Stornierung dieser Rechnung. Diese Rechnung wurde noch nicht versendet, deshalb wird keine Stornorechnung erstellt.',
  confirm: 'Storno erstellen',
  confirmNoStorno: 'Rechnung stornieren',
  success: (n: string) => `Rechnung storniert. Stornorechnung ${n} erstellt (Nicht gesendet).`,
  successNoStorno: 'Rechnung storniert. Es wurde keine Stornorechnung benötigt, da die Rechnung noch nicht versendet war.',
  bannerDe: 'Diese VO ist gesperrt (Validiert). Admins können den Validierungsstatus zurücksetzen, um Änderungen vorzunehmen.',
  bannerEn: 'This VO is locked (Validated). Admins can revert the validation status to make changes.',
  bannerOldDe: 'Nur Super-Admins können den Validierungsstatus zurücksetzen',
  hono: 'Hono nicht unterschrieben',
  generateFailed: 'Rechnung konnte nicht erstellt werden',
};

export class BillingTextsApi {
  private token: string | null = null;
  constructor(private request: APIRequestContext, private creds: Credentials = STAGING_CREDENTIALS.superadmin) {}

  private async bearer(): Promise<string> {
    if (this.token) return this.token;
    for (let i = 0; i < 6; i++) {
      const r = await this.request.post(`${API_BASE}/auth`, { data: { username: this.creds.email, password: this.creds.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) return (this.token = (await r.json()).token as string);
      await new Promise((z) => setTimeout(z, 10_000));
    }
    throw new Error('POST /auth failed');
  }

  /** Retries a 5xx and a thrown transport error. */
  async get<T = any>(path: string): Promise<T> {
    let last = '';
    for (let i = 0; i < 5; i++) {
      try {
        const r = await this.request.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${await this.bearer()}`, Accept: 'application/ld+json' }, timeout: 180_000 });
        if (r.ok()) return (await r.json()) as T;
        last = `status ${r.status()}`;
        if (r.status() < 500) break;
      } catch (e) { last = String(e).slice(0, 120); }
      await new Promise((z) => setTimeout(z, 4000 * (i + 1)));
    }
    throw new Error(`GET ${path} failed: ${last}`);
  }

  /** The billing row(s) exactly as PKV-Abrechnung / Zuzahlungsverwaltung read them. */
  async billingRows(vos: string[]): Promise<any[]> {
    const b = await this.get(`/prescriptions?${vos.map((v) => `prescriptionId[]=${v}`).join('&')}&groups[]=billing:read&itemsPerPage=50`);
    return b.member ?? [];
  }

  async invoicesOf(prescriptionDbId: number): Promise<any[]> {
    return (await this.get(`/invoices?prescription=${prescriptionDbId}&groups[]=invoice-list:read&itemsPerPage=50`)).member ?? [];
  }

  /** Every invoice, `invoice-list:read` (carries `invoiceType`, incl. `storno`). */
  async allInvoices(): Promise<any[]> {
    const out: any[] = [];
    for (let p = 1; ; p++) {
      const b = await this.get(`/invoices?groups[]=invoice-list:read&itemsPerPage=200&page=${p}`);
      out.push(...(b.member ?? []));
      if ((b.member ?? []).length < 200) break;
    }
    return out;
  }

  /** A credit note's stored PDF, addressed by the ORIGINAL invoice (#3493). A fresh one may answer 202 pending. */
  async stornoText(originalInvoiceId: number): Promise<string> {
    for (let i = 0; i < 8; i++) {
      const r = await this.request.get(`${API_BASE}/invoices/${originalInvoiceId}/storno/download`, { headers: { Authorization: `Bearer ${await this.bearer()}` }, timeout: 120_000 });
      if (r.status() === 200) return pdfDocText(await r.body()).replace(/\s+/g, ' ');
      await new Promise((z) => setTimeout(z, 4000));
    }
    throw new Error(`storno of invoice ${originalInvoiceId} not downloadable`);
  }

  async regenerationPreview(prescriptionDbId: number): Promise<{ status: number; body: any }> {
    const r = await this.request.get(`${API_BASE}/prescriptions/${prescriptionDbId}/invoice-regeneration-preview`, { headers: { Authorization: `Bearer ${await this.bearer()}`, Accept: 'application/json' }, timeout: 120_000 });
    return { status: r.status(), body: await r.json().catch(() => null) };
  }
}

// ───────────────────────────────── the screens ─────────────────────────────────

/** Visible leaf texts on the page (portals included). */
export async function leaves(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('body *')]
    .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0)
    .map((e) => (e.textContent || '').trim()).filter(Boolean));
}

/** Narrows a billing table to one VO with its own search (one search per tab — the box takes no second). */
export async function searchBilling(page: Page, vo: string) {
  const box = page.getByPlaceholder(PKV_SEARCH).filter({ visible: true }).first();
  await box.fill(vo, { timeout: 30_000 });
  await box.press('Enter');
  await expect(page.getByText(vo, { exact: true }).first()).toBeVisible({ timeout: 120_000 });
  await page.waitForTimeout(2_000);
}

/** Ticks the row of a VO: its select box is covered, so it only answers a mouse click at its position (#3963). */
export async function tickRow(page: Page, vo: string) {
  const cell = page.getByText(vo, { exact: true }).first();
  await cell.scrollIntoViewIfNeeded();
  const c = (await cell.boundingBox())!;
  const boxes = await page.locator('[role="checkbox"]').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, cx: r.x + r.width / 2, w: r.width }; }));
  const box = boxes.filter((b) => b.w > 0 && Math.abs(b.y - (c.y + c.height / 2)) < 20 && b.x < c.x).sort((a, b) => a.x - b.x)[0];
  expect(box, `${vo}: the row has a select box`).toBeTruthy();
  await page.mouse.click(box.cx, box.y);
  await expect(page.getByText(/^1 (ausgewählt|VO ausgewählt)/).first()).toBeVisible({ timeout: 15_000 });
}

/**
 * The open dialog's own texts: the ancestor of `anchor` that also holds an "Abbrechen". The bulk bar
 * carries a "Rechnung stornieren" button too, so the confirm label must be read INSIDE the dialog.
 */
export async function dialogTexts(page: Page, anchor: RegExp): Promise<string[]> {
  return page.evaluate((src) => {
    const re = new RegExp(src);
    const leafs = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0);
    const start = leafs.find((e) => re.test((e.textContent || '').trim()));
    if (!start) return [];
    let box: Element | null = start;
    while (box && !/(^|\n)Abbrechen(\n|$)/.test((box as HTMLElement).innerText || '')) box = box.parentElement;
    if (!box) return [];
    return [...box.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0)
      .map((e) => (e.textContent || '').trim()).filter(Boolean);
  }, anchor.source);
}

/** A button inside the open dialog (`anchor` as in {@link dialogTexts}), by its exact label. */
export function dialogButton(page: Page, anchor: RegExp, label: string) {
  return page.locator('div', { has: page.getByText(anchor) })
    .filter({ has: page.getByText('Abbrechen', { exact: true }) })
    .last()
    .getByText(label, { exact: true })
    .last();
}

/** Watches for a toast whose text matches `re` from now on (toasts vanish within seconds). */
export async function watchToasts(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const w = window as any;
    w.__toasts = [];
    new MutationObserver(() => {
      for (const e of document.querySelectorAll('body *')) {
        if (e.childElementCount !== 0) continue;
        const t = (e.textContent || '').trim();
        if (/^Rechnung (storniert|konnte|kann)/.test(t) && !w.__toasts.includes(t)) w.__toasts.push(t);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  return () => page.evaluate(() => (window as any).__toasts as string[]);
}
