import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { DUPLIKAT, FIXTURES } from '../../../Pages/superadmin/sa.duplikat-process.page';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3827 (PR #3890, merged into `release/3.16.0` 2026-09-30) — a tag cleared on one API container
 * must make every container serve fresh data. The fix keeps each container's cache ITEMS local and moves
 * only the tag VERSIONS into a shared DBAL pool (`shared_cache_tags_pool`), and the two listeners now
 * clear their tag once the write COMMITS (`TagInvalidationOnCommit`).
 *
 * AC1 (two containers) cannot be driven here: staging runs one web task and a client cannot choose which
 * task answers. AC2 is checked on that one container as "the FIRST read after the write is fresh" — no
 * polling, because a fresh answer that needs a retry is exactly the stale window the ticket removes —
 * for BOTH caches the ticket names:
 *
 *  - `kpi_data` (300 s): the Duplikat worklist and the Orga risk tile "Duplikat offen". A VO is put into
 *    the process ("Anfordern") and dismissed again ("Original liegt vor", the product's own way out),
 *    on #3503's fixture VO 3114-4, so both lists end as they started.
 *  - `optica_export_problems` (120 s): the Export-Probleme badge. QA patient 9247 ("FT3796 AC4 GKV", VO
 *    99977-1 in billing run P-2026-112-005, problem "Patient insurer IK number missing") gets an insurer
 *    with an IK and then none again — the badge's own fix and its undo. A Patient write clears ONLY this
 *    tag, so this half isolates the second listener.
 *
 * Each cache is warmed first (two reads, the second a cache hit), so the write lands inside its TTL.
 */

const API = 'https://api.staging.therapios.de';
const VO = FIXTURES.OVERDUE; // 3114-4
const PATIENT = { id: 9247, vo: '99977-1' };
const INSURER_WITH_IK = '/insurance_providers/2';

let tok = '';
async function login(request: APIRequestContext) {
  if (tok) return tok;
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) return (tok = (await r.json()).token);
    await new Promise((z) => setTimeout(z, 10_000));
  }
  throw new Error('login failed');
}

/** A timed GET. A 5xx (the risk endpoint can 504 while it recomputes) is retried: it is not stale data. */
async function timed(request: APIRequestContext, path: string): Promise<{ ms: number; body: any; tries: number }> {
  for (let i = 1; i <= 4; i++) {
    const t = Date.now();
    const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 240_000 }).catch(() => null);
    if (r && r.status() < 500) {
      expect(r.status(), path).toBe(200);
      return { ms: Date.now() - t, body: await r.json(), tries: i };
    }
    console.log(`    ${path} → ${r?.status() ?? 'no answer'}, retrying`);
    await new Promise((z) => setTimeout(z, 5_000));
  }
  throw new Error(`${path} kept failing`);
}

const worklist = async (request: APIRequestContext) => {
  const r = await timed(request, '/kpis/duplikat/worklist');
  return { ...r, row: (r.body?.member?.[0]?.rows ?? []).find((x: any) => x.prescriptionId === VO.id) };
};
const risks = async (request: APIRequestContext) => {
  const r = await timed(request, '/kpis/orga/risks');
  const m = r.body?.member?.[0] ?? {};
  return { ...r, tile: m.tiles?.duplikatOffen as number, row: (m.rows ?? []).find((x: any) => x.prescriptionId === VO.id && x.tile === 'duplikatOffen') };
};
const badge = async (request: APIRequestContext) => {
  const r = await timed(request, '/billing_batches/export-problems');
  const vo = ((r.body?.member ?? r.body) as any[]).flatMap((b) => b.prescriptions).find((p: any) => p.vo === PATIENT.vo);
  return { ...r, vo, missingIk: !!vo?.errors?.some((e: any) => e.code === 'MISSING_INSURER_IK') };
};

