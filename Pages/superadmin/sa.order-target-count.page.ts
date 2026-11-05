import { expect, type APIRequestContext } from '@playwright/test';
import { STAGING_CREDENTIALS } from '../util/api-token';
import { pdfPages, pageText, type PdfPage, type TextRun } from '../util/pdf-layout';

/**
 * RC 3.17 epic #4042 "Ordering -- Doctors Are Asked for the Highest Allowed Treatment Count":
 * #4043 (first order form + the target-count rule, commit e39a5f2a9e, Ref #4043 #4044, no PR),
 * #4044 (reminder form, same commit), #4045 (increase status + "Keine Erhöhung möglich", PR #4211),
 * #4046 ("Erhöhung nicht umgesetzt" view, PR #4214).
 *
 * The API (measured 2026-10-22):
 *  - The target count is served on every `/v2/prescriptions` row as `desiredCount`, the resolved
 *    status as `increaseStatus` (`requested` | `not_needed` | `declined` | omitted).
 *  - Forms are `POST /preview {template: 'order'|'follow_up', data: {date, rows, address, erName}}`;
 *    `address: 'ER'` is the Einrichtung version, anything else the Teltow one. The server rebuilds the
 *    rows from `rows[].prescriptionId`. A PREVIEW STAMPS NOTHING — the status is stamped by
 *    `POST /prescriptions/increase-status/stamp {prescriptionIds}`, which the app calls on "Download PDF".
 *  - Mark / undo: `POST /prescriptions/increase-decline/bulk {prescriptionIds, reason}` and
 *    `/increase-allow/bulk {prescriptionIds}` (ROLE_ADMIN); logs `increase_declined` (reason) and
 *    `increase_decline_cleared`.
 *  - The view: `increaseNotImplemented=true` on `/v2/prescriptions` (list) AND `/prescriptions`
 *    (the label's count). An entry is written only through `PrescriptionParentLinkerService::link()` —
 *    i.e. a VO saved with `parentPrescriptionId` (create/edit), a restore, or the import. A plain
 *    `PATCH parent {followupPrescription}` links the chain but writes NO entry, deliberately.
 *
 * Fixtures: throw-away VOs for QA patient 9597 at the PM's practice 1715 "Praxis FT4042P17 Ordering"
 * (care homes 305 "Haus A FT4043P17", address ending ", Germany", and 306 "Haus B", no address),
 * soft-deleted after each test. Forms are only PREVIEWED from the PM's own fixtures.
 */
export const API = 'https://api.staging.therapios.de';
export const PRACTICE = 1715; export const HAUS_A = 305; export const HAUS_B = 306;
export const TR = { KGH: 16, MTH: 48, MFBE: 25, NOBE: 32, LE30H: 28, KGBV: 95 } as const;
export const CAP = 12;
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());

/** #4043 AC1, ported: null = no target count. */
export function targetOf(vo: { insuranceType?: string; blankoVO?: boolean; lhbBvbStatus?: string | null; diagnosisGroup?: string | null }, catalogMax: Map<string, number>): number | null {
  if (vo.insuranceType !== 'public' || vo.blankoVO) return null;
  if (vo.lhbBvbStatus) return CAP;
  const g = (vo.diagnosisGroup ?? '').trim();
  if (!g || !catalogMax.has(g)) return null;
  return Math.min(catalogMax.get(g)!, CAP);
}

/** A run of adjacent glyphs on one line (this PDF writes one text run per glyph). */
export type Segment = { page: number; x: number; y: number; size: number; text: string; color: [number, number, number] };

export function segments(pages: PdfPage[]): Segment[] {
  const out: Segment[] = [];
  pages.forEach((p, page) => {
    const lines = new Map<number, TextRun[]>();
    for (const r of p.runs) { const k = Math.round(r.y * 2) / 2; (lines.get(k) ?? lines.set(k, []).get(k)!).push(r); }
    for (const [y, rs] of lines) {
      rs.sort((a, b) => a.x - b.x);
      let cur: Segment | null = null; let lastX = -1e9;
      for (const r of rs) {
        if (cur && r.x - lastX < r.size * 1.4) { cur.text += r.text; }
        else { if (cur) out.push(cur); cur = { page, x: r.x, y, size: r.size, text: r.text, color: r.color }; }
        lastX = r.x;
      }
      if (cur) out.push(cur);
    }
  });
  return out.map((g) => ({ ...g, text: g.text.replace(/\s+/g, ' ').trim() })).filter((g) => g.text);
}

