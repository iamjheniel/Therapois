import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4031 (PR #4054) — the nightly six-week Duplikat check (`app:duplikat:flag-overdue`, 23:15 UTC)
 * no longer moves a VO to "Anfordern" when (a) it has no counted session, (b) it is not in an ended status,
 * or (c) its ending date came from the #3731 correction run (built as the one-time clean-up
 * `app:duplikat:correct-flags`, which CLEARED those ending dates on staging on 17 Oct 2026).
 *
 * READ-ONLY. The command is console-only, so its effect is read from the record:
 *  - the PM's six test VOs 119900-1 … 119905-1 (ending date set back to 27 Aug 2026),
 *  - every SYSTEM `duplikat_status_change` entry since the rules went live (16 Oct 2026): each must be on a
 *    VO that passes all three rules — this is the assertion that bites once staging's first organic nights
 *    arrive (21 Oct 2026 onward: VOs that ended on 9 Sep fall due).
 *
 * Counted session = `Activity::getActivityCountContribution() > 0`: not planned, and not a refusal unless
 * signed (#3649 field names `rejectedTreatment` / `rejectedTreatmentWithSignature`).
 */

const API = 'https://api.staging.therapios.de';
const RULES_LIVE = '2026-10-16T12:00:00Z';
const ENDED = ['Fertig Behandelt', 'Abgebrochen', 'Abgelaufen', 'Archiviert'];
const CORRECTION_STAMP = '2026-09-18T08:13'; // the staging run of the #3731 correction

const FIXTURES: Record<string, { case: string; moved: boolean }> = {
  '119900-1': { case: 'rule a — Abgelaufen, no session (2428-7 shape)', moved: false },
  '119901-1': { case: 'rule b — set back to Aktiv, treated (6056-5 shape)', moved: false },
  '119902-1': { case: 'control — Fertig Behandelt, 3 treatments (3117-13 shape)', moved: true },
  '119903-1': { case: 'AC2 — one refusal WITH signature (counts)', moved: true },
  '119904-1': { case: 'AC2 — one planned session (does not count)', moved: false },
  '119905-1': { case: 'AC2 — one refusal WITHOUT signature (does not count)', moved: false },
};

let tok = '';
async function get(request: APIRequestContext, path: string) {
  for (let i = 0; ; i++) {
    const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' }, timeout: 90_000 }).catch(() => null);
    if (r && r.status() < 500) return r.json();
    if (i >= 4) throw new Error(`GET ${path} → ${r?.status() ?? 'network error'}`);
    await new Promise((z) => setTimeout(z, 5_000 * (i + 1)));
  }
}
const counted = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment === true && a.rejectedTreatmentWithSignature !== true);

async function countedSessions(request: APIRequestContext, ids: number[]) {
  const out = new Map<number, number>(ids.map((id) => [id, 0]));
  for (let i = 0; i < ids.length; i += 30) {
    const chunk = ids.slice(i, i + 30);
    const a = await get(request, `/activities?itemsPerPage=1000&${chunk.map((id) => `prescription[]=${id}`).join('&')}`);
    for (const x of a.member) {
      const id = Number(String(x.prescription?.['@id'] ?? x.prescription).split('/').pop());
      if (counted(x)) out.set(id, (out.get(id) ?? 0) + 1);
    }
  }
  return out;
}

