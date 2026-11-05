import { test, expect, type Page, type APIRequestContext, type Request } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #4009 (commit `458c2bfd256` on release/3.16.0, "Ref #4009") — a practice appointment booked on a
 * follow-up VO that the Therapist Board hides behind an older running VO is documented on the running VO.
 *
 * WHAT SHIPPED: the board read (`/therapist-prescription-groups`, group `therapist-board:read`) gives each
 * running VO a `waitingFollowUps` list `[{id, prescriptionId, treatmentCodes}]` produced by the board's OWN
 * primary filter (`PrescriptionGroupingService::primaryFilter()`), and `BulkPostActivitiesController::
 * appointmentMismatch()` accepts an appointment whose VO differs from the activity's VO only when
 * `runningPrescriptionIdFor(appointmentVo)` names the activity's VO. So the board's "hidden" and the save's
 * "belongs to the running VO" are the same rule.
 *
 * HOW THIS FILE TESTS IT
 *  - AC1 (read-only): the grouping rule is ported (statutory: ICD code + therapy type + diagnosis group,
 *    null group = ''; private/Privat Basis: normalised Heilmittel set; oldest issue date, then VO number)
 *    and re-derived over all of Karsten Jahns' Aktiv VOs, then compared id for id with `waitingFollowUps`.
 *    TRAP: read the board with the app's own `exclude[treatmentStatus][]` (Pending, Bereit, For Review,
 *    Sent Back) — without it "Bereit" VOs enter the grouping and appear as waiting follow-ups the real
 *    board never has.
 *  - AC2/AC3 and AC4 row 1 (WRITES, cleaned up): two throw-away appointments TODAY on the PM's follow-up VOs
 *    115801-2 (W4a) and 115820-2 (W4c), booked through `POST /appointments` (as the PM booked theirs, as
 *    Super Admin), documented through the real web board as Super Admin on Karsten's board (the
 *    "Therapeut:in wählen" picker), once from the calendar card and once from the running VO's row.
 *    afterAll deletes the sessions (`DELETE /activities/{id}`) and takes the bookings back
 *    (`POST /appointments/{id}/undo_booking`, the booking message's Undo — there is no Delete).
 *  - Save guard (AC1's "the board's own rule decides", AC7's server side): `POST /activities/bulk` with
 *    an appointment that is NOT the running VO's follow-up is refused 422 `ACTIVITY_APPOINTMENT_MISMATCH`.
 *    A refused row is skipped before the flush, so a one-row refused payload writes nothing (re-checked).
 *  - AC4 row 2, AC5, AC7 (read-only): from the record of the PM's 12/13 Oct run — each appointment's
 *    `documented` history entry names its session, and the session's VO is read.
 *  - AC6 is tablet-only (the PM's emulator run); AC8's tablet half likewise.
 */
const KARSTEN = 12;
// Earlier-today slots first: the card paints "noch nicht dokumentiert" only once the appointment's time has passed.
const SHIFT_SLOTS = ['08:20', '08:40', '09:40', '10:00', '10:20', '10:40', '14:00', '14:20', '14:40', '13:00', '13:20'];
const EXCLUDED = ['Pending', 'Bereit', 'For Review', 'Sent Back to Therapist'];
const LINE = (run: string, runHm: string, fu: string, fuHm: string) =>
  `Dokumentiert auf VO ${run} (laufende VO, ${runHm}). Die Folge-VO ${fu} (${fuHm}) beginnt, sobald diese VO abgeschlossen ist.`;

/** The PM's pairs used live: running VO, follow-up VO (numbers and database ids), patient. */
const PAIRS = {
  card: { name: 'W4a FT4009P16', running: '115801-1', runningId: 36547, followUp: '115801-2', followUpId: 36548, patient: 10047 },
  row: { name: 'W4c FT4009P16', running: '115820-1', runningId: 36551, followUp: '115820-2', followUpId: 36552, patient: 10049 },
};

const idOf = (x: any): number | null => (x == null ? null : Number(String(x['@id'] ?? x).split('/').pop()));
function berlinToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
}

class Api {
  private token = '';
  constructor(private req: APIRequestContext) {}
  async login() {
    const r = await this.req.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 });
    expect(r.status(), 'Super Admin login').toBe(200);
    this.token = (await r.json()).token;
  }
  private h(ct = 'application/json') { return { Authorization: `Bearer ${this.token}`, Accept: 'application/ld+json', 'Content-Type': ct }; }
  async get(path: string): Promise<any> {
    for (let i = 0; ; i++) {
      try {
        const r = await this.req.get(`${API_BASE}${path}`, { headers: this.h(), timeout: 180_000 });
        if (r.status() >= 500 && i < 3) { await new Promise((s) => setTimeout(s, 4000)); continue; }
        expect(r.status(), `GET ${path}`).toBe(200);
        return await r.json();
      } catch (e) { if (i >= 3) throw e; await new Promise((s) => setTimeout(s, 4000)); }
    }
  }
  async send(method: 'POST' | 'DELETE' | 'PATCH', path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const r = await this.req.fetch(`${API_BASE}${path}`, { method, headers: this.h(method === 'PATCH' ? 'application/merge-patch+json' : 'application/json'), data: body === undefined ? undefined : JSON.stringify(body), timeout: 120_000 });
    const t = await r.text();
    let j: any = t; try { j = JSON.parse(t); } catch { /* text */ }
    return { status: r.status(), body: j };
  }
  async activitiesOf(voIds: number[]): Promise<any[]> {
    const j = await this.get(`/activities?itemsPerPage=500&${voIds.map((v) => `prescription[]=${v}`).join('&')}`);
    return j.member ?? [];
  }
  async board(): Promise<any> {
    const ex = EXCLUDED.map((s) => `exclude[treatmentStatus][]=${encodeURIComponent(s)}`).join('&');
    return (await this.get(`/therapist-prescription-groups?therapist=${KARSTEN}&${ex}`)).member[0];
  }
}