/** The table of a rendered form, by column: the "Heilmittel" cells and the 5th column's cells. */
export function readForm(buf: Buffer) {
  const pages = pdfPages(buf);
  const text = pages.map((p) => pageText(p)).join('\n');
  const segs = segments(pages);
  const head = (re: RegExp) => segs.find((g) => re.test(g.text));
  const hHeil = head(/^Heilmittel$/); const hFifth = head(/^(Änderung|Ihr Kommentar)/);
  const heilX = hHeil?.x ?? 0; const fifthX = hFifth?.x ?? 9999;
  const inBand = (g: Segment, a: number, b: number) => g.x >= a - 2 && g.x < b - 2;
  const counts = (a: number, b: number) => segs.filter((g) => inBand(g, a, b) && /^\d+x\b/.test(g.text)).sort((p, q) => p.page - q.page || q.y - p.y).map((g) => g.text);
  return {
    pages, text, segs, raw: buf.toString('latin1'),
    currentCounts: counts(heilX, fifthX), changeCounts: counts(fifthX, 9999),
    sizeOf: (re: RegExp) => [...new Set(segs.filter((g) => re.test(g.text)).map((g) => Math.round(g.size * 10) / 10))],
    has: (sub: string) => segs.some((g) => g.text === sub),
    red: segs.filter((g) => g.color[0] > 0.5 && g.color[1] < 0.35 && g.color[2] < 0.35).map((g) => g.text).join(' '),
  };
}

export class OrderApi {
  private token = '';
  readonly created: number[] = [];
  private seed: any = null;
  constructor(private request: APIRequestContext, private creds = STAGING_CREDENTIALS.superadmin) {}

