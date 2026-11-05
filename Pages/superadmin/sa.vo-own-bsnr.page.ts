import { APIRequestContext } from '@playwright/test';
import { API_BASE, STAGING_CREDENTIALS } from '../util/api-token';

/**
 * RC 3.17 #4381: `app:prescription:backfill-own-bsnr` gives every UNBILLED GKV/BG VO without a BSNR of
 * its own its practice's main BSNR, so a later doctor move no longer changes the number it bills.
 *
 * The run left no log entry on the VOs it wrote, so its outcome is read as a STATE: after it, an
 * unbilled GKV/BG VO without its own BSNR may only be one the run lists (no practice, the practice
 * holds no main BSNR, practice deleted on 29 Oct), billed through a sent submission, or created
 * after the last real run.
 *
 * Reads, and their traps:
 * - `bsnr` is in the `/prescriptions` COLLECTION and omitted when null; the item read does not carry it.
 * - `exists[bsnr]` and `bsnr=` are silently ignored (every value returns the whole book), and so is
 *   `order[updatedAt]`; `insuranceType[]` and `exclude[treatmentStatus][]` do filter.
 * - The VO embeds its practice and its doctor's practice by id and name only; main numbers come from
 *   `/practice_bsnrs` (`isMain`).
 * - "Billed" also covers a VO in a `complete_and_sent` submission: membership is
 *   `/prescription_billing_batches` (one row per VO and submission), status is `/billing_batches`.
 */
export const DELETED_29_OCT = ['270706300', '273202100', '723238600', '724005200', '830039500', '727504400'];

export type Vo = {
  id: number; prescriptionId: string; treatmentStatus: string; insuranceType?: string; bsnr?: string;
  practice?: { id: number; name: string }; doctor?: { id: number; practice?: { id: number } };
};

export class VoOwnBsnrPage {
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
        const r = await this.request.get(`${API_BASE}${path}`, { headers: this.h, timeout: 180_000 });
        if (r.status() >= 500 && i < 3) { await new Promise((res) => setTimeout(res, 3000 * (i + 1))); continue; }
        if (!r.ok()) throw new Error(`GET ${path} → ${r.status()}`);
        return r.json();
      } catch (e) {
        if (i >= 3 || /→ 4\d\d/.test(String(e))) throw e;
        await new Promise((res) => setTimeout(res, 3000 * (i + 1)));
      }
    }
  }

  async patch(path: string, data: object): Promise<{ status: number; body: any }> {
    const r = await this.request.patch(`${API_BASE}${path}`, {
      headers: { ...this.h, 'content-type': 'application/merge-patch+json' }, data, timeout: 120_000,
    });
    return { status: r.status(), body: await r.json().catch(() => null) };
  }

  /** Every row of a collection, pages fetched `n` at a time. */
  async walk<T = any>(path: string, per = 100, n = 4): Promise<T[]> {
    const sep = path.includes('?') ? '&' : '?';
    const first = await this.json(`${path}${sep}itemsPerPage=${per}&page=1`);
    const pages = Math.ceil((first.totalItems ?? first.member.length) / per);
    const out: T[][] = [first.member];
    let next = 2;
    await Promise.all(Array.from({ length: n }, async () => {
      while (next <= pages) { const p = next++; out[p - 1] = (await this.json(`${path}${sep}itemsPerPage=${per}&page=${p}`)).member; }
    }));
    return out.flat();
  }

  /** practice id → { main number, every number } */
  async practiceNumbers(): Promise<Map<number, { main?: string; all: string[] }>> {
    const rows = await this.walk<any>('/practice_bsnrs', 200);
    const m = new Map<number, { main?: string; all: string[] }>();
    for (const r of rows) {
      const id = Number(String(r.practice).split('/').pop());
      const e = m.get(id) ?? { all: [] };
      e.all.push(r.number);
      if (r.isMain) e.main = r.number;
      m.set(id, e);
    }
    return m;
  }

  /** VO id → statuses of the submissions it sits in. */
  async submissionsByVo(): Promise<Map<number, string[]>> {
    const batches = await this.walk<any>('/billing_batches', 50, 2);
    const status = new Map<number, string>(batches.map((b) => [b.id, b.status]));
    const links = await this.walk<any>('/prescription_billing_batches', 200);
    const m = new Map<number, string[]>();
    for (const l of links) {
      const vo = l.prescription?.id;
      const bid = Number(String(l.billingBatch?.['@id'] ?? l.billingBatch ?? '').match(/billing_batches\/(\d+)/)?.[1]);
      if (!vo) continue;
      m.set(vo, [...(m.get(vo) ?? []), status.get(bid) ?? 'unknown']);
    }
    return m;
  }

  /** When the VO was created, from its `prescription_created` log entry. */
  async createdAt(voId: number): Promise<string | undefined> {
    const j = await this.json(`/prescription_logs?prescription=${voId}&type=prescription_created&itemsPerPage=5`);
    return j.member.find((l: any) => l.type === 'prescription_created')?.createdAt;
  }
}

/** Leading zeros do not distinguish a BSNR (`belongsToPractice()` matches that way). */
export const sameBsnr = (a?: string, b?: string) => !!a && !!b && a.replace(/^0+/, '') === b.replace(/^0+/, '');