async function setDuplikat(request: APIRequestContext, status: string) {
  const r = await request.post(`${API}/prescriptions/${VO.id}/duplikat-status`, {
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/ld+json', Accept: 'application/ld+json' }, data: { status }, timeout: 120_000,
  });
  return r.status();
}
async function patchPatient(request: APIRequestContext, insuranceProvider: string | null) {
  const r = await request.patch(`${API}/patients/${PATIENT.id}`, {
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' }, data: { insuranceProvider }, timeout: 120_000,
  });
  return { status: r.status(), body: await r.text() };
}
const patient = async (request: APIRequestContext) =>
  (await request.get(`${API}/patients/${PATIENT.id}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' } })).json();
/** `updatedAt` and the S3 signed URLs (re-signed on every read) are not part of the record. */
const stripVolatile = (p: any) => JSON.parse(JSON.stringify(p, (k, v) => (k === 'updatedAt' || k === 'signedFileUrl' ? undefined : v)));

test.describe('#3827 a cleared tag gives fresh data on the next request', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC2 KPI boards (kpi_data) — Duplikat worklist and the Orga "Duplikat offen" tile are fresh on the first read after a write and after its undo', {
    tag: ['@SuperAdmin', '@SharedCacheTags3827', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    await login(request);
    const before = await (await request.get(`${API}/prescriptions/${VO.id}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' } })).json();
    console.log(`  VO ${VO.vo}: duplikatStatus ${before.duplikatStatus ?? '(none)'}`);
    expect([DUPLIKAT.ORIGINAL_LIEGT_VOR, DUPLIKAT.NICHT_MOEGLICH, undefined], 'the fixture is out of the process').toContain(before.duplikatStatus);
    try {
      // Warm both caches; the second read of each is a cache hit.
      const w0 = await worklist(request); const w1 = await worklist(request);
      const r0 = await risks(request); const r1 = await risks(request);
      console.log(`  warm: worklist ${w0.ms} → ${w1.ms} ms; risks ${r0.ms} → ${r1.ms} ms, tile ${r1.tile}`);
      expect(w1.row, 'not on the worklist before').toBeUndefined();
      expect(r1.row, 'not on the tile before').toBeUndefined();

      expect(await setDuplikat(request, DUPLIKAT.ANFORDERN)).toBe(200);
      const w2 = await worklist(request);
      console.log(`  after Anfordern: worklist ${w2.ms} ms, row ${JSON.stringify(w2.row && { status: w2.row.duplikatStatus })}`);
      expect(w2.row?.duplikatStatus, 'the FIRST worklist read after the write shows it').toBe(DUPLIKAT.ANFORDERN);
      const r2 = await risks(request);
      console.log(`  after Anfordern: risks ${r2.ms} ms (${r2.tries} tries), tile ${r2.tile}, row ${!!r2.row}`);
      expect(r2.row, 'the FIRST risk read after the write lists it under "Duplikat offen"').toBeTruthy();
      expect(r2.tile, 'the tile counts it').toBe(r1.tile + 1);
      const r3 = await risks(request);
      console.log(`  re-read: risks ${r3.ms} ms, tile ${r3.tile} (cached again)`);

      expect(await setDuplikat(request, DUPLIKAT.ORIGINAL_LIEGT_VOR)).toBe(200);
      const w4 = await worklist(request);
      const r4 = await risks(request);
      console.log(`  after "Original liegt vor": worklist ${w4.ms} ms row ${!!w4.row}; risks ${r4.ms} ms (${r4.tries} tries), tile ${r4.tile}`);
      expect(w4.row, 'the FIRST worklist read after the undo drops it').toBeUndefined();
      expect(r4.row, 'the FIRST risk read after the undo drops it').toBeUndefined();
      expect(r4.tile).toBe(r1.tile);
    } finally {
      const s = await setDuplikat(request, DUPLIKAT.ORIGINAL_LIEGT_VOR);
      console.log(`  cleanup: VO ${VO.vo} → Original liegt vor (${s})`);
    }
  });

  test('AC2 Export-Probleme badge (optica_export_problems) — the patient\'s fix and its undo show on the first read', {
    tag: ['@SuperAdmin', '@SharedCacheTags3827', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    await login(request);
    const original = await patient(request);
    console.log(`  patient ${PATIENT.id} (${original.lastName}): insuranceProvider ${JSON.stringify(original.insuranceProvider ?? null)}`);
    expect(original.insuranceProvider, 'the QA patient has no insurer').toBeUndefined();
    try {
      const b0 = await badge(request); const b1 = await badge(request);
      console.log(`  warm: ${b0.ms} → ${b1.ms} ms; ${PATIENT.vo} errors ${b1.vo?.errors.map((e: any) => e.code)}`);
      expect(b1.missingIk, `${PATIENT.vo} carries "Patient insurer IK number missing"`).toBe(true);

      const fix = await patchPatient(request, INSURER_WITH_IK);
      expect(fix.status, fix.body).toBe(200);
      const b2 = await badge(request);
      console.log(`  after the fix: ${b2.ms} ms; ${PATIENT.vo} ${b2.vo ? `errors ${b2.vo.errors.map((e: any) => e.code)}` : 'no longer listed'}`);
      expect(b2.missingIk, 'the FIRST badge read after the fix no longer has the problem').toBe(false);

      const undo = await patchPatient(request, null);
      expect(undo.status, undo.body).toBe(200);
      const b3 = await badge(request);
      console.log(`  after the undo: ${b3.ms} ms; ${PATIENT.vo} errors ${b3.vo?.errors.map((e: any) => e.code)}`);
      expect(b3.missingIk, 'the FIRST badge read after the undo has it again').toBe(true);
    } finally {
      const now = await patient(request);
      if (now.insuranceProvider !== undefined) console.log(`  cleanup: insurer back to none → ${(await patchPatient(request, null)).status}`);
      expect(stripVolatile(await patient(request)), 'the patient is as the run found it').toEqual(stripVolatile(original));
    }
  });
});
