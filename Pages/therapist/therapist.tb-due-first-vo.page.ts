import { expect, type APIRequestContext, type Page, type Response } from '@playwright/test';
import { STAGING_CREDENTIALS } from '../util/api-token';

/**
 * RC 3.16 #3982 — no "TB fällig" prompt on a new patient's first VO that was never treated.
 *
 * Shipped in PR #4021 (`77c921bf2` + `6fdcb0363`, merged into `release/3.16.0` 2026-10-10).
 *
 *  - **API.** `Prescription::getIsFirstVoNeverTreated()` is a NEW transient boolean in the
 *    `therapist-board:read` group, stamped by `PrescriptionGroupingService` from
 *    `OrderWaitsForTb::firstVoNeverTreatedDql()` — #3961's definition, read rather than rebuilt, so
 *    the T Board and the CRM order cards cannot disagree. It could not exist before the fix, so its
 *    presence on every board row IS the API half's deployment probe.
 *  - **App.** Three readers, all porting the same exclusion: `isReportDue` (`rowFlags.ts` — the T
 *    Board badge, the 3px rail and, through `rowFlag`, the Hinweise "Therapieberichte fällig" entry
 *    and its filter), and the old board's `isTBDue` / `isTbDueRow` (`tbDue.ts` — the banner and the
 *    yellow row highlight at `/v1/therapist`).
 *
 * Every predicate below is ported verbatim from `release/3.16.0`, and the definition itself is
 * ported from the DQL so the served flag can be checked independently of the server.
 */

export const API_BASE = 'https://api.staging.therapios.de';

/** `SETTLED_FOLLOWUP` in `rowFlags.ts` — NOTE it includes `undefined` (no status at all). */
const SETTLED_FOLLOWUP: (string | undefined)[] = [undefined, 'no_follow_up', 'deceased', 'received', 'paused_by_doctor'];

/** The five statuses AC2 names, in which the prompt shows today. */
export const MOVING_FOLLOWUP = ['order', 'ordered', 'in_transit', 'tracking', 'praxis_vo'] as const;

/** Statuses the T Board never lists (#3849), so they are never in any hint pool. */
export const NOT_SHOWN_STATUSES = ['Bereit', 'For Review', 'Pending', 'Sent Back to Therapist'];

export type Row = {
  id: number;
  number: string;
  patientId: number;
  patientName: string;
  treatmentStatus: string;
  action: string | undefined;
  followupStatus: string | undefined;
  isFirstVoNeverTreated: unknown;
  hasActivityDatedToday: boolean;
  isDeceased: boolean;
  activityCount: number;
  section: 'active' | 'others';
  kind: 'prescriptions' | 'completed';
};

// ─────────────────────────── the shipped predicates, ported ───────────────────────────

/** `isReportDue` (`rowFlags.ts`, #3982) — the T Board badge reads this directly. */
export function isReportDue(r: Pick<Row, 'action' | 'followupStatus' | 'isFirstVoNeverTreated'>): boolean {
  return r.action === 'Yes' && !SETTLED_FOLLOWUP.includes(r.followupStatus) && !r.isFirstVoNeverTreated;
}

/** The same rule with the #3982 clause removed — what the board did before the fix. */
export function isReportDuePreFix(r: Pick<Row, 'action' | 'followupStatus'>): boolean {
  return r.action === 'Yes' && !SETTLED_FOLLOWUP.includes(r.followupStatus);
}

/** `rowFlag(row) === 'reportDue'` — the Hinweise entry and its filter (treated-today wins). */
export function countsAsReportsDueHint(r: Row): boolean {
  return !r.hasActivityDatedToday && isReportDue(r);
}

/** The badge: `isReportDue(row) && !row.patient?.isDeceased` (`railColumns.tsx`). */
export function showsBadge(r: Row): boolean {
  return isReportDue(r) && !r.isDeceased;
}

