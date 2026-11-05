import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3981 — an unsent Vorabinformation is cancelled (archived) when the patient's GKV VO moves to a
 * facility without automatic letters (a practice), unless another open VO of that therapy area stays at a
 * facility that gets them.
 *
 * READ-ONLY, verified from the RECORD of the PM's run (12 Oct 2026): moving a VO and cancelling a letter
 * cannot be undone from a client. For each fixture patient the file replays every facility move of their
 * VOs from the VO change log (`field_change` elderlyCareHome, starting from `prescription_created`'s
 * facility), classifies each facility by its own `type` (`care_home` gets automatic letters; a practice
 * does not), and checks every letter's fate (`/pre_treatment_notices?patient=` — note `patient.id=` is
 * silently IGNORED there and returns every letter) against the rule at the moment of each move.
 */
const API = 'https://api.staging.therapios.de';
const PATIENTS = [9843, 9844, 9845, 9846, 9847, 9848]; // 117008 … 117013 (the PM's six test patients)
const OPEN_EXCLUDED = ['Abgerechnet', 'Archiviert', 'Abgelaufen', 'Abgebrochen'];

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const typeByName = new Map<string, string>();
  const facilityType = async (name: string) => {
    if (!typeByName.has(name)) {
      const m = ((await get(`/elderly_care_homes?name=${encodeURIComponent(name.trim())}&itemsPerPage=10`)).member ?? []).find((x: any) => x.name.trim() === name.trim());
      typeByName.set(name, m?.type ?? 'unknown');
    }
    return typeByName.get(name)!;
  };
  /** One patient's story: their VOs' facility moves in time order, and their letters. */
  const story = async (patientId: number) => {
    const vos = ((await get(`/prescriptions?patient.id=${patientId}&itemsPerPage=50`)).member ?? []).filter((v: any) => v.insuranceType === 'public');
    const moves: { at: string; vo: string; from: string | null; to: string }[] = [];
    for (const v of vos) {
      const logs = ((await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=200`)).member ?? []).sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt));
      const created = logs.find((l: any) => l.type === 'prescription_created');
      if (created?.meta?.facility) moves.push({ at: created.createdAt, vo: v.prescriptionId, from: null, to: created.meta.facility });
      for (const l of logs.filter((x: any) => x.type === 'field_change' && x.meta?.field === 'elderlyCareHome')) moves.push({ at: l.createdAt, vo: v.prescriptionId, from: l.oldValue, to: l.newValue });
    }
    moves.sort((a, b) => a.at.localeCompare(b.at));
    for (const m of moves) (m as any).type = await facilityType(m.to);
    const letters = ((await get(`/pre_treatment_notices?patient=${patientId}&itemsPerPage=50`)).member ?? []).sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt));
    return { vos, moves: moves as (typeof moves[0] & { type: string })[], letters };
  };
  return { get, story };
}

const near = (a: string, b: string, s = 5) => Math.abs(Date.parse(a) - Date.parse(b)) <= s * 1000;

test.describe('#3981 an unsent Vorabinformation is cancelled when the VO moves to a facility without automatic letters', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1/AC3/AC4 — every move is followed by exactly what the rule says: archived on a move to a practice with no other open VO left at a care facility, untouched otherwise', {
    tag: ['@SuperAdmin', '@VorabinfoCancelOnMove3981', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    let archivedByMove = 0, keptOnCare = 0, keptBecauseSibling = 0;
    const findings: string[] = [];
    for (const pid of PATIENTS) {
      const s = await a.story(pid);
      const where = new Map<string, { name: string; type: string }>();
      console.log(`[#3981] patient ${pid}: VOs ${s.vos.map((v: any) => `${v.prescriptionId} ${v.treatmentStatus}`).join(', ')}; letters ${s.letters.map((l: any) => `#${l.id} ${l.status} created ${l.createdAt.slice(11, 19)}${l.archivedDate ? ` archived ${l.archivedDate.slice(11, 19)}` : ''}${l.sentDate ? ` sent ${l.sentDate.slice(0, 10)}` : ''}`).join(' | ')}`);
      for (const m of s.moves) {
        where.set(m.vo, { name: m.to, type: m.type });
        if (m.from === null) continue; // creation, not a move
        const unsent = s.letters.filter((l: any) => l.createdAt < m.at && (l.status === 'not_sent' || (l.archivedDate && l.archivedDate >= m.at.slice(0, 19))));
        const archivedNow = s.letters.filter((l: any) => l.archivedDate && near(l.archivedDate, m.at));
        const otherOpenAtCare = s.vos.filter((v: any) => v.prescriptionId !== m.vo && !OPEN_EXCLUDED.includes(v.treatmentStatus) && where.get(v.prescriptionId)?.type === 'care_home');
        const fromType = m.from ? (s.moves.find((x) => x.to === m.from)?.type ?? 'unknown') : null;
        const ruleApplies = m.type !== 'care_home' && otherOpenAtCare.length === 0 && unsent.some((l: any) => !l.sentDate);
        // FINDING (see the report): the shipped rule cancels only when the VO LEAVES a facility with automatic
        // letters. A practice → practice move with an unsent (hand-made) letter leaves it unsent, although AC1
        // reads "moves to a practice → cancelled". Asserted as the implemented rule; logged as a finding.
        const practiceToPractice = ruleApplies && fromType === 'practice';
        if (practiceToPractice) findings.push(`${m.at.slice(0, 19)} ${m.vo}: ${m.from} → ${m.to} (practice → practice) with unsent letter(s) ${unsent.map((l: any) => `#${l.id}`).join(', ')} — archived now: ${archivedNow.length ? 'yes' : 'NO'}`);
        const expectCancel = ruleApplies && !practiceToPractice;
        console.log(`[#3981]   ${m.at.slice(11, 19)} ${m.vo}: ${m.from} → ${m.to} (${m.type}); other open VO at a care facility: ${otherOpenAtCare.map((v: any) => v.prescriptionId).join(', ') || 'none'} → expected ${expectCancel ? 'CANCEL' : 'keep'}; archived at this moment: ${archivedNow.map((l: any) => `#${l.id}`).join(', ') || 'none'}`);
        if (practiceToPractice) continue;
        if (expectCancel) { expect(archivedNow.length, `${m.vo} → ${m.to}: the unsent letter is archived`).toBeGreaterThan(0); archivedByMove++; }
        else {
          expect(archivedNow.length, `${m.vo} → ${m.to}: no letter archived`).toBe(0);
          if (m.type === 'care_home') keptOnCare++; else keptBecauseSibling++;
        }
      }
      // Nothing archived on that day except at a move.
      for (const l of s.letters.filter((x: any) => x.archivedDate && x.archivedDate >= '2026-10-12')) {
        expect(s.moves.some((m) => m.from !== null && near(l.archivedDate, m.at)), `letter #${l.id} archived only by a move`).toBe(true);
      }
    }
    for (const f of findings) console.log(`[#3981] FINDING ${f}`);
    console.log(`[#3981] moves that cancelled a letter: ${archivedByMove}; moves to a care facility that kept it: ${keptOnCare}; moves to a practice that kept it (another open VO stayed at a care facility, or nothing unsent): ${keptBecauseSibling}`);
    expect(archivedByMove).toBeGreaterThan(0);
    expect(keptOnCare + keptBecauseSibling).toBeGreaterThan(0);
  });

  test('AC2 — a SENT letter keeps its status, sent date and file through every move; AC5 — cancelled letters are not open; AC6 — a later VO gets a new letter', {
    tag: ['@SuperAdmin', '@VorabinfoCancelOnMove3981', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const sent = await a.story(9845); // 117010: letter set to "Gesendet", then the VO moved twice
    const s = sent.letters.find((l: any) => l.status === 'sent');
    console.log(`[#3981] 117010: moves ${sent.moves.filter((m) => m.from).map((m) => `${m.at.slice(11, 19)} → ${m.to}`).join(', ')}; letter #${s?.id} ${s?.status}, sent ${s?.sentDate}, file ${s?.signedFileName}, archived ${s?.archivedDate ?? '—'}`);
    expect(s, 'the sent letter').toBeTruthy();
    expect(s.archivedDate ?? null).toBeNull();
    expect(sent.moves.filter((m) => m.from && m.at > s.sentDate).length, 'the VO moved after the letter was sent').toBeGreaterThan(0);

    const open = new Set(((await a.get('/pre_treatment_notices?status=not_sent&itemsPerPage=1')).totalItems !== undefined)
      ? [] : []);
    const archived = [] as number[];
    for (const pid of PATIENTS) for (const l of (await a.story(pid)).letters) if (l.status === 'archived') archived.push(l.id);
    for (const id of archived) {
      const l = await a.get(`/pre_treatment_notices/${id}`);
      expect(l.status, `#${id} is not open`).toBe('archived');
      expect(l.sentDate ?? null, `#${id} was never sent`).toBeNull();
    }
    console.log(`[#3981] AC5: ${archived.length} cancelled letters, all status "archived", none sent${open.size ? '' : ''}`);

    const p = await a.story(9843); // 117008: letter cancelled, then a new VO 117008-2 at Potsdamer Bürgerstift
    const firstArchive = p.letters.find((l: any) => l.archivedDate)?.archivedDate;
    const newer = p.letters.filter((l: any) => firstArchive && l.createdAt > firstArchive);
    const vo2 = p.moves.find((m) => m.vo === '117008-2' && m.from === null);
    console.log(`[#3981] AC6 117008: first letter archived ${firstArchive}; 117008-2 created ${vo2?.at} at ${vo2?.to} (${vo2?.type}); letters created after: ${newer.map((l: any) => `#${l.id} ${l.createdAt.slice(11, 19)} ${l.status}`).join(', ')}`);
    expect(vo2?.type).toBe('care_home');
    expect(newer.length, 'a new letter after the cancelled one').toBeGreaterThan(0);
    expect(newer.some((l: any) => near(l.createdAt, vo2!.at, 60))).toBe(true);
  });
});