/** The board's primary filter, ported from PrescriptionGroupingService::primaryFilter(): hidden VO id → running VO id. */
function portedHidden(vos: any[]): Map<number, { winner: number; kind: 'statutory' | 'private' }> {
  const norm = (c: string) => {
    for (const re of [/-HBH$/, /-HB$/, /-H$/]) { const n = c.replace(re, ''); if (n !== c) return n; }
    return c.replace(/(\d)H$/, '$1');
  };
  const treatmentKey = (v: any) => {
    const cs = (v.prescribedTreatments ?? []).filter((p: any) => p.treatment?.kind === 'treatment').map((p: any) => norm(p.treatment.code)).sort();
    return cs.length ? cs.join('|') : null;
  };
  const byPatient = new Map<number, any[]>();
  for (const v of vos) { const p = idOf(v.patient)!; byPatient.set(p, [...(byPatient.get(p) ?? []), v]); }
  const out = new Map<number, { winner: number; kind: 'statutory' | 'private' }>();
  for (const list of byPatient.values()) {
    const groups = new Map<string, any[]>();
    for (const v of list) {
      let key: string | null = null;
      if (v.insuranceType === 'private' || v.insuranceType === 'privat_basis') { const k = treatmentKey(v); if (k) key = `P|${k}`; }
      else if (v.icdCode) key = `S|${v.icdCode.code}_${v.therapyType}_${v.diagnosisGroup ?? ''}`;
      if (key) groups.set(key, [...(groups.get(key) ?? []), v]);
    }
    for (const [key, g] of groups) {
      // strcmp on 'Y-m-d' then on prescriptionId, as $oldestSorter does.
      g.sort((a, b) => ((a.date ?? '9999').slice(0, 10) === (b.date ?? '9999').slice(0, 10)
        ? (a.prescriptionId < b.prescriptionId ? -1 : a.prescriptionId > b.prescriptionId ? 1 : 0)
        : ((a.date ?? '9999').slice(0, 10) < (b.date ?? '9999').slice(0, 10) ? -1 : 1)));
      for (const h of g.slice(1)) out.set(h.id, { winner: g[0].id, kind: key.startsWith('P|') ? 'private' : 'statutory' });
    }
  }
  return out;
}