/** Old board banner rule, `isTBDue` in `tbDue.ts` — note `!= null`, so `undefined` is excluded too. */
export function isTBDue(r: Pick<Row, 'action' | 'followupStatus' | 'isFirstVoNeverTreated'>): boolean {
  return (
    r.action === 'Yes' &&
    r.followupStatus != null &&
    !['no_follow_up', 'deceased', 'received', 'paused_by_doctor'].includes(r.followupStatus) &&
    !r.isFirstVoNeverTreated
  );
}

export function isTBDuePreFix(r: Pick<Row, 'action' | 'followupStatus'>): boolean {
  return isTBDue({ ...r, isFirstVoNeverTreated: false });
}

/** Old board yellow highlight, `isTbDueRow` — the banner's rule minus an empty status. */
export function isTbDueRow(r: Row): boolean {
  return Boolean(r.followupStatus) && isTBDue(r);
}

/** `Activity::getActivityCountContribution()`'s notion of a documented treatment, as the DQL reads it. */
export function isDocumentedTreatment(a: any): boolean {
  return (
    a.type === 'notes' &&
    a.treatmentType !== 'planned' &&
    !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true)
  );
}

/** A board payload (`GET /therapist-prescription-groups`), flattened. Single Hydra member, two arrays per group. */
export function flatten(body: any): Row[] {
  const root = (body?.member ?? [])[0] ?? {};
  const out: Row[] = [];
  const seen = new Set<number>();
  for (const section of ['active', 'others'] as const) {
    for (const group of root[section] ?? []) {
      for (const kind of ['prescriptions', 'completed'] as const) {
        for (const v of group[kind] ?? []) {
          if (seen.has(v.id)) continue;
          seen.add(v.id);
          out.push({
            id: Number(v.id),
            number: String(v.prescriptionId ?? ''),
            patientId: Number(group.patientId ?? v.patient?.id),
            patientName: String(group.patientName ?? ''),
            treatmentStatus: String(v.treatmentStatus ?? v.status ?? ''),
            action: v.action ?? undefined,
            followupStatus: v.followupStatus ?? undefined,
            isFirstVoNeverTreated: v.isFirstVoNeverTreated,
            hasActivityDatedToday: Boolean(v.hasActivityDatedToday),
            isDeceased: Boolean(v.patient?.isDeceased),
            activityCount: Number(v.activityCount ?? 0),
            section,
            kind,
          });
        }
      }
    }
  }
  return out;
}

export class TbDueFirstVoApi {
  private token: string | null = null;

  /** `base` defaults to staging; the production spec passes `https://api.app.therapios.de` (GETs only there). */
  constructor(private request: APIRequestContext, private base: string = API_BASE) {}