test.describe('#4031 the six-week Duplikat request leaves out untreated, reopened and pre-release VOs', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ request }) => {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } });
    tok = (await r.json()).token;
  });

  test('AC1 + AC2 + AC3 — of the six test VOs only the control and the signed refusal were moved, by the system, and the skipped four carry no Duplikat status after every later night', {
    tag: ['@SuperAdmin', '@DuplikatAutoRequest4031', '@ReadOnly'],
  }, async ({ request }) => {
    const vos = (await get(request, `/prescriptions?itemsPerPage=10&${Object.keys(FIXTURES).map((n) => `prescriptionId[]=${n}`).join('&')}`)).member;
    expect(vos.map((v: any) => v.prescriptionId).sort()).toEqual(Object.keys(FIXTURES).sort());
    const sessions = await countedSessions(request, vos.map((v: any) => v.id));
    for (const v of vos) {
      const f = FIXTURES[v.prescriptionId];
      const logs = (await get(request, `/prescription_logs?prescription=${v.id}&type=duplikat_status_change&itemsPerPage=50`)).member;
      console.log(`  ${v.prescriptionId} ${v.treatmentStatus}, counted ${sessions.get(v.id)}, ended ${v.treatmentEndedAt} → Duplikat ${v.duplikatStatus ?? '—'} (${logs.map((e: any) => `${e.createdAt} ${e.newValue} by ${e.createdBy ? 'person' : 'system'}`).join('; ') || 'no entry'}) — ${f.case}`);
      expect(v.treatmentEndedAt <= '2026-09-06', 'ended more than six weeks before the nightly runs').toBe(true);
      if (f.moved) {
        expect(v.duplikatStatus).toBe('Anfordern');
        expect(logs.some((e: any) => !e.createdBy && e.newValue === '- -> Anfordern'), 'moved by the system').toBe(true);
      } else {
        expect(v.duplikatStatus ?? null, 'skipped').toBeNull();
        expect(logs, 'and never touched').toEqual([]);
      }
    }
    // The shapes are what the cases claim.
    const by = Object.fromEntries(vos.map((v: any) => [v.prescriptionId, v]));
    expect(by['119901-1'].treatmentStatus).toBe('Aktiv');
    for (const n of ['119900-1', '119904-1', '119905-1']) expect(sessions.get(by[n].id), `${n} has no counted session`).toBe(0);
    for (const n of ['119902-1', '119903-1']) expect(sessions.get(by[n].id)).toBeGreaterThan(0);
  });

  test('AC1 over the whole book — every system "- -> Anfordern" written since the rules went live is on a VO that passes rules a, b and c', {
    tag: ['@SuperAdmin', '@DuplikatAutoRequest4031', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const entries: any[] = [];
    for (let p = 1; ; p++) {
      const r = await get(request, `/prescription_logs?type=duplikat_status_change&order[createdAt]=desc&itemsPerPage=100&page=${p}`);
      entries.push(...r.member);
      if (r.member.length < 100 || r.member.at(-1).createdAt < RULES_LIVE) break;
    }
    const auto = entries.filter((e) => !e.createdBy && e.newValue === '- -> Anfordern' && e.createdAt >= RULES_LIVE);
    const ids = [...new Set(auto.map((e) => Number(String(e.prescription).split('/').pop())))];
    console.log(`  ${entries.length} Duplikat entries read; ${auto.length} system requests since ${RULES_LIVE} on ${ids.length} VOs`);
    expect(ids.length, 'the nightly check has moved at least the two controls').toBeGreaterThanOrEqual(2);
    const sessions = await countedSessions(request, ids);
    for (let i = 0; i < ids.length; i += 30) {
      const vos = (await get(request, `/prescriptions?itemsPerPage=50&${ids.slice(i, i + 30).map((id) => `id[]=${id}`).join('&')}`)).member;
      for (const v of vos) {
        const moved = auto.find((e) => String(e.prescription).endsWith(`/${v.id}`))!.createdAt;
        const problems = [
          sessions.get(v.id)! > 0 ? '' : 'rule a: no counted session',
          ENDED.includes(v.treatmentStatus) || v.treatmentStatus === 'Abgerechnet' ? '' : `rule b: ${v.treatmentStatus}`,
          String(v.treatmentEndedAt ?? '').startsWith(CORRECTION_STAMP) ? 'rule c: #3731 stamp' : '',
          v.treatmentEndedAt && Date.parse(v.treatmentEndedAt) <= Date.parse(moved) - 42 * 864e5 ? '' : 'not six weeks ended',
        ].filter(Boolean);
        console.log(`    ${v.prescriptionId} ${v.treatmentStatus}, counted ${sessions.get(v.id)}, ended ${v.treatmentEndedAt}, moved ${moved}${problems.length ? ' — ' + problems.join(', ') : ''}`);
        expect(problems, `${v.prescriptionId} should not have been moved`).toEqual([]);
      }
    }
  });
});
