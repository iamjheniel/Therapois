import { test, expect, type Page, type APIRequestContext, type BrowserContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4062 (commit 16af3deca, screen side only) — in a web T Board tab that was open while an admin gave
 * a VO to another therapist, "Dokumentieren" on that VO's practice appointment must not end in the English
 * server text. When the save is refused because the VO moved away, the board reloads, the dialog closes and
 * the existing notice "Die Verordnung zu diesem Termin steht nicht auf Ihrem Board." shows.
 *
 *  - AC1 case A: the patient has no other VO on the therapist's board → refused, board reloads, dialog closes,
 *    notice, nothing saved.
 *  - AC1 case B (added 22 Oct): the patient still has another VO on the board → the server accepts, the session
 *    lands on the moved VO, no notice.
 *  - AC2: "Item not found …" never shows.
 *  - AC3: refused for another reason while the VO is still the therapist's (a second session the same day) →
 *    the red message stays and the typed note stays in the dialog.
 *
 * WHO: the THERAPIST must be the one signed in (a Super Admin may save on any VO, so the refusal never comes).
 * There are no credentials for the PM's Karsten Jahns, so the suite's own therapist Jhenqa Test (user 198)
 * is used; she is a practice team member at facility 206 "Jheniel Test Medical Center" with a Monday shift
 * 08:00–14:00 (shift window 33, room 8) — so the file books on a day she works there and skips otherwise.
 *
 * WRITES (all restored in afterAll): a temporary GKV KG practice treatment at facility 206 (it offers KG only
 * as a private position, which a GKV VO cannot be booked on) is created and deleted; the PM's fixture VOs are moved to user 198 for the run and put back to
 * their therapists (100035-1 → Sandra Pape-Kirchner, 96530711-1 → Sandra Pape-Kirchner, 96530711-2 → Karsten
 * Jahns); practice appointments are booked today and taken back (`undo_booking`); case B's accepted session
 * and AC3's setup session are deleted. A leak guard compares the three VOs' sessions before and after.
 */
const API = API_BASE;
const JHENQA = 198;
const FACILITY = 206;
const ROOM = 8;
const PRIVATE_KG = 21; // KG (private position) at facility 206 — the only practice treatment there
const NOTICE = 'Die Verordnung zu diesem Termin steht nicht auf Ihrem Board.';

/** The PM's fixtures: database id, VO number, patient, the therapist it belongs to outside this run. */
const VO = {
  single: { id: 35505, no: '100035-1', patient: 9306, owner: 8, name: 'Privat FT3633R3', privatePt: true },
  moved: { id: 37395, no: '96530711-1', patient: 10645, owner: 8, name: '' },
  stays: { id: 37396, no: '96530711-2', patient: 10645, owner: 12, name: '' },
};
const SLOTS = ['08:00', '08:40', '09:20', '10:00', '10:40', '11:20', '12:00', '12:40', '13:20'];

const berlinToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
const berlinWeekday = () => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', weekday: 'short' }).format(new Date()));

class Api {
  private token = '';
  constructor(private req: APIRequestContext) {}
  async login() {
    for (let i = 0; i < 6 && !this.token; i++) {
      const r = await this.req.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
      if (r?.ok()) this.token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000));
    }
    expect(this.token, 'Super Admin token').not.toBe('');
  }
  private h(ct = 'application/json') { return { Authorization: `Bearer ${this.token}`, Accept: 'application/ld+json', 'Content-Type': ct }; }
  async get(path: string): Promise<any> {
    for (let i = 0; ; i++) {
      const r = await this.req.get(`${API}${path}`, { headers: this.h(), timeout: 120_000 }).catch(() => null);
      if (r && r.status() < 500) { expect(r.status(), `GET ${path}`).toBe(200); return r.json(); }
      if (i >= 3) throw new Error(`GET ${path} → ${r?.status()}`);
      await new Promise((z) => setTimeout(z, 4_000));
    }
  }
  async send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) {
    const r = await this.req.fetch(`${API}${path}`, { method, headers: this.h(method === 'PATCH' ? 'application/merge-patch+json' : 'application/json'), data: body === undefined ? undefined : JSON.stringify(body), timeout: 120_000 });
    const t = await r.text(); let j: any = t; try { j = JSON.parse(t); } catch { /* text */ }
    return { status: r.status(), body: j };
  }
  async therapistOf(id: number): Promise<number> { const v = await this.get(`/prescriptions/${id}`); return Number(String(v.therapist?.['@id'] ?? v.therapist).split('/').pop()); }
  async setTherapist(id: number, user: number) {
    const r = await this.send('PATCH', `/prescriptions/${id}`, { therapist: `/users/${user}` });
    expect(r.status, `PATCH /prescriptions/${id} therapist → ${user}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
  }
  async sessions(ids: number[]): Promise<any[]> { return (await this.get(`/activities?itemsPerPage=200&${ids.map((i) => `prescription[]=${i}`).join('&')}`)).member ?? []; }
  /** A GKV KG practice treatment at facility 206, created for the run (the practice has only a private one). */
  gkvKg = 0;
  async book(vo: { id: number; patient: number; privatePt?: boolean }, today: string, taken: Set<string>): Promise<{ id: number; slot: string }> {
    for (const slot of SLOTS) {
      if (taken.has(slot)) continue;
      const r = await this.send('POST', '/appointments', {
        patient: `/patients/${vo.patient}`, elderlyCareHome: `/elderly_care_homes/${FACILITY}`, therapist: `/users/${JHENQA}`,
        room: `/rooms/${ROOM}`, prescription: `/prescriptions/${vo.id}`, treatment: '/treatments/71', practiceTreatment: `/practice_treatments/${vo.privatePt ? PRIVATE_KG : this.gkvKg}`,
        department: 'physiotherapy', date: today, startTime: slot, durationMinutes: 20,
      });
      if (r.status === 201) { taken.add(slot); return { id: r.body.id, slot }; }
      console.log(`  booking ${vo.id} at ${slot}: ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    }
    throw new Error(`no free slot today for VO ${vo.id}`);
  }
}