  private async bearer(): Promise<string> {
    if (this.token) return this.token;
    for (let i = 0; i < 6; i++) {
      const res = await this.request
        .post(`${this.base}/auth`, {
          data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password },
          timeout: 60_000,
        })
        .catch(() => null);
      if (res?.ok()) return (this.token = (await res.json()).token as string);
      await new Promise((r) => setTimeout(r, 10_000));
    }
    throw new Error('POST /auth failed');
  }

  /** Retries a 5xx AND a thrown transport error (a `socket hang up` throws before any status exists). */
  async get<T = any>(path: string): Promise<T> {
    let last = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await this.request.get(`${this.base}${path}`, {
          headers: { Authorization: `Bearer ${await this.bearer()}`, Accept: 'application/ld+json' },
          timeout: 180_000,
        });
        if (res.ok()) return (await res.json()) as T;
        last = `status ${res.status()}`;
        if (res.status() < 500) break;
      } catch (e) {
        last = String(e).slice(0, 120);
      }
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
    }
    throw new Error(`GET ${path} failed: ${last}`);
  }

  async post(path: string, data: unknown) {
    return this.request.post(`${this.base}${path}`, {
      headers: { Authorization: `Bearer ${await this.bearer()}`, 'Content-Type': 'application/json' },
      data,
      timeout: 120_000,
    });
  }

  async delete(path: string) {
    return this.request.delete(`${this.base}${path}`, {
      headers: { Authorization: `Bearer ${await this.bearer()}` },
      timeout: 120_000,
    });
  }

  async userId(fullName: string): Promise<number> {
    const b = await this.get(`/users?itemsPerPage=50&fullName=${encodeURIComponent(fullName.split(' ')[0])}`);
    const u = (b.member ?? []).find((x: any) => x.fullName === fullName);
    if (!u) throw new Error(`no user ${fullName}`);
    return Number(u.id);
  }

  /** The T Board v2's own read ("Meine VOs"). */
  async board(therapistId: number): Promise<Row[]> {
    return flatten(await this.get(`/therapist-prescription-groups?therapist=${therapistId}`));
  }

  async voByNumber(number: string): Promise<any | null> {
    const b = await this.get(`/prescriptions?exact[prescriptionId]=${encodeURIComponent(number)}&itemsPerPage=1`);
    return (b.member ?? [])[0] ?? null;
  }

  /**
   * #3961's definition, ported from `OrderWaitsForTb::firstVoNeverTreatedDql()` and computed
   * independently of the flag:
   *   - no VO points at it as its follow-up (`?followupPrescription.id=` — the bare
   *     `followupPrescription=` is silently ignored);
   *   - the patient has no earlier non-deleted VO (an imported VO, createdAt NULL, is earlier than
   *     any VO created in Flow; otherwise creation order). The collection does not serve
   *     `createdAt`, so `imported` + id stands in for it, as in the #3961 spec;
   *   - no documented treatment (`type: notes`, not planned, not rejected-without-signature).
   */
  async oracle(rows: Row[], concurrency = 6): Promise<Map<number, boolean>> {
    const out = new Map<number, boolean>();
    const byPatient = new Map<number, any[]>();
    const siblingsOf = async (patientId: number) => {
      if (!byPatient.has(patientId)) {
        const b = await this.get(`/prescriptions?itemsPerPage=300&patient.id=${patientId}`);
        byPatient.set(patientId, b.member ?? []);
      }
      return byPatient.get(patientId)!;
    };
    // Documented treatments, batched (`prescription[]=` is a registered multi-value filter).
    const treated = new Set<number>();
    for (let i = 0; i < rows.length; i += 25) {
      const chunk = rows.slice(i, i + 25);
      const q = chunk.map((r) => `prescription[]=${r.id}`).join('&');
      for (let page = 1; ; page++) {
        const b = await this.get(`/activities?itemsPerPage=500&page=${page}&${q}`);
        for (const a of b.member ?? []) {
          if (isDocumentedTreatment(a)) treated.add(Number(String(a.prescription?.['@id'] ?? a.prescription).match(/(\d+)$/)?.[1]));
        }
        if ((b.member ?? []).length < 500) break;
      }
    }
    const queue = [...rows];
    const worker = async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        const parent = (await this.get(`/prescriptions?itemsPerPage=1&followupPrescription.id=${r.id}`)).totalItems > 0;
        let first = !parent;
        if (first) {
          const sib = await siblingsOf(r.patientId);
          const me = sib.find((o) => o.id === r.id) ?? { imported: false };
          first = !sib.some(
            (o) => o.id !== r.id && ((o.imported && !me.imported) || (Boolean(o.imported) === Boolean(me.imported) && o.id < r.id)),
          );
        }
        out.set(r.id, first && !treated.has(r.id));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return out;
  }
}

// ─────────────────────────────── the screens ───────────────────────────────

/** Captures every `therapist-prescription-groups` response the page receives, by URL. */
export function captureBoardResponses(page: Page): Map<string, any> {
  const seen = new Map<string, any>();
  page.on('response', async (res: Response) => {
    if (!res.url().includes('therapist-prescription-groups')) return;
    try {
      seen.set(res.url(), await res.json());
    } catch {
      /* non-JSON = failed request */
    }
  });
  return seen;
}