async function openBoard(browser: any, api: APIRequestContext) {
  const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 }, timezoneId: 'Europe/Berlin' });
  const page: Page = await ctx.newPage();
  await new SaveRefreshPage(api, page).seedSession();
  const bulk: { body: any[]; status: number }[] = [];
  page.on('requestfinished', async (q: Request) => {
    if (q.method() === 'POST' && /\/activities\/bulk$/.test(q.url())) {
      const r = await q.response();
      bulk.push({ body: JSON.parse(q.postData() || '[]'), status: r?.status() ?? 0 });
    }
  });
  const b = new RunningVosBlock(page);
  await b.open('Karsten Jahns', 1440, 1000);
  return { page, b, doku: new DokuModalPage(page), bulk, close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

test.describe('#4009 a practice appointment on a waiting follow-up VO is documented on the running VO', () => {
  test.describe.configure({ mode: 'serial' });
  let req: APIRequestContext;
  let api: Api;
  const today = berlinToday();
  const booked: Record<'card' | 'row', number> = { card: 0, row: 0 };
  const slotOf: Record<'card' | 'row', string> = { card: '', row: '' };
  const createdActivities: number[] = [];
  let activitiesBefore = 0;

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(240_000);
    req = await playwright.request.newContext();
    api = new Api(req);
    await api.login();
    const all = Object.values(PAIRS).flatMap((p) => [p.runningId, p.followUpId]);
    activitiesBefore = (await api.activitiesOf(all)).length;
    // A pair must not already hold a session today — the save would then be refused as a second
    // session of the same Heilmittel on one day (controls.activity.limit), which is not this ticket.
    const todays = (await api.activitiesOf(all)).filter((a) => a.date.startsWith(today));
    expect(todays.map((a) => a.id), `no session today on ${all.join(', ')} before the run`).toEqual([]);
    for (const [key, pair] of Object.entries(PAIRS) as [keyof typeof PAIRS, (typeof PAIRS)['card']][]) {
      for (const slot of SHIFT_SLOTS) {
        const r = await api.send('POST', '/appointments', {
          patient: `/patients/${pair.patient}`, elderlyCareHome: '/elderly_care_homes/253', therapist: `/users/${KARSTEN}`,
          room: '/rooms/1', prescription: `/prescriptions/${pair.followUpId}`, treatment: '/treatments/71',
          department: 'physiotherapy', date: today, startTime: slot, durationMinutes: 20,
        });
        if (r.status === 201) { booked[key] = r.body.id; slotOf[key] = slot; console.log(`[#4009] booked appointment ${r.body.id} ${today} ${slot} on follow-up VO ${pair.followUp}`); break; }
      }
      expect(booked[key], `a free slot today in Karsten's shift for ${pair.followUp}`).toBeGreaterThan(0);
    }
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    if (!api) return;
    // Every session this run wrote on the four VOs today — from the captured saves and the record.
    const all = Object.values(PAIRS).flatMap((p) => [p.runningId, p.followUpId]);
    const ids = new Set([...createdActivities, ...(await api.activitiesOf(all)).filter((a) => a.date.startsWith(today)).map((a) => a.id)]);
    for (const id of ids) { const r = await api.send('DELETE', `/activities/${id}`); console.log(`[#4009 cleanup] DELETE /activities/${id} → ${r.status}`); }
    for (const id of Object.values(booked).filter(Boolean)) {
      const r = await api.send('POST', `/appointments/${id}/undo_booking`, {});
      console.log(`[#4009 cleanup] undo_booking ${id} → ${r.status} ${r.status === 200 ? r.body.status : JSON.stringify(r.body).slice(0, 200)}`);
      if (r.status !== 200) {
        const c = await api.send('PATCH', `/appointments/${id}`, { status: 'cancelled' });
        console.log(`[#4009 cleanup] PATCH status cancelled ${id} → ${c.status}`);
      }
    }
    const after = (await api.activitiesOf(all)).length;
    console.log(`[#4009 cleanup] sessions on the four VOs: before ${activitiesBefore}, after ${after}`);
    expect(after, 'leak guard: the four VOs hold the same sessions as before the run').toBe(activitiesBefore);
    await req.dispose();
  });

  test('AC1 — the board hides each follow-up behind its running VO by its own rule, and names it in waitingFollowUps', {
    tag: ['@SuperAdmin', '@FollowUpOnRunning4009', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const vos: any[] = [];
    for (let p = 1; ; p++) {
      const j = await api.get(`/prescriptions?therapist=${KARSTEN}&treatmentStatus=Aktiv&itemsPerPage=100&page=${p}`);
      vos.push(...(j.member ?? []));
      if ((j.member ?? []).length < 100) break;
    }
    const expected = portedHidden(vos);
    const board = await api.board();
    const rows = new Set<number>();
    const served = new Map<number, { winner: number; entry: any }>();
    const rowById = new Map<number, any>();
    for (const g of board.active) for (const p of g.prescriptions) {
      rows.add(p.id); rowById.set(p.id, p);
      for (const w of p.waitingFollowUps ?? []) served.set(w.id, { winner: p.id, entry: w });
    }
    const mismatches = [...expected].filter(([h, e]) => served.get(h)?.winner !== e.winner).map(([h]) => h);
    const extra = [...served.keys()].filter((h) => !expected.has(h));
    const statutory = [...expected.values()].filter((e) => e.kind === 'statutory').length;
    const priv = expected.size - statutory;
    console.log(`[#4009 AC1] ${vos.length} Aktiv VOs of Karsten: ${expected.size} hidden follow-ups by the ported rule (statutory ${statutory}, private ${priv}); served waitingFollowUps ${served.size}; mismatches ${mismatches.length}, extra ${extra.length}`);
    expect(statutory, 'statutory pairs occur').toBeGreaterThan(0);
    expect(priv, 'private pairs occur').toBeGreaterThan(0);
    expect(mismatches, 'every hidden follow-up is named on its running VO').toEqual([]);
    expect(extra, 'no follow-up is named that the rule does not hide').toEqual([]);
    expect([...expected.keys()].filter((h) => rows.has(h)), 'a hidden follow-up never has a row of its own').toEqual([]);
    // Every Aktiv VO is either a row or hidden behind one — nothing falls off the board.
    expect(vos.filter((v) => !rows.has(v.id) && !expected.has(v.id)).map((v) => v.prescriptionId)).toEqual([]);

    // The pairs named in the PM notes, with the served VO number and Heilmittel the dialog line uses.
    const byNo = new Map(vos.map((v) => [v.prescriptionId, v]));
    for (const [run, fu, kind] of [['115801-1', '115801-2', 'statutory'], ['115820-1', '115820-2', 'statutory'], ['114201-1', '114201-2', 'statutory'], ['113902-1', '113902-2', 'statutory'], ['115860-1', '115860-2', 'private'], ['113901-1', '113901-2', 'private']] as const) {
      const r = byNo.get(run)!, f = byNo.get(fu)!;
      const s = served.get(f.id)!;
      expect(s?.winner, `${fu} waits behind ${run}`).toBe(r.id);
      expect(expected.get(f.id)?.kind).toBe(kind);
      expect(s.entry.prescriptionId).toBe(fu);
      console.log(`[#4009 AC1] ${kind}: ${run} (issued ${r.date.slice(0, 10)}, ${rowById.get(r.id).treatmentCodes.map((t: any) => t.code).join('+')}) hides ${fu} (issued ${f.date.slice(0, 10)}, waitingFollowUps ${JSON.stringify(s.entry.treatmentCodes)})`);
    }
    // Different Heilmittel in one pair: KG running, MLD30 follow-up.
    expect(served.get(byNo.get('113902-2')!.id)!.entry.treatmentCodes).toEqual(['MLD30']);
  });

  test('Save guard — an appointment that is not the running VO\'s waiting follow-up is refused 422 and nothing is written', {
    tag: ['@SuperAdmin', '@FollowUpOnRunning4009', '@ReadOnly'],
  }, async () => {
    test.setTimeout(180_000);
    const date = '2026-10-15';
    const row = (vo: number, appointment: number) => [{
      prescription: `/prescriptions/${vo}`, therapist: `/users/${KARSTEN}`, date, type: 'notes', treatmentType: 'done',
      notes: 'QA #4009 guard probe — must be refused', appointment: `/appointments/${appointment}`,
    }];
    const before = (await api.activitiesOf([PAIRS.card.runningId, 36554])).length;
    // (a) Appointment 630 is on 115840-2, the follow-up of ANOTHER patient's pair: not 115801-1's follow-up.
    const a = await api.send('POST', '/activities/bulk', row(PAIRS.card.runningId, 630));
    // (b) Appointment 633 is on 115870-1, moved to Sandra Pape-Kirchner on 13 Oct: another therapist's appointment.
    const b = await api.send('POST', '/activities/bulk', row(PAIRS.card.runningId, 633));
    // (c) Appointment booked TODAY on 115820-2 (W4c) against W4a's running VO — a real follow-up, but of another pair.
    const c = await api.send('POST', '/activities/bulk', row(PAIRS.card.runningId, booked.row));
    for (const [k, r] of [['another pair', a], ['another therapist', b], ['follow-up of another running VO', c]] as const) {
      console.log(`[#4009 guard] ${k}: ${r.status} ${JSON.stringify(r.body).slice(0, 220)}`);
      expect(r.status, k).toBe(422);
      expect(r.body.violations?.[0]?.code, k).toBe('ACTIVITY_APPOINTMENT_MISMATCH');
      expect(r.body.violations?.[0]?.propertyPath).toBe('appointment');
    }
    const after = (await api.activitiesOf([PAIRS.card.runningId, 36554])).length;
    expect(after, 'a refused row writes nothing').toBe(before);
    for (const id of [630, 633, booked.row]) expect((await api.get(`/appointments/${id}`)).documented, `appointment ${id} stays undocumented`).toBe(false);
  });

  test('AC2/AC3 — "Dokumentieren" on the follow-up\'s calendar card opens the running VO\'s dialog with the line; saving documents the appointment on the running VO', {
    tag: ['@SuperAdmin', '@FollowUpOnRunning4009', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const pair = PAIRS.card;
    const { page, doku, bulk, close } = await openBoard(browser, req);
    try {
      // The board has no row for the follow-up VO.
      await page.getByRole('tab', { name: /Kalender/ }).click();
      await page.getByText('Praxis', { exact: true }).first().click();
      await page.getByText('Tag', { exact: true }).first().click();
      await page.getByText(pair.name, { exact: true }).first().waitFor({ timeout: 90_000 });
      // Cancelled bookings stay painted ("Storniert") under the same name, so the card is the one with
      // this run's booked time that is not cancelled. It is tagged so a locator can click it.
      const cardBox = async () => page.evaluate(([name, slot]) => {
        for (const leaf of [...document.querySelectorAll('div')].filter((d) => d.childElementCount === 0 && d.textContent === name)) {
          let el: HTMLElement | null = leaf as HTMLElement;
          for (let i = 0; i < 6 && el; i++) { el = el.parentElement; if (el && /\d\d:\d\d–\d\d:\d\d/.test(el.innerText)) break; }
          // Widen to the whole card: climb while the parent still holds only this one time range.
          while (el?.parentElement && (el.parentElement.innerText.match(/\d\d:\d\d–\d\d:\d\d/g) ?? []).length === 1) el = el.parentElement;
          if (el && el.innerText.includes(`${slot}–`) && !el.innerText.includes('Storniert')) {
            el.setAttribute('data-qa-card', '4009');
            // "noch nicht dokumentiert" is painted as its own leaf beside the card's text block, so it
            // is found by geometry: a leaf with that text inside the card's horizontal band, just below.
            const r = el.getBoundingClientRect();
            const pending = [...document.querySelectorAll('div')].some((d) => {
              if (d.childElementCount !== 0 || d.textContent !== 'noch nicht dokumentiert') return false;
              const q = d.getBoundingClientRect();
              return q.width > 0 && q.left >= r.left - 20 && q.right <= r.right + 40 && q.top >= r.top - 5 && q.top <= r.bottom + 40;
            });
            return el.innerText + (pending ? '\nnoch nicht dokumentiert' : '');
          }
        }
        return '';
      }, [pair.name, slotOf.card]);
      const card = page.locator('[data-qa-card="4009"]');
      await expect.poll(cardBox, { timeout: 90_000, intervals: [2000] }).not.toBe('');
      const before = await cardBox();
      console.log(`[#4009 AC3] card before: ${before.replace(/\n/g, ' · ')}`);
      await page.screenshot({ path: test.info().outputPath('card-before.png') });
      const berlinNow = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
      if (slotOf.card < berlinNow) expect(before, 'a past appointment reads "not yet documented"').toContain('noch nicht dokumentiert');
      else console.log(`[#4009 AC3] ${slotOf.card} is still ahead (${berlinNow} Berlin), so the card cannot read "noch nicht dokumentiert" yet`);
      expect(before).toContain('Geplant');

      await card.click({ timeout: 30_000 });
      await page.getByText('Dokumentieren', { exact: true }).last().click({ timeout: 30_000 });
      await expect(doku.modal()).toBeVisible({ timeout: 60_000 });
      const line = LINE(pair.running, 'KG', pair.followUp, 'KG');
      await expect(doku.modal()).toContainText(line, { timeout: 30_000 });
      await expect(page.getByText('Die Verordnung zu diesem Termin steht nicht auf Ihrem Board.')).toHaveCount(0);
      const text = await doku.modal().innerText();
      expect(text).toContain('Doku erfassen (1)');
      expect(text, 'practice chip').toContain('Praxis Flow Test Praxis (PM)');
      expect(text, 'date pre-filled from the appointment').toContain(today.split('-').reverse().join('.'));
      expect((text.match(/FT4009P16/g) ?? []).length, 'one patient entry, no VO choice').toBe(1);
      expect(text).not.toContain(`VO ${pair.followUp} (laufende`);
      console.log(`[#4009 AC2] dialog: "Doku erfassen (1)" · Praxis Flow Test Praxis (PM) · ${today} · line "${line}" · one entry, no VO choice`);

      await page.waitForTimeout(2500); // Formik re-initialises once its data lands (see #3996)
      await doku.fillNote('QA #4009 calendar card — test session, deleted after the run');
      await expect(doku.noteField()).toHaveValue(/QA #4009/);
      await page.getByRole('button', { name: 'Speichern', exact: true }).click({ timeout: 20_000 });
      await expect.poll(() => bulk.length, { timeout: 60_000 }).toBeGreaterThan(0);
      const save = bulk[bulk.length - 1];
      console.log(`[#4009 AC3] POST /activities/bulk → ${save.status} ${JSON.stringify(save.body.map((r: any) => ({ prescription: r.prescription, appointment: r.appointment, date: r.date })))}`);
      expect(save.status).toBeLessThan(300);
      expect(save.body).toHaveLength(1);
      expect(save.body[0].prescription).toBe(`/prescriptions/${pair.runningId}`);
      expect(save.body[0].appointment).toBe(`/appointments/${booked.card}`);

      // The record: session on the running VO, none on the follow-up; the appointment documented once.
      let appt: any;
      await expect.poll(async () => (appt = await api.get(`/appointments/${booked.card}`)).documented, { timeout: 60_000, intervals: [3000] }).toBe(true);
      const docs = appt.history.filter((h: any) => h.action === 'documented');
      expect(docs).toHaveLength(1);
      const sessions = (await api.activitiesOf([pair.runningId, pair.followUpId])).filter((a) => a.date.startsWith(today));
      createdActivities.push(...sessions.map((s) => s.id));
      expect(sessions.map((s) => idOf(s.prescription)), 'one session today, on the running VO').toEqual([pair.runningId]);
      expect(docs[0].detail.activity).toBe(sessions[0].id);
      expect(idOf(appt.prescription), 'the appointment stays booked on the follow-up VO').toBe(pair.followUpId);
      console.log(`[#4009 AC3] appointment ${booked.card} documented (history "documented" → activity ${docs[0].detail.activity} by ${docs[0].changedByName}); session on ${pair.running}, none on ${pair.followUp}`);

      // The card gets the documented look without a reload.
      await expect.poll(cardBox, { timeout: 90_000, intervals: [3000] }).toContain('Behandlung');
      const afterCard = await cardBox();
      console.log(`[#4009 AC3] card after: ${afterCard.replace(/\n/g, ' · ')}`);
      expect(afterCard).not.toContain('noch nicht dokumentiert'); expect(afterCard).not.toContain('Geplant');
    } finally { await close(); }
  });

  test('AC4 row 1 — "Doku erfassen" on the running VO\'s row pre-fills from the follow-up\'s appointment and documents it', {
    tag: ['@SuperAdmin', '@FollowUpOnRunning4009', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const pair = PAIRS.row;
    const { page, b, doku, bulk, close } = await openBoard(browser, req);
    try {
      await b.search(pair.running.split('-')[0]);
      const vos = (await b.rows()).map((r) => r.vo);
      console.log(`[#4009 AC4] "Meine VOs" search ${pair.running.split('-')[0]}: rows ${vos.join(', ')}`);
      expect(vos).toContain(pair.running);
      expect(vos, 'the follow-up has no row').not.toContain(pair.followUp);
      // Expand the row by an ordinary cell and use its own "Doku erfassen".
      await page.getByTestId('v2-cell-date').first().click({ timeout: 30_000 });
      const action = page.getByText('Doku erfassen', { exact: true }).filter({ visible: true }).first();
      await action.click({ timeout: 30_000 });
      await expect(doku.modal()).toBeVisible({ timeout: 60_000 });
      const line = LINE(pair.running, 'KG', pair.followUp, 'KG');
      await expect(doku.modal()).toContainText(line, { timeout: 30_000 });
      const text = await doku.modal().innerText();
      expect(text, 'pre-filled as a practice appointment').toContain('Praxis Flow Test Praxis (PM)');
      expect(text).toContain(today.split('-').reverse().join('.'));
      console.log(`[#4009 AC4] row dialog: practice chip + ${today} + line "${line}"`);

      await page.waitForTimeout(2500);
      await doku.fillNote('QA #4009 row menu — test session, deleted after the run');
      await page.getByRole('button', { name: 'Speichern', exact: true }).click({ timeout: 20_000 });
      await expect.poll(() => bulk.length, { timeout: 60_000 }).toBeGreaterThan(0);
      const save = bulk[bulk.length - 1];
      console.log(`[#4009 AC4] POST /activities/bulk → ${save.status} ${JSON.stringify(save.body.map((r: any) => ({ prescription: r.prescription, appointment: r.appointment })))}`);
      expect(save.status).toBeLessThan(300);
      expect(save.body[0].prescription).toBe(`/prescriptions/${pair.runningId}`);
      expect(save.body[0].appointment).toBe(`/appointments/${booked.row}`);

      let appt: any;
      await expect.poll(async () => (appt = await api.get(`/appointments/${booked.row}`)).documented, { timeout: 60_000, intervals: [3000] }).toBe(true);
      const sessions = (await api.activitiesOf([pair.runningId, pair.followUpId])).filter((a) => a.date.startsWith(today));
      createdActivities.push(...sessions.map((s) => s.id));
      expect(sessions.map((s) => idOf(s.prescription))).toEqual([pair.runningId]);
      expect(appt.history.filter((h: any) => h.action === 'documented').map((h: any) => h.detail.activity)).toEqual([sessions[0].id]);
      console.log(`[#4009 AC4] appointment ${booked.row} documented → activity ${sessions[0].id} on ${pair.running}`);
    } finally { await close(); }
  });

  test('AC4 row 2, AC5, AC7 — the record of the PM\'s 12/13 Oct run', {
    tag: ['@SuperAdmin', '@FollowUpOnRunning4009', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    /** appointment → [booked on, expected documented, session's VO or null] */
    const CASES: [number, string, string, boolean, string | null][] = [
      // AC2/AC3 tablet + web, private pair, different Heilmittel
      [560, 'AC2/3 tablet P1', '113702-2', true, '113702-1'],
      [566, 'AC1 private PP', '113901-2', true, '113901-1'],
      [567, 'AC2 KG→MLD30 PD', '113902-2', true, '113902-1'],
      [576, 'AC2/3 web P6', '114201-2', true, '114201-1'],
      [632, 'AC1 private WPP (web)', '115860-2', true, '115860-1'],
      // AC4 row 1
      [625, 'AC4 r1 one appointment', '115801-2', true, '115801-1'],
      [627, 'AC4 r1 two, picked follow-up', '115810-2', true, '115810-1'],
      [626, 'AC4 r1 two, not picked', '115810-1', false, null],
      // AC4 row 2 (bulk)
      [562, 'AC4 r2 tablet one', '113704-2', true, '113704-1'],
      [628, 'AC4 r2 web one', '115820-2', true, '115820-1'],
      [563, 'AC4 r2 tablet two (a)', '113705-2', false, null],
      [564, 'AC4 r2 tablet two (b)', '113705-1', false, null],
      [629, 'AC4 r2 web two (a)', '115840-1', false, null],
      [630, 'AC4 r2 web two (b)', '115840-2', false, null],
      // AC5: running VO cancelled → documented on the follow-up itself
      [565, 'AC5 tablet', '113900-2', true, '113900-2'],
      [631, 'AC5 web', '115850-2', true, '115850-2'],
      // AC7: other therapist / archived → never documented
      [633, 'AC7 other therapist', '115870-1', false, null],
      [634, 'AC7 archived', '115880-1', false, null],
    ];
    for (const [id, label, onVo, documented, sessionVo] of CASES) {
      const a = await api.get(`/appointments/${id}`);
      const vo = await api.get(`/prescriptions/${idOf(a.prescription)}`);
      expect(vo.prescriptionId, `${label}: booked on`).toBe(onVo);
      expect(a.documented, `${label}: documented`).toBe(documented);
      const docs = a.history.filter((h: any) => h.action === 'documented');
      expect(docs.length, `${label}: documented entries`).toBe(documented ? 1 : 0);
      if (sessionVo) {
        const pat = await api.get(`/prescriptions?patient.id=${idOf(a.patient)}&itemsPerPage=50`);
        const num = new Map<number, string>(pat.member.map((v: any) => [v.id, v.prescriptionId]));
        const acts = await api.activitiesOf(pat.member.map((v: any) => v.id));
        const act = acts.find((x) => x.id === docs[0].detail.activity);
        expect(num.get(idOf(act.prescription)!), `${label}: session VO`).toBe(sessionVo);
        // AC3: the appointment's day has no session on the follow-up VO.
        if (sessionVo !== onVo) expect(acts.filter((x) => num.get(idOf(x.prescription)!) === onVo && x.date.slice(0, 10) === a.date.slice(0, 10)), `${label}: nothing on ${onVo}`).toEqual([]);
        console.log(`[#4009 record] ${id} ${label}: on ${onVo}, documented → activity ${act.id} on ${sessionVo} (${docs[0].changedByName})`);
      } else console.log(`[#4009 record] ${id} ${label}: on ${onVo}, not documented`);
    }
    // AC5: the follow-up of a finished running VO is a board row of its own, with nothing waiting.
    const board = await api.board();
    const rows = new Map<string, any>();
    for (const g of board.active) for (const p of g.prescriptions) rows.set(p.prescriptionId, p);
    for (const fu of ['113900-2', '115850-2']) {
      expect(rows.has(fu), `${fu} is on the board`).toBe(true);
      expect(rows.get(fu).waitingFollowUps ?? []).toEqual([]);
    }
    for (const run of ['113900-1', '115850-1']) expect((await api.get(`/prescriptions?exact[prescriptionId]=${run}`)).member[0].treatmentStatus).toBe('Abgebrochen');
    // AC7: the moved and the archived VO are on no row of Karsten's board.
    for (const vo of ['115870-1', '115880-1']) expect(rows.has(vo), `${vo} not on the board`).toBe(false);
    console.log('[#4009 AC5] 113900-2 and 115850-2 are rows (running VOs Abgebrochen); [#4009 AC7] 115870-1 and 115880-1 are not on the board');
  });
});