/** Jhenqa's own board in a fresh browser, on Kalender › Praxis › Tag. Every save and board read is recorded. */
async function openCalendar(browser: any, req: APIRequestContext) {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 }, timezoneId: 'Europe/Berlin', storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  await new SaveRefreshPage(req, page).seedSession(STAGING_CREDENTIALS.therapist);
  const net: { at: number; method: string; url: string; status: number; body: string }[] = [];
  page.on('response', async (r) => {
    const u = r.url(); if (!u.startsWith(API)) return;
    if (/activities\/bulk|activities\/check-overlap|therapist-prescription-groups|\/prescriptions\/\d+$/.test(u)) net.push({ at: Date.now(), method: r.request().method(), url: u.slice(API.length), status: r.status(), body: r.request().postData() ?? '' });
  });
  await page.goto('/therapist/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /Kalender/ }).click({ timeout: 180_000 });
  await page.getByText('Praxis', { exact: true }).first().click({ timeout: 60_000 });
  await page.getByText('Tag', { exact: true }).first().click({ timeout: 60_000 });
  return { ctx, page, net, doku: new DokuModalPage(page), close: async () => { await page.goto('about:blank').catch(() => {}); await ctx.close(); } };
}

/** The (non-cancelled) calendar card of one booking, tagged so a locator can click it; returns its text. */
async function cardText(page: Page, slot: string, tag: string): Promise<string> {
  return page.evaluate(([slot, tag]) => {
    const ranges = [...document.querySelectorAll('div')].filter((d) => d.childElementCount === 0 && (d.textContent || '').startsWith(`${slot}–`));
    for (const leaf of ranges) {
      let el: HTMLElement | null = leaf as HTMLElement;
      // The card is the smallest box holding the time range AND its "<code> · <room>" line.
      while (el?.parentElement && !/·/.test(el.innerText)) el = el.parentElement;
      if (el && !el.innerText.includes('Storniert')) { el.setAttribute('data-qa-card', tag); return el.innerText; }
    }
    return '';
  }, [slot, tag]);
}

/** Opens "Doku erfassen" from a card and types a note (after Formik's late re-initialisation, #3996). */
async function documentFromCard(page: Page, doku: DokuModalPage, slot: string, tag: string, note: string) {
  await expect.poll(() => cardText(page, slot, tag), { timeout: 120_000, intervals: [2_000], message: `the ${slot} card` }).not.toBe('');
  await page.locator(`[data-qa-card="${tag}"]`).click({ timeout: 30_000 });
  const action = page.getByText('Dokumentieren', { exact: true }).filter({ visible: true }).last();
  if (!(await action.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false))) {
    const t = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
    await page.screenshot({ path: test.info().outputPath(`card-${tag}.png`) });
    throw new Error(`no "Dokumentieren" after clicking the ${slot} card; card: "${(await cardText(page, slot, tag)).replace(/\s+/g, ' ')}"; screen: ${t.slice(0, 1500)}`);
  }
  await action.click({ timeout: 30_000 });
  await expect(doku.modal()).toBeVisible({ timeout: 60_000 });
  await expect(doku.modal()).toContainText('Doku erfassen', { timeout: 30_000 });
  await page.waitForTimeout(2_500);
  await doku.fillNote(note);
  await expect(doku.noteField()).toHaveValue(note);
}