/**
 * What the painted T Board v2 shows: per VO number in the frozen rail, whether its row carries the
 * "TB fällig" badge (no testid — a leaf whose textContent is "TB fällig"; CSS-uppercased on screen)
 * and the 3px yellow report-due rail.
 *
 * Rows are matched to the VO-number rail cell by VERTICAL OVERLAP, never a rounded y band (#3711).
 */
export async function paintedV2Rows(page: Page): Promise<{ vo: string; badge: boolean; edge: boolean }[]> {
  return page.evaluate(() => {
    const vos = [...document.querySelectorAll('[data-testid="v2-rail-cell-prescriptionId"]')] as HTMLElement[];
    const visible = (e: Element) => (e as HTMLElement).getBoundingClientRect().height > 0;
    const badges = [...document.querySelectorAll('#root *')].filter(
      (e) => e.childElementCount === 0 && /^TB fällig$/i.test((e.textContent || '').trim()) && visible(e),
    );
    const edges = [...document.querySelectorAll('#root div')].filter((e) => {
      const s = getComputedStyle(e);
      return s.borderLeftWidth === '3px' && s.borderLeftColor === 'rgb(255, 194, 31)' && visible(e);
    });
    const overlaps = (a: DOMRect, b: DOMRect) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
    return vos.filter(visible).map((v) => {
      const box = v.getBoundingClientRect();
      // The VO cell is a single band; take the row's full height from the tallest rail cell at that y.
      const row = new DOMRect(0, box.top, 1, Math.max(box.height, 30));
      return {
        vo: (v.innerText || '').trim().split('\n')[0].trim(),
        badge: badges.some((b) => overlaps(b.getBoundingClientRect(), row)),
        edge: edges.some((e) => overlaps(e.getBoundingClientRect(), row)),
      };
    });
  });
}

/** Opens the old board at `/v1/therapist` and picks a therapist from its "Therapist: (Select)" control. */
export async function openOldBoard(page: Page, therapist: string) {
  await page.goto('/v1/therapist', { waitUntil: 'domcontentloaded' });
  await page.getByText('Therapist: (Select)').click({ timeout: 90_000 });
  const box = page.locator('input[placeholder="Suchen"], input[placeholder="Search"]').last();
  await box.fill(therapist.split(' ')[0], { timeout: 15_000 }).catch(() => undefined);
  await page.getByText(new RegExp(therapist)).last().click({ timeout: 30_000 });
  await expect(page.getByText('Aktive Patienten').first(), 'the old board must paint its rows').toBeVisible({ timeout: 120_000 });
}

/**
 * Patient names of the old board's rows painted with the yellow report-due highlight (4px
 * rgb(255,194,31)). The old board has no VO number column, so a row is identified by its patient
 * name — matched against the names the board's own payload carries (a free-text guess at "the
 * name line" picks up Heilmittel codes like "KG" and drops names that contain digits).
 */
export async function oldBoardHighlightedNames(page: Page, knownNames: string[]): Promise<string[]> {
  return page.evaluate((names) => {
    const rows = [...document.querySelectorAll('#root div')].filter((e) => {
      const s = getComputedStyle(e);
      return s.borderLeftWidth === '4px' && s.borderLeftColor === 'rgb(255, 194, 31)' && (e as HTMLElement).offsetParent;
    });
    const out = new Set<string>();
    for (const r of rows) {
      const text = (r as HTMLElement).innerText || '';
      if (/Überprüfen/.test(text)) continue; // the banners carry the same border
      const lines = text.split('\n').map((l) => l.trim());
      const hit = names.find((n) => lines.includes(n));
      if (hit) out.add(hit);
    }
    return [...out];
  }, knownNames);
}
