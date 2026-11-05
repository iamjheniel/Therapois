import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3829 — the practice merge report (`app:practice-doctor:merge-duplicates`, preview and
 * apply, plus its CSV) flags a BSNR that a merge group's kept practice shares with a practice OUTSIDE
 * the group.
 *
 * The command is console-only and its CSV lives in S3, so the report itself cannot be read from a
 * client, and the flagged case cannot be built through the app (a BSNR can be listed only once).
 * AC1, AC2 and AC4 rest on the developer's tests (`PracticeMergeServiceTest`,
 * `PracticeDoctorMergeCommandTest`, both on release/3.16.0). What this file checks is AC3's
 * precondition on the LIVE data: staging has no shared-BSNR case, so a correct preview must report
 * only the entries it reported before the ticket.
 *
 * A merge group is practices whose practice ID is the same number. A shared BSNR is the case only
 * when a holder is NOT in that group — i.e. lists the number under a different practice ID, or as
 * an additional number. READ-ONLY.
 */

const API = 'https://api.staging.therapios.de';
/** The seven groups the 15 Oct preview left for a decision (pre-existing, not this ticket). */
const NEEDS_DECISION = ['727504400', '830467900', '724005200', '723238600', '830039500', '273202100', '270706300'];

const norm = (n: string | null | undefined) => String(n ?? '').trim().toUpperCase().replace(/^0+/, '');

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  return async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
}

test('AC3 — no BSNR is listed by a practice outside its merge group, so the report has nothing new to flag', { tag: ['@SuperAdmin', '@MergeSharedBsnr3829', '@ReadOnly'] }, async ({ request }) => {
  test.setTimeout(180_000);
  const get = await api(request);
  const rows: any[] = [];
  for (let page = 1; ; page++) {
    const m = (await get(`/practice_bsnrs?itemsPerPage=500&page=${page}`)).member ?? [];
    rows.push(...m);
    if (m.length < 500) break;
  }
  const byNumber = new Map<string, any[]>();
  for (const r of rows) { const k = norm(r.number); if (!k) continue; (byNumber.get(k) ?? byNumber.set(k, []).get(k)!).push(r); }
  const shared = [...byNumber].filter(([, rs]) => new Set(rs.map((r) => r.practice)).size > 1);
  console.log(`${rows.length} BSNR rows over ${new Set(rows.map((r) => r.practice)).size} practices; ${shared.length} numbers held by more than one practice`);

  // Anti-vacuity: the seven known needs-a-decision numbers are among the shared ones.
  for (const n of NEEDS_DECISION) expect(shared.map(([k]) => k), `known shared BSNR ${n}`).toContain(n);

  const outsiders: string[] = [];
  for (const [n, rs] of shared) {
    const holders = await Promise.all(rs.map(async (r) => ({ r, p: await get(r.practice) })));
    for (const { r, p } of holders) {
      const inGroup = r.isMain && norm(p.practiceId) === n;
      if (!inGroup) outsiders.push(`${r.number} on practice ${p.id} "${p.name}" (practice ID ${p.practiceId}, ${r.isMain ? 'main' : 'additional'})`);
    }
    console.log(`${n}: ${holders.map(({ r, p }) => `${p.id} ${r.isMain ? 'main' : 'add'} ${p.practiceId}`).join(' | ')}`);
  }
  expect(outsiders, 'a practice outside the number\'s merge group lists it').toEqual([]);
});