/** Every visible text on screen, joined — the red messages paint as a toast outside the dialog. */
const screenText = (page: Page) => page.evaluate(() => document.body.innerText);

test.describe('#4062 a VO moved away while the board was open shows the German notice', () => {
  test.describe.configure({ mode: 'serial' });
  let req: APIRequestContext;
  let api: Api;
  const today = berlinToday();
  const taken = new Set<string>();
  const booked: number[] = [];
  const created: number[] = [];
  let before: number[] = [];

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    test.skip(berlinWeekday() !== 1, `Jhenqa Test works at facility ${FACILITY} on Mondays only (shift window 33); today is not a Monday in Berlin`);
    req = await playwright.request.newContext();
    api = new Api(req);
    await api.login();
    const all = Object.values(VO);
    for (const v of all) expect(await api.therapistOf(v.id), `${v.no} starts with its usual therapist`).toBe(v.owner);
    before = (await api.sessions(all.map((v) => v.id))).map((a) => a.id).sort();
    expect((await api.sessions(all.map((v) => v.id))).filter((a) => a.date.startsWith(today)), 'no session today on the fixtures before the run').toEqual([]);
    for (const v of all) await api.setTherapist(v.id, JHENQA);
    // Facility 206 offers KG only as a private position, which a GKV VO cannot be booked on.
    const pt = await api.send('POST', '/practice_treatments', { elderlyCareHome: `/elderly_care_homes/${FACILITY}`, treatment: '/treatments/71', department: 'physiotherapy', calendarMinutes: 20, passive: false, privatePosition: false, doubleSession: false, active: true, smallestSellableMinutes: 20 });
    expect(pt.status, `temporary GKV KG practice treatment: ${JSON.stringify(pt.body).slice(0, 200)}`).toBe(201);
    api.gkvKg = pt.body.id;
    console.log(`  temporary practice treatment ${api.gkvKg} (KG, GKV) at facility ${FACILITY}`);
  });

  test.afterAll(async () => {
    test.setTimeout(240_000);
    if (!api) return;
    const all = Object.values(VO);
    const todays = (await api.sessions(all.map((v) => v.id))).filter((a) => a.date.startsWith(today)).map((a) => a.id);
    for (const id of new Set([...created, ...todays])) console.log(`[cleanup] DELETE /activities/${id} → ${(await api.send('DELETE', `/activities/${id}`)).status}`);
    for (const id of booked) {
      const r = await api.send('POST', `/appointments/${id}/undo_booking`, {});
      console.log(`[cleanup] undo_booking ${id} → ${r.status}`);
      if (r.status !== 200) console.log(`[cleanup] PATCH cancelled ${id} → ${(await api.send('PATCH', `/appointments/${id}`, { status: 'cancelled' })).status}`);
    }
    for (const v of all) { await api.setTherapist(v.id, v.owner); console.log(`[cleanup] ${v.no} → user ${v.owner}`); }
    if (api.gkvKg) console.log(`[cleanup] DELETE /practice_treatments/${api.gkvKg} → ${(await api.send('DELETE', `/practice_treatments/${api.gkvKg}`)).status}`);
    const after = (await api.sessions(all.map((v) => v.id))).map((a) => a.id).sort();
    for (const v of all) expect(await api.therapistOf(v.id), `${v.no} is back with user ${v.owner}`).toBe(v.owner);
    expect(after, 'leak guard: the fixtures hold the same sessions as before the run').toEqual(before);
    await req.dispose();
  });

  test('AC1 case A + AC2 — patient with one VO: the refused save reloads the board, closes the dialog, shows the German notice; nothing saved, no English text', {
    tag: ['@Therapist', '@MovedVoNotice4062', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const v = VO.single;
    const appt = await api.book(v, today, taken); booked.push(appt.id);
    console.log(`  booked appointment ${appt.id} ${today} ${appt.slot} on ${v.no} for user ${JHENQA}`);
    const { page, net, doku, close } = await openCalendar(browser, req);
    try {
      await expect.poll(() => cardText(page, appt.slot, 'A'), { timeout: 120_000, intervals: [2_000] }).not.toBe('');
      // The admin gives the VO back to Sandra Pape-Kirchner while this tab stays as loaded.
      await api.setTherapist(v.id, v.owner);
      console.log(`  ${v.no} reassigned to user ${v.owner} with the tab open`);
      await documentFromCard(page, doku, appt.slot, 'A', 'QA #4062 Fall A — darf nicht gespeichert werden');
      const mark = Date.now();
      await page.getByRole('button', { name: 'Speichern', exact: true }).click({ timeout: 20_000 });

      await expect.poll(() => screenText(page), { timeout: 30_000, intervals: [150], message: 'the notice' }).toContain(NOTICE);
      const shown = await screenText(page);
      await expect.poll(async () => (await page.getByTestId('modal-surface').filter({ visible: true }).count()), { timeout: 20_000, message: 'the dialog closes' }).toBe(0);
      const after = net.filter((n) => n.at >= mark);
      const saves = after.filter((n) => /activities\/bulk/.test(n.url));
      const reloads = after.filter((n) => /therapist-prescription-groups/.test(n.url) && n.method === 'GET');
      console.log(`  after Speichern: ${after.map((n) => `${n.method} ${n.url.split('?')[0]} ${n.status}`).join(' · ')}`);
      expect(saves.map((s) => s.status), 'the save is refused').toEqual(expect.arrayContaining([expect.any(Number)]));
      expect(saves.every((s) => s.status >= 400), 'the server refused the save').toBe(true);
      expect(reloads.length, 'the board is read again after the refusal').toBeGreaterThan(0);
      expect(shown, 'AC2: no English server text').not.toMatch(/Item not found|Validation failed/);
      expect(shown).not.toContain('Die Behandlungen konnten nicht gespeichert werden');
      const a = await api.get(`/appointments/${appt.id}`);
      expect(a.documented, 'the appointment stays undocumented').toBe(false);
      expect((await api.sessions([v.id])).filter((s) => s.date.startsWith(today)), 'nothing saved').toEqual([]);
      console.log(`  case A: notice "${NOTICE}", dialog closed, ${reloads.length} board read(s), save ${saves.map((s) => s.status).join('/')}, appointment ${appt.id} undocumented, 0 sessions`);
    } finally { await close(); }
  });

  test('AC1 case B + AC2 — the patient still has another VO on the board: the save goes through on the moved VO and no notice shows', {
    tag: ['@Therapist', '@MovedVoNotice4062', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const v = VO.moved;
    const appt = await api.book(v, today, taken); booked.push(appt.id);
    console.log(`  booked appointment ${appt.id} ${today} ${appt.slot} on ${v.no}; ${VO.stays.no} stays with user ${JHENQA}`);
    const { page, net, doku, close } = await openCalendar(browser, req);
    try {
      await expect.poll(() => cardText(page, appt.slot, 'B'), { timeout: 120_000, intervals: [2_000] }).not.toBe('');
      await api.setTherapist(v.id, v.owner);
      console.log(`  ${v.no} reassigned to user ${v.owner} with the tab open`);
      await documentFromCard(page, doku, appt.slot, 'B', 'QA #4062 Fall B — Testsitzung, wird gelöscht');
      const mark = Date.now();
      await page.getByRole('button', { name: 'Speichern', exact: true }).click({ timeout: 20_000 });
      await expect.poll(() => net.filter((n) => n.at >= mark && /activities\/bulk/.test(n.url)).length, { timeout: 60_000 }).toBeGreaterThan(0);
      // Watch the screen for 6 s: neither the notice nor a red save message may appear.
      const seen = new Set<string>();
      for (let t = 0; t < 40; t++) { const s = await screenText(page); for (const k of [NOTICE, 'Item not found', 'Validation failed', 'konnten nicht gespeichert werden']) if (s.includes(k)) seen.add(k); await page.waitForTimeout(150); }
      const save = net.filter((n) => n.at >= mark && /activities\/bulk/.test(n.url)).pop()!;
      console.log(`  POST /activities/bulk → ${save.status}; messages seen: ${JSON.stringify([...seen])}`);
      expect(save.status, 'the server accepts').toBeLessThan(300);
      expect([...seen], 'no notice and no red message').toEqual([]);
      let a: any;
      await expect.poll(async () => (a = await api.get(`/appointments/${appt.id}`)).documented, { timeout: 60_000, intervals: [3_000] }).toBe(true);
      const sessions = (await api.sessions([v.id, VO.stays.id])).filter((s) => s.date.startsWith(today));
      created.push(...sessions.map((s) => s.id));
      expect(sessions.map((s) => s.prescription?.id ?? Number(String(s.prescription).split('/').pop())), 'one session, on the moved VO').toEqual([v.id]);
      expect(await api.therapistOf(v.id), 'the VO stays with the other therapist').toBe(v.owner);
      await expect.poll(() => cardText(page, appt.slot, 'B'), { timeout: 60_000, intervals: [2_000], message: 'the card turns "Behandlung"' }).toContain('Behandlung');
      console.log(`  case B: session ${sessions[0].id} on ${v.no} (now user ${v.owner}'s), appointment ${appt.id} documented, card "Behandlung", no message`);
    } finally { await close(); }
  });

  test('AC3 — refused for another reason while the VO is still the therapist\'s (second session the same day): the red message stays, the note stays in the dialog', {
    tag: ['@Therapist', '@MovedVoNotice4062', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(480_000);
    const v = VO.stays;
    // A session today already sits on the VO (documented through the API, as from the list).
    const pre = await api.send('POST', '/activities/bulk', [{ prescription: `/prescriptions/${v.id}`, therapist: `/users/${JHENQA}`, date: `${today}T07:00:00+00:00`, type: 'notes', treatmentType: 'done', notes: 'QA #4062 AC3 erste Sitzung heute — wird gelöscht' }]);
    expect(pre.status, `setup session: ${JSON.stringify(pre.body).slice(0, 200)}`).toBeLessThan(300);
    const first = (await api.sessions([v.id])).filter((s) => s.date.startsWith(today));
    created.push(...first.map((s) => s.id));
    expect(first, 'one session today').toHaveLength(1);
    const appt = await api.book(v, today, taken); booked.push(appt.id);
    console.log(`  session ${first[0].id} today on ${v.no}; booked appointment ${appt.id} ${appt.slot}`);
    const { page, net, doku, close } = await openCalendar(browser, req);
    try {
      const note = 'QA #4062 AC3 Notiz bleibt';
      await documentFromCard(page, doku, appt.slot, 'C', note);
      const mark = Date.now();
      const all: string[] = [];
      page.on('request', (r) => { if (r.url().startsWith(API)) all.push(`${r.method()} ${r.url().slice(API.length).split('?')[0]}`); });
      await page.getByRole('button', { name: 'Speichern', exact: true }).click({ timeout: 20_000 });
      // Case B's session on 96530711-1 makes the existing overlap warning come first; it is not this
      // ticket's subject, so it is acknowledged and the save goes on to the server.
      const anyway = page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
      if (await anyway.waitFor({ timeout: 8_000 }).then(() => true).catch(() => false)) {
        // Only the box toggles; clicking the label text does nothing (#3835). The box sits left of the label.
        const named = page.getByRole('checkbox', { name: /Ich verstehe/ }).filter({ visible: true });
        if (await named.count()) await named.first().click({ timeout: 10_000 });
        else {
          const lb = (await page.getByText(/Ich verstehe, dass sich diese Behandlungen/).filter({ visible: true }).first().boundingBox())!;
          await page.mouse.click(lb.x - 14, lb.y + lb.height / 2);
        }
        await expect(anyway, '"Trotzdem speichern" is enabled once the box is ticked').toBeEnabled({ timeout: 10_000 });
        await anyway.click({ timeout: 10_000 });
        console.log('  overlap warning (from case B\'s session on 96530711-1) acknowledged with "Trotzdem speichern"');
      }
      const sent = await expect.poll(() => net.filter((n) => n.at >= mark && /activities\/bulk/.test(n.url)).length, { timeout: 30_000 }).toBeGreaterThan(0).then(() => true).catch(() => false);
      if (!sent) {
        await page.screenshot({ path: test.info().outputPath('ac3-after-save.png') });
        throw new Error(`no save sent; requests after Speichern: ${JSON.stringify(all)}; screen: ${(await screenText(page)).replace(/\s+/g, ' ').slice(0, 1500)}`);
      }
      let msg = '';
      await expect.poll(async () => { const s = await screenText(page); msg = (s.match(/Nicht gespeichert:[^\n]*|Die Behandlungen konnten nicht gespeichert werden[^\n]*/) ?? [''])[0]; return msg; }, { timeout: 30_000, intervals: [150], message: 'a red save message' }).not.toBe('');
      const save = net.filter((n) => n.at >= mark && /activities\/bulk/.test(n.url)).pop()!;
      console.log(`  POST /activities/bulk → ${save.status}; message "${msg}"`);
      expect(save.status, 'refused as a duplicate').toBe(422);
      expect(await screenText(page), 'not the moved-VO notice').not.toContain(NOTICE);
      await expect(doku.modal(), 'the dialog stays open').toBeVisible();
      await expect(doku.noteField(), 'the typed note stays').toHaveValue(note);
      expect((await api.sessions([v.id])).filter((s) => s.date.startsWith(today)), 'still one session today').toHaveLength(1);
      expect((await api.get(`/appointments/${appt.id}`)).documented).toBe(false);
    } finally { await close(); }
  });
});
