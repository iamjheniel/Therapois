import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4113 (PR #4154) — `app:copayment:activate-exemptions`, every night at 01:30 UTC: an ARCHIVED
 * copayment exemption whose window includes today (Berlin) switches to ACTIVE when it was never Active and
 * no NEWER exemption of the patient (by creation time, id as tie-break) overlaps it; the patient's VOs are
 * recomputed. The run cannot be started from a client, so this file reads what the scheduled runs did.
 * READ-ONLY.
 *
 * The rule is ported from the command's outcome order (developer note on the ticket, code at 27e8ca809):
 *   kept_replaced          a newer exemption of the patient overlaps it
 *   kept_was_active        an `exemption_removed` patient log with meta.action "archived" names its window
 *   kept_saved_after_start "From" lies before the Berlin day of its last save
 *   kept_needs_review      edited after its creation day AND the patient carries an "archived" log
 *   activated              otherwise
 * and checked over the WHOLE book: every row today's run touched, and every Archived row still covering today.
 */
const RUN_FROM = '01:25:00Z', RUN_TO = '03:00:00Z'; // the 01:30 UTC run and its batches

type Ex = { id: number; patient: string; validFrom: string; validTo: string; status: 'active' | 'archived'; createdAt: string; updatedAt: string };
type Log = { patient: string; createdAt: string; meta: any };
const day = (iso: string) => iso.slice(0, 10);
const berlinDay = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const overlaps = (a: Ex, b: Ex) => day(a.validFrom) <= day(b.validTo) && day(b.validFrom) <= day(a.validTo);
const newer = (a: Ex, b: Ex) => b.createdAt > a.createdAt || (b.createdAt === a.createdAt && b.id > a.id);
const deDate = (iso: string) => { const [y, m, d] = day(iso).split('-'); return `${d}.${m}.${y}`; };

test.describe('#4113 a never-Active Archived exemption switches on when its window starts', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let token = '';
  let all: Ex[] = []; let logs: Log[] = [];
  const today = berlinDay(new Date().toISOString());
  const get = async (path: string) => {
    for (let i = 0; i < 4; i++) {
      const r = await api.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if (r && r.status() < 500) return { status: r.status(), body: await r.json().catch(() => null) as any };
      await new Promise((z) => setTimeout(z, 4000));
    }
    throw new Error(`GET ${path} kept failing`);
  };
  const byPatient = (p: string) => all.filter((e) => e.patient === p);
  const archivedLog = (e: Ex) => logs.some((l) => l.patient === e.patient && l.meta?.action === 'archived' && l.meta?.validFrom === deDate(e.validFrom) && l.meta?.validTo === deDate(e.validTo));
  /** The command's outcome for an Archived row covering `today`. */
  const outcome = (e: Ex) => {
    if (byPatient(e.patient).some((o) => o.id !== e.id && newer(e, o) && overlaps(e, o))) return 'kept_replaced';
    if (archivedLog(e)) return 'kept_was_active';
    if (day(e.validFrom) < berlinDay(e.updatedAt)) return 'kept_saved_after_start';
    if (berlinDay(e.updatedAt) > berlinDay(e.createdAt) && logs.some((l) => l.patient === e.patient && l.meta?.action === 'archived')) return 'kept_needs_review';
    return 'activated';
  };

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(600_000);
    api = await playwright.request.newContext();
    token = (await (await api.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 })).json()).token;
    for (let page = 1; ; page++) {
      const r = await get(`/co_payment_exemptions?itemsPerPage=500&page=${page}`);
      all.push(...(r.body.member as any[]).map((x) => ({ id: x.id, patient: x.patient, validFrom: x.validFrom, validTo: x.validTo, status: x.status, createdAt: x.createdAt, updatedAt: x.updatedAt })));
      if (all.length >= r.body.totalItems || !r.body.member.length) { expect(all.length, 'the walk read the whole book').toBe(r.body.totalItems); break; }
    }
    const bogus = await get('/patient_logs?itemsPerPage=1&type=zzzNotAType');
    expect(bogus.body.totalItems, 'the patient-log type filter is real (a bogus type answers 0)').toBe(0);
    for (let page = 1; ; page++) {
      const r = await get(`/patient_logs?itemsPerPage=500&page=${page}&type=exemption_removed`);
      logs.push(...(r.body.member as any[]).map((l) => ({ patient: l.patient, createdAt: l.createdAt, meta: (() => { try { return JSON.parse(l.value).meta; } catch { return null; } })() })));
      if (logs.length >= r.body.totalItems || !r.body.member.length) break;
    }
    console.log(`  Berlin today ${today}; exemptions ${all.length} (active ${all.filter((e) => e.status === 'active').length}); exemption_removed logs ${logs.length} (archived ${logs.filter((l) => l.meta?.action === 'archived').length})`);
  });
  test.afterAll(async () => { await api?.dispose(); });

  test('AC1/AC2 — every exemption today\'s 01:30 UTC run switched on satisfies the rule, and no Archived row the rule would switch on is left', {
    tag: ['@SuperAdmin', '@ExemptionSwitchOn4113', '@ReadOnly'],
  }, async () => {
    const utcToday = new Date().toISOString().slice(0, 10);
    const run = all.filter((e) => e.updatedAt >= `${utcToday}T${RUN_FROM}` && e.updatedAt <= `${utcToday}T${RUN_TO}`);
    console.log(`  rows last changed in today's run window (${utcToday} ${RUN_FROM}–${RUN_TO}): ${run.length}`);
    for (const e of run) {
      const sibs = byPatient(e.patient).filter((o) => o.id !== e.id);
      console.log(`    ${e.id} ${e.patient} ${day(e.validFrom)}–${day(e.validTo)} ${e.status} created ${e.createdAt} · others: ${sibs.map((o) => `${o.id} ${o.status} ${day(o.validFrom)}–${day(o.validTo)}`).join('; ') || 'none'}`);
      expect(e.status, `${e.id}: what the run touched is Active`).toBe('active');
      expect(day(e.validFrom) <= today && today <= day(e.validTo), `${e.id}: its window includes today`).toBe(true);
      expect(sibs.some((o) => newer(e, o) && overlaps(e, o)), `${e.id}: no newer overlapping exemption`).toBe(false);
      expect(archivedLog(e), `${e.id}: never archived from Active`).toBe(false);
      expect(e.createdAt < `${utcToday}T${RUN_FROM}`, `${e.id}: saved before the run`).toBe(true);
    }

    // Every Archived row covering today, by the ported outcome. Those created before today's run must not be
    // "activated" — the run would have switched them on.
    const cand = all.filter((e) => e.status === 'archived' && day(e.validFrom) <= today && today <= day(e.validTo));
    const tally: Record<string, number> = {};
    const missed: Ex[] = [];
    for (const e of cand) {
      const o = outcome(e);
      tally[o] = (tally[o] ?? 0) + 1;
      if (o === 'activated' && e.createdAt < `${utcToday}T${RUN_FROM}`) missed.push(e);
    }
    console.log(`  Archived rows covering today: ${cand.length} → ${JSON.stringify(tally)}`);
    for (const e of missed) console.log(`    MISSED ${e.id} ${e.patient} ${day(e.validFrom)}–${day(e.validTo)} created ${e.createdAt} updated ${e.updatedAt}`);
    expect(missed, 'no Archived row the rule switches on was left by today\'s run').toEqual([]);
    // AC1 row 8 / Out of Scope: an Active exemption past its "Until" is never touched by the run.
    expect(run.filter((e) => day(e.validTo) < today)).toEqual([]);
  });

  test('AC1 table — the PM\'s fixture patients read as the rule says, today', {
    tag: ['@SuperAdmin', '@ExemptionSwitchOn4113', '@ReadOnly'],
  }, async () => {
    const fixtures: { name: string; db: number; want: (rows: Ex[]) => void }[] = [
      { name: 'row 2 starts tomorrow (96531000)', db: 10561, want: (r) => expect(r.map((x) => x.status)).toEqual(['active']) },
      { name: 'row 7 older Active stays Active (96531001)', db: 10562, want: (r) => expect(r.map((x) => x.status)).toEqual(['active', 'active']) },
      { name: 'row 8 Active once, never revived (96531002)', db: 10563, want: (r) => expect(r.every((x) => x.status === 'archived')).toBe(true) },
      { name: 'row 3 ended (96531003)', db: 10564, want: (r) => expect(r.map((x) => x.status)).toEqual(['archived']) },
      { name: 'row 5 newer, no overlap (96531004)', db: 10565, want: (r) => { expect(r[0].status).toBe('active'); expect(r[1].status).toBe('archived'); } },
      { name: 'row 4 replaced by a newer Archived (96531005)', db: 10566, want: (r) => expect(r[0].status).toBe('archived') },
      { name: 'row 4 replaced by a newer Active (96531006)', db: 10567, want: (r) => expect(r[0].status).toBe('archived') },
      { name: 'row 6 same window, a minute apart (96531007)', db: 10569, want: (r) => { expect(r[0].status).toBe('archived'); expect(r[1].status).toBe('active'); } },
      { name: 'row 2, scheduled run 28 Oct (96534100)', db: 11258, want: (r) => expect(r.map((x) => x.status)).toEqual(['active']) },
    ];
    const problems: string[] = [];
    for (const f of fixtures) {
      const rows = byPatient(`/patients/${f.db}`).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id));
      const p = await get(`/patients/${f.db}`);
      // The rule's own prediction for each Archived row covering today, so a later scheduled run is accounted for.
      const pred = rows.map((e) => (e.status === 'archived' && day(e.validFrom) <= today && today <= day(e.validTo) ? outcome(e) : '-'));
      console.log(`  ${f.name}: ${rows.map((e, i) => `${e.id} ${day(e.validFrom)}–${day(e.validTo)} ${e.status} (updated ${e.updatedAt.slice(0, 16)})${pred[i] !== '-' ? ` → rule: ${pred[i]}` : ''}`).join(' | ')} · coPaymentExempt ${p.body?.coPaymentExempt}`);
      try { f.want(rows); } catch (e) { problems.push(`${f.name}: ${(e as Error).message.split('\n')[0]}`); }
      if (pred.includes('activated')) problems.push(`${f.name}: an Archived row the rule would switch on`);
      const anyActiveToday = rows.some((e) => e.status === 'active' && day(e.validFrom) <= today && today <= day(e.validTo));
      if (anyActiveToday && p.body?.coPaymentExempt !== true) problems.push(`${f.name}: covered today but the patient is not marked exempt`);
    }
    expect(problems).toEqual([]);
  });

  test('AC3 — the money follows: partly-covered VO 96531008-1 and fully-covered 96534101-1; the existing draft keeps its amount', {
    tag: ['@SuperAdmin', '@ExemptionSwitchOn4113', '@ReadOnly'],
  }, async () => {
    const billing = async (id: number) => (await get(`/prescriptions?copaymentBilling=true&id[]=${id}&groups[]=billing:read`)).body.member as any[];
    const control = await get('/prescriptions?copaymentBilling=true&id[]=99999999');
    expect(control.body.member, 'an id matching nothing answers 0 (the id filter is real)').toEqual([]);

    const part = await billing(37283);
    const v = await get('/prescriptions/37283');
    console.log(`  96531008-1: on Zuzahlungsverwaltung ${part.length} · coverage ${part[0]?.copaymentExemptionCoverage} · copayment ${part[0]?.copaymentAmount} · liable ${part[0]?.copaymentLiable}`);
    expect(part.length, 'still listed: some sessions owe copayment').toBe(1);
    expect(part[0].copaymentExemptionCoverage, '"Teilweise" in ZZ-Befreiung').toBe('partial');
    expect(part[0].copaymentAmount, 'the session inside the window left out (24,80 before the run)').toBeCloseTo(21.84, 2);
    const inv = (await get('/invoices?prescription=37283')).body.member as any[];
    console.log(`  its invoices: ${inv.map((i) => `${i.invoiceNumber} ${i.status} ${i.amount ?? i.invoiceAmount}`).join(', ')}`);
    const draft = inv.find((i) => i.invoiceNumber === 'R1026-79');
    expect(draft?.status, 'the draft is untouched').toBe('not_sent');
    expect(Number(draft?.amount ?? draft?.invoiceAmount), 'an existing invoice keeps its amount').toBeCloseTo(24.8, 2);
    expect(v.status).toBe(200);

    const full = await billing(38415);
    const v2 = (await get('/prescriptions?id[]=38415&groups[]=billing:read')).body.member[0];
    console.log(`  96534101-1: on Zuzahlungsverwaltung ${full.length} · copayment ${v2?.copaymentAmount} · liable ${v2?.copaymentLiable} · coverage ${v2?.copaymentExemptionCoverage}`);
    expect(full, 'every session inside the window: off Zuzahlungsverwaltung').toEqual([]);
    expect(v2.copaymentAmount).toBe(0);
    expect(v2.copaymentLiable).toBe(false);
  });
});
