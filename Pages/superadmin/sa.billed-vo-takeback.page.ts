import { expect, type APIRequestContext } from '@playwright/test';
import { STAGING_CREDENTIALS } from '../util/api-token';

/**
 * RC 3.16 #3979 / #3980 / #4015 — taking a billed VO's validation back returns it to the status it had
 * just before it last became Abgerechnet. One rule (#3805's table), many entry points.
 *
 * These are verified from the VO change LOG, because every take-back moves a real VO out of a billing
 * submission and cannot be undone from a client. A take-back writes a status move out of Abgerechnet or
 * Archiviert (`meta.restore` on the archived path) within seconds of the validation change; the expected
 * result is derived from the most recent move INTO Abgerechnet before it.
 */
export const API_BASE = 'https://api.staging.therapios.de';

/** #3805's table. */
export function expectedAfterTakeBack(earlier: string | null): string {
  if (earlier === null || earlier === 'Archiviert') return 'Fertig Behandelt';
  if (earlier === 'Sent Back to Therapist') return 'For Review';
  return earlier;
}

/**
 * A status move. NOTE a submission send can be logged as its OWN entry type, `billing_batch_sent`, carrying
 * the move (e.g. "Abgelaufen -> Abgerechnet") — leave it out and a VO billed that way reads as having "no
 * earlier status" (3411-10 was).
 */
export const isStatusMove = (l: any) =>
  l.type === 'treatment_status_change' || (l.type === 'field_change' && l.meta?.field === 'treatmentStatus') || l.type === 'pkv_invoice_billed' || l.type === 'pkv_invoice_unbilled' || (l.type === 'billing_batch_sent' && !!l.newValue);
export const isValidationChange = (l: any) =>
  l.type === 'validation_status_change' || (l.type === 'field_change' && l.meta?.field === 'validationStatus');

export class BilledVoTakeBack {
  private token = '';
  constructor(private request: APIRequestContext) {}

  private async auth() {
    for (let i = 0; i < 6 && !this.token; i++) {
      const r = await this.request.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) this.token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
    }
  }

  async get(path: string): Promise<any> {
    await this.auth();
    for (let i = 0; ; i++) {
      const r = await this.request.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  }

  async vo(n: string) { return (await this.get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0]; }
  async logs(id: number): Promise<any[]> {
    return ((await this.get(`/prescription_logs?prescription=${id}&itemsPerPage=300`)).member ?? [])
      .sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }
  async batchLinks(id: number) { return ((await this.get(`/prescription_billing_batches?prescription.id=${id}&itemsPerPage=50`)).member ?? []).length; }

  /**
   * The take-back in a VO's log: the latest status move OUT of Abgerechnet/Archiviert that sits within
   * `windowS` seconds of a validation change (the nightly archive move itself is not a take-back), with
   * the earlier status derived from the most recent move into Abgerechnet before it.
   */
  takeBack(logs: any[], windowS = 15) {
    const t = (l: any) => Date.parse(l.createdAt);
    const moves = logs.filter((l) => isStatusMove(l) && ['Abgerechnet', 'Archiviert'].includes(l.oldValue) && !['Abgerechnet', 'Archiviert'].includes(l.newValue));
    const tb = [...moves].reverse().find((m) => logs.some((v) => isValidationChange(v) && Math.abs(t(v) - t(m)) <= windowS * 1000));
    if (!tb) return null;
    const into = [...logs].reverse().find((l) => isStatusMove(l) && l.newValue === 'Abgerechnet' && l.createdAt <= tb.createdAt);
    const earlier = into ? (into.oldValue ?? null) : null;
    const validation = logs.find((v) => isValidationChange(v) && Math.abs(t(v) - t(tb)) <= windowS * 1000);
    return { at: tb.createdAt, from: tb.oldValue, to: tb.newValue, restore: !!tb.meta?.restore, earlier, expected: expectedAfterTakeBack(earlier), validation: `${validation?.oldValue}→${validation?.newValue}`, intoAt: into?.createdAt };
  }
}