  async bearer() {
    for (let i = 0; i < 6 && !this.token; i++) {
      const r = await this.request.post(`${API}/auth`, { data: { username: this.creds.email, password: this.creds.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) this.token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
    }
    expect(this.token, `logged in as ${this.creds.email}`).toBeTruthy();
    return this.token;
  }
  async get(path: string, accept = 'application/json'): Promise<any> {
    await this.bearer();
    for (let i = 0; ; i++) {
      const r = await this.request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: accept }, timeout: 180_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 6) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r?.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  }
  async send(method: 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown, contentType = 'application/json') {
    await this.bearer();
    const r = await this.request.fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': contentType, Accept: 'application/ld+json' }, data: data === undefined ? undefined : JSON.stringify(data), timeout: 180_000 });
    const text = await r.text(); let body: any = text; try { body = JSON.parse(text); } catch { /* raw */ }
    return { status: r.status(), body };
  }

  async catalogMax(): Promise<Map<string, number>> {
    const m = new Map<string, number>();
    for (let p = 1; p < 10; p++) {
      const page = await this.get(`/remedy_catalogs?itemsPerPage=100&page=${p}`);
      for (const c of page) if (c.maxQuantityPerPrescription != null) m.set(c.diagnosisGroup, c.maxQuantityPerPrescription);
      if (page.length < 100) break;
    }
    return m;
  }
  /** The practice's list rows (`/v2/prescriptions?practice=`), optionally the view only. */
  async rows(view = false): Promise<any[]> { return this.get(`/v2/prescriptions?practice=${PRACTICE}&itemsPerPage=500${view ? '&increaseNotImplemented=true' : ''}`); }
  async row(id: number) { return (await this.rows()).find((r) => r.id === id); }
  async viewCount(): Promise<number> { return (await this.get(`/prescriptions?practice=${PRACTICE}&increaseNotImplemented=true&itemsPerPage=1`, 'application/ld+json')).totalItems; }

  /** A throw-away VO at practice 1715. Defaults: GKV physio, LHB marker, KG-H ×6, Haus A. */
  private icds = new Map<string, number>();
  /** The ICD of one of the PM's fixtures — so a "no marker" VO really has none (ICD G60.0 makes the server set LHB itself). */
  async icdOf(prescriptionId: string): Promise<number> {
    if (!this.icds.has(prescriptionId)) { const r = (await this.get(`/prescriptions?prescriptionId[]=${prescriptionId}`))[0]; this.icds.set(prescriptionId, (await this.get(`/prescriptions/${r.id}`)).icdCode.id); }
    return this.icds.get(prescriptionId)!;
  }

  async vo(label: string, o: { lines?: [number, number][]; lhb?: string | null; group?: string | null; ins?: string; therapy?: string; blanko?: boolean; ech?: number; parent?: number; icdLike?: string } = {}) {
    this.seed ??= await this.get('/prescriptions?prescriptionId[]=96530514-1').then((r) => this.get(`/prescriptions/${r[0].id}`));
    const s = this.seed;
    const body: any = {
      date: '2026-10-01T00:00:00+00:00', patient: '/patients/9597', therapist: `/users/${idOf(s.therapist)}`, practice: `/practices/${PRACTICE}`,
      doctor: `/doctors/${idOf(s.doctor)}`, icdCode: `/icd_codes/${o.icdLike ? await this.icdOf(o.icdLike) : s.icdCode.id}`, diagnosisCode: s.diagnosisCode, diagnosisDescription: s.diagnosisDescription,
      diagnosisGroup: o.group === undefined ? 'WS' : o.group, lhbBvbStatus: o.lhb === undefined ? 'LHB' : o.lhb,
      prescribedTreatments: (o.lines ?? [[TR.KGH, 6]]).map(([id, n]) => ({ treatment: `/treatments/${id}`, numberOfTreatments: String(n), frequencyPerWeek: '1-2' })),
      insuranceType: o.ins ?? 'public', versichertenstatus: '1000', therapyType: o.therapy ?? 'physiotherapy', mode: 'individual',
      entity: `/entities/${idOf(s.entity)}`, elderlyCareHome: `/elderly_care_homes/${o.ech ?? HAUS_A}`, treatmentStatus: 'Aktiv', actionRequired: false,
      ...(o.blanko ? { blankoVO: true } : {}), ...(o.parent ? { parentPrescriptionId: o.parent } : {}),
    };
    const r = await this.send('POST', '/prescriptions', body);
    expect(r.status, `${label}: VO created — ${JSON.stringify(r.body).slice(0, 300)}`).toBe(201);
    this.created.push(r.body.id);
    return { ...r.body, label } as { id: number; prescriptionId: string; label: string };
  }

  /** Renders a form exactly as the app's preview does. Nothing is stamped. */
  async preview(template: 'order' | 'follow_up', address: 'ER' | 'Teltow Office', voIds: number[]): Promise<Buffer> {
    await this.bearer();
    const rows = voIds.map((id) => ({ prescriptionId: id, patientName: 'x', birthDate: 'N/A', treatmentText: 'x', ech: null }));
    const r = await this.request.post(`${API}/preview`, { headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, data: { template, data: { date: '22.10.2026', rows, address, erName: null } }, timeout: 180_000 });
    expect(r.status(), `POST /preview ${template}`).toBe(200);
    return Buffer.from(await r.body());
  }

  stamp(ids: number[]) { return this.send('POST', '/prescriptions/increase-status/stamp', { prescriptionIds: ids }); }
  decline(ids: number[], reason: string) { return this.send('POST', '/prescriptions/increase-decline/bulk', { prescriptionIds: ids, reason }); }
  allow(ids: number[]) { return this.send('POST', '/prescriptions/increase-allow/bulk', { prescriptionIds: ids }); }
  async logs(id: number) { return (await this.get(`/prescription_logs?prescription=${id}&itemsPerPage=100`)).filter((l: any) => /increase/.test(l.type)); }

  async cleanup() {
    for (const id of this.created.splice(0)) {
      const r = await this.send('PATCH', `/prescriptions/${id}/delete`, { reason: 'other', note: 'QA #4042 throw-away fixture', parentChoice: 'unchanged' }, 'application/merge-patch+json');
      console.log(`  cleanup: VO ${id} soft-deleted → ${r.status}`);
    }
  }
}
export type { PdfPage };
