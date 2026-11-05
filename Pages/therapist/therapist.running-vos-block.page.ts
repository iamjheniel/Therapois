import { expect, type Page, type Response } from '@playwright/test';

/**
 * RC 3.16 #4035 (PR #4052) — on the T Board v2, a patient's running VOs show as ONE joined block: one fill,
 * one left edge, the name bold on the first row and grey on the others, a chip "N laufende VOs" beside the
 * first name, "ICD · Heilmittel" under each VO number, and the past-VOs band below the block.
 *
 * Read-only. The screen is compared against the board's OWN payload (`/therapist-prescription-groups`,
 * captured as it loads — #3471): a group's `prescriptions` are its running rows. Shipped readers, from the
 * served bundle: the line is `${icd || EMPTY_CELL} · ${heilmittelCodes(row, isTherapist).join(', ') || EMPTY_CELL}`
 * where `heilmittelCodes` keeps `kind === 'treatment'` for a therapist and every code otherwise; the
 * block marker drives the rail row's fill (`#F2F0FA`) and 3px edge (`#39618E`, unless the row has its own).
 */
export const BLOCK_FILL = 'rgb(242, 240, 250)';
export const BLOCK_EDGE = 'rgb(57, 97, 142)';

export type PaintedRow = {
  vo: string; y: number; h: number; diag: string | null; name: string; nameFont: string; nameColor: string;
  chip: string | null; chipClipped: boolean; nameClipped: boolean; fill: string; edgeW: string; edgeColor: string; tbDue: boolean;
};

export class RunningVosBlock {
  payload: any = null;
  constructor(private page: Page) {}

  capture() {
    this.page.on('response', async (r: Response) => {
      const u = decodeURIComponent(r.url());
      if (/therapist-prescription-groups\?/.test(u) && !/view=facilities/.test(u) && r.request().method() === 'GET' && r.ok()) {
        try { const b = await r.json(); if (/[?&]therapist=/.test(u) && !/[?&]shared=/.test(u)) this.payload = b; else if (/[?&]shared=/.test(u) && !/[?&]therapist=/.test(u)) this.shared = b; } catch { /* body gone */ }
      }
    });
  }
  shared: any = null;

  async open(therapist: string, width = 1280, height = 900) {
    this.capture();
    await this.page.setViewportSize({ width, height });
    await this.page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
    await this.page.getByRole('button', { name: /Therapeut:in wählen/ }).first().click({ timeout: 120_000 });
    const dialog = this.page.locator('[role="dialog"]').first();
    await dialog.locator('input').first().fill(therapist.split(' ')[0]);
    await this.page.waitForTimeout(2500);
    await dialog.getByText(new RegExp(therapist)).first().click({ timeout: 30_000 });
    await expect.poll(() => (this.payload ? 1 : 0), { timeout: 180_000 }).toBe(1);
    await this.page.getByTestId('v2-rail-cell-prescriptionId').first().waitFor({ timeout: 180_000 });
  }

  /** Active groups from a payload: running VO numbers, past VOs, the patient name. */
  groups(body = this.payload): { name: string; running: any[]; past: any[] }[] {
    const root = body?.member?.[0] ?? {};
    return (root.active ?? []).map((g: any) => ({ name: g.patientName, running: g.prescriptions ?? [], past: g.completed ?? [] }));
  }

  async search(q: string) {
    const box = this.page.getByPlaceholder(/Suchen|Patient|VO/).first();
    await box.fill('');
    await box.fill(q);
    await this.page.keyboard.press('Enter');
    await this.waitStable();
  }

  async waitStable() {
    let last = '';
    await expect.poll(async () => { const k = JSON.stringify((await this.rows()).map((r) => [r.vo, r.y, r.chip])); const ok = k === last && k !== '[]'; last = k; return ok; }, { timeout: 60_000, intervals: [1500] }).toBe(true);
  }

  /** The painted rows in screen order. */
  async rows(): Promise<PaintedRow[]> {
    return this.page.evaluate(() => {
      const out: any[] = [];
      for (const cell of document.querySelectorAll('[data-testid="v2-rail-cell-prescriptionId"]')) {
        const rail = cell.parentElement as HTMLElement;
        const rr = rail.getBoundingClientRect();
        if (!rr.height) continue;
        const patient = rail.querySelector('[data-testid="v2-rail-cell-patient"]') as HTMLElement | null;
        const leaves = patient ? [...patient.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e.textContent || '').trim()) as HTMLElement[] : [];
        const nameLeaf = leaves[0];
        const chip = patient?.querySelector('[data-testid="board-running-vos-chip"]') as HTMLElement | null;
        const chipText = chip ? [...chip.querySelectorAll('*')].find((e) => e.childElementCount === 0) as HTMLElement : null;
        const cs = getComputedStyle(rail);
        const ncs = nameLeaf ? getComputedStyle(nameLeaf) : null;
        out.push({
          vo: (cell as HTMLElement).innerText.split('\n')[0].trim(),
          y: Math.round(rr.y), h: Math.round(rr.height),
          diag: (cell.querySelector('[data-testid="board-block-diagnosis"]') as HTMLElement | null)?.textContent ?? null,
          name: nameLeaf?.textContent ?? '', nameFont: ncs?.fontFamily ?? '', nameColor: ncs?.color ?? '',
          chip: chip?.textContent ?? null,
          chipClipped: chipText ? chipText.scrollWidth > chipText.clientWidth + 1 : false,
          nameClipped: nameLeaf ? nameLeaf.scrollWidth > nameLeaf.clientWidth + 1 : false,
          fill: cs.backgroundColor, edgeW: cs.borderLeftWidth, edgeColor: cs.borderLeftColor,
          tbDue: /TB fällig/i.test(patient?.textContent ?? ''),
        });
      }
      return out.sort((a, b) => a.y - b.y);
    });
  }

  /** Past-VOs bands ("N vergangene VO(s) anzeigen|ausblenden") with their y. */
  async bands(): Promise<{ text: string; y: number }[]> {
    return this.page.evaluate(() => [...document.querySelectorAll('#root *')]
      .filter((e) => e.childElementCount === 0 && /^\d+ vergangene VOs? (anzeigen|ausblenden)$/.test((e.textContent || '').trim()) && (e as HTMLElement).getClientRects().length)
      .map((e) => ({ text: (e.textContent || '').trim(), y: Math.round(e.getBoundingClientRect().y) })));
  }

  /** "Aktive Patienten N" header, the "Meine VOs N" tab and the "X VOs · Y aktiv" summary. */
  async counts() {
    const t = await this.page.evaluate(() => document.body.innerText);
    const m = (re: RegExp) => { const x = t.match(re); return x ? Number(x[1]) : null; };
    const tab = await this.page.locator('[role="tab"]').first().innerText();
    return { activePatients: m(/Aktive Patienten\s*\n?\s*(\d+)/i), tab: Number(tab.match(/(\d+)/)?.[1] ?? NaN), summary: t.match(/(\d+) VOs · (\d+) aktiv/)?.slice(1).map(Number) ?? null };
  }
}

/** The line the shipped `S` component paints for a row (admin/super admin view: every code). */
export function expectedDiag(vo: any, isTherapist = false): string {
  const codes = (vo.treatmentCodes ?? []).filter((c: any) => !isTherapist || c.kind === 'treatment').map((c: any) => c.code);
  return `${vo.icdCode?.code || '–'} · ${codes.join(', ') || '–'}`;
}
export const normDash = (s: string | null) => (s ?? '').replace(/[–-](?= ·|$)/g, '–').replace(/^-/, '–');
