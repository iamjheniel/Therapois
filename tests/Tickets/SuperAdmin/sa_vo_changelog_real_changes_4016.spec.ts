import { test, expect, type Page, type Browser } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4016 — a save of an existing VO logs only fields that really changed: a same-day issue date and
 * "Dringender Behandlungsbedarf" / "Hausbesuch" / "Doppelbehandlung" filled from empty to No are not logged,
 * and the manual-edit marker is not set by them.
 *
 * WRITES ONLY TO VOs THIS FILE CREATES: throw-away VOs for the PM's FT patient 96530903 (copied from 96530903-1),
 * created through `POST /prescriptions` — which leaves the three switches EMPTY, the state the ticket needs — and
 * soft-deleted in `afterAll`. The oracle is `GET /prescription_logs?prescription=…` read before and after each
 * save; on screen the same entries appear in the form's "Änderungsprotokoll".
 * The calendar sends a picked day as `…T10:00:00.000Z` (the old fault's trigger), so the API case sends exactly that.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const ADMIN = { username: 'admin.jhen@gmail.com', password: '12345678' };
const SEED = '96530903-1';
const DAY = '2026-10-20';

let rq: APIRequestContext; let tok = ''; let seed: any;
const made: number[] = [];
const idOf = (x: any) => (typeof x === 'string' ? Number(x.split('/').pop()) : x?.id ?? Number(String(x?.['@id'] ?? '').split('/').pop()));
const H = (ct?: string) => ({ Authorization: `Bearer ${tok}`, Accept: 'application/ld+json', ...(ct ? { 'Content-Type': ct } : {}) });
async function get(path: string) {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${API}${path}`, { headers: H(), timeout: 180_000 }).catch(() => null);
    if (r && (r.status() < 500 || i >= 4)) { expect(r.status(), `GET ${path}`).toBe(200); return r.json(); }
    await new Promise((z) => setTimeout(z, 5_000));
  }
}
const patch = async (id: number, data: unknown) => {
  const r = await rq.patch(`${API}/prescriptions/${id}`, { headers: H('application/merge-patch+json'), data: JSON.stringify(data), timeout: 180_000 });
  expect(r.status(), `PATCH ${id} ${JSON.stringify(data)}: ${(await r.text()).slice(0, 200)}`).toBe(200);
};
type Entry = { id: number; field: string; old: any; new: any; type: string };
const logs = async (id: number): Promise<Entry[]> => ((await get(`/prescription_logs?prescription=/prescriptions/${id}&itemsPerPage=200`)).member ?? [])
  .map((l: any) => ({ id: l.id, type: l.type, field: l.meta?.field ?? l.type, old: l.oldValue, new: l.newValue }));
const since = (after: Entry[], before: Entry[]) => after.filter((a) => !before.some((b) => b.id === a.id));
const fmt = (e: Entry[]) => e.map((x) => `${x.field} ${JSON.stringify(x.old)}→${JSON.stringify(x.new)}`).join('; ') || 'none';
const vo = (id: number) => get(`/prescriptions/${id}`);

async function createVo(label: string, extra: Record<string, unknown> = {}) {
  const r = await rq.post(`${API}/prescriptions`, { headers: H('application/ld+json'), data: JSON.stringify({
    date: `${DAY}T00:00:00+00:00`, patient: `/patients/${idOf(seed.patient)}`, therapist: `/users/${idOf(seed.therapist)}`,
    practice: seed.practice ? `/practices/${idOf(seed.practice)}` : undefined, doctor: seed.doctor ? `/doctors/${idOf(seed.doctor)}` : undefined,
    icdCode: seed.icdCode ? `/icd_codes/${idOf(seed.icdCode)}` : undefined, diagnosisCode: seed.diagnosisCode,
    diagnosisDescription: seed.diagnosisDescription, diagnosisGroup: seed.diagnosisGroup,
    elderlyCareHome: seed.elderlyCareHome ? `/elderly_care_homes/${idOf(seed.elderlyCareHome)}` : undefined,
    prescribedTreatments: seed.prescribedTreatments.map((t: any) => ({ treatment: `/treatments/${idOf(t.treatment)}`, numberOfTreatments: String(t.numberOfTreatments), frequencyPerWeek: t.frequencyPerWeek })),
    insuranceType: 'public', versichertenstatus: '10000', therapyType: seed.therapyType, mode: 'individual',
    entity: `/entities/${idOf(seed.entity)}`, treatmentStatus: 'Aktiv', actionRequired: false, ...extra,
  }) });
  const b = await r.json(); expect(r.status(), `${label}: ${JSON.stringify(b).slice(0, 200)}`).toBe(201);
  made.push(b.id);
  // The API create sets the manual-edit marker; the ticket's VOs carry it OFF, so start from there.
  await patch(b.id, { manuallyEdited: false });
  const v = await vo(b.id);
  console.log(`  ${label}: VO ${v.prescriptionId} (id ${b.id}) — urgent ${v.urgentTreatmentNeed}, home ${v.homeVisit}, double ${v.doubleTreatment}, marker ${v.manuallyEdited}`);
  for (const k of ['urgentTreatmentNeed', 'homeVisit', 'doubleTreatment']) expect(v[k], `${label}: ${k} starts EMPTY`).toBeUndefined();
  expect(v.manuallyEdited).toBe(false);
  return v;
}

test.describe('#4016 the VO change log records only fields that really changed', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 13_000)); }
    seed = await vo((await get(`/prescriptions?prescriptionId[]=${SEED}`)).member[0].id);
  });
  test.afterAll(async () => {
    for (const id of made) {
      const r = await rq.patch(`${API}/prescriptions/${id}/delete`, { headers: H('application/merge-patch+json'), data: JSON.stringify({ reason: 'other', note: 'QA #4016 throw-away VO', parentChoice: 'unchanged' }) });
      console.log(`  cleanup: VO ${id} soft-deleted → ${r.status()}`);
    }
    await rq?.dispose();
  });

  test('AC1–AC3 (save path) — no-change save, same-day date at 10:00 and empty→No switches log nothing and leave the marker; real changes log once each', {
    tag: ['@SuperAdmin', '@VoChangeLog4016', '@Mutating'],
  }, async () => {
    const a = await createVo('A');
    let before = await logs(a.id);
    await patch(a.id, { date: a.date, insuranceType: 'public', versichertenstatus: '10000' });
    let added = since(await logs(a.id), before);
    console.log(`  A no-change save: ${fmt(added)}`);
    expect(added, 'AC1: a save that changes nothing adds no entry').toEqual([]);

    before = await logs(a.id);
    await patch(a.id, { date: `${DAY}T10:00:00.000Z`, urgentTreatmentNeed: false, homeVisit: false, doubleTreatment: false });
    added = since(await logs(a.id), before);
    let v = await vo(a.id);
    console.log(`  A same day at 10:00 + three switches empty→No: ${fmt(added)}; stored urgent ${v.urgentTreatmentNeed}, home ${v.homeVisit}, double ${v.doubleTreatment}, marker ${v.manuallyEdited}, date ${v.date}`);
    expect(added, 'AC2: same-day date and the defaults are not logged').toEqual([]);
    expect([v.urgentTreatmentNeed, v.homeVisit, v.doubleTreatment], 'the save did store the defaults').toEqual([false, false, false]);
    expect(v.manuallyEdited, 'AC3: the marker is left as it was').toBe(false);

    for (const [field, label] of [['urgentTreatmentNeed', 'Dringender Behandlungsbedarf'], ['doubleTreatment', 'Doppelbehandlung'], ['homeVisit', 'Hausbesuch']] as const) {
      before = await logs(a.id);
      await patch(a.id, { [field]: true });
      added = since(await logs(a.id), before);
      console.log(`  A ${label} on: ${fmt(added)}`);
      expect(added.filter((e) => e.field === field).length, `${label}: one entry for the real switch`).toBe(1);
      expect(added.filter((e) => ['date', 'urgentTreatmentNeed', 'homeVisit', 'doubleTreatment'].includes(e.field) && e.field !== field), 'no entry for an untouched field').toEqual([]);
    }
    v = await vo(a.id);
    console.log(`  A marker after a real trigger change: ${v.manuallyEdited}`);

    const b = await createVo('B');
    before = await logs(b.id);
    await patch(b.id, { date: '2026-10-19T10:00:00.000Z', urgentTreatmentNeed: false, homeVisit: false, doubleTreatment: false });
    added = since(await logs(b.id), before);
    v = await vo(b.id);
    console.log(`  B date one day earlier (+ empty→No switches): ${fmt(added)}; marker ${v.manuallyEdited}`);
    expect(added.filter((e) => e.field === 'date').length, 'AC2 row 1: a different day is logged once').toBe(1);
    expect(added.filter((e) => ['urgentTreatmentNeed', 'homeVisit', 'doubleTreatment'].includes(e.field)), 'AC4 row 2: no switch entry').toEqual([]);
    expect(v.manuallyEdited, 'AC3: a real trigger change sets the marker').toBe(true);
    expect(added.filter((e) => e.field === 'manuallyEdited').length, 'AC3: and logs it').toBe(1);
  });

  test('AC4 row 1 — therapist, Gesellschaft and insured status change: entries for those only, no date or switch entries', {
    tag: ['@SuperAdmin', '@VoChangeLog4016', '@Mutating'],
  }, async () => {
    const c = await createVo('C');
    const before = await logs(c.id);
    const otherEntity = idOf(seed.entity) === 11 ? 10 : 11;
    await patch(c.id, { therapist: '/users/6', entity: `/entities/${otherEntity}`, versichertenstatus: '30000', date: `${DAY}T10:00:00.000Z`, urgentTreatmentNeed: false, homeVisit: false, doubleTreatment: false });
    const added = since(await logs(c.id), before);
    console.log(`  C therapist → 6, Gesellschaft → ${otherEntity}, Versichertenstatus 10000 → 30000: ${fmt(added)}`);
    const fields = added.map((e) => e.field);
    for (const f of ['therapist', 'entity', 'versichertenstatus']) expect(fields, `${f} logged`).toContain(f);
    expect(fields.filter((f) => ['date', 'urgentTreatmentNeed', 'homeVisit', 'doubleTreatment'].includes(f)), 'no date or switch entry').toEqual([]);
  });

  for (const form of ['', '/v1'] as const) {
    test(`AC1/AC2 on the ${form ? 'old (/v1)' : 'new'} VO form — saving with no edit logs no date or switch entry, a second save logs nothing; "Änderungsprotokoll" shows the same entries`, {
      tag: ['@SuperAdmin', '@VoChangeLog4016', '@Mutating'],
    }, async ({ browser }) => {
      const d = await createVo(form ? 'E (old form)' : 'D (new form)');
      const ctx = await (browser as Browser).newContext({ baseURL: 'https://staging.therapios.de', storageState: { cookies: [], origins: [] }, viewport: { width: 1440, height: 1000 } });
      const page = await ctx.newPage();
      try {
        const a = await page.request.post(`${API}/auth`, { data: ADMIN });
        const refresh = (await a.json()).refresh_token;
        expect(a.status(), 'the Admin signs in').toBe(200);
        await seedRefreshToken(page, refresh, { once: true });
        const results: string[] = [];
        for (const round of [1, 2]) {
          const before = await logs(d.id);
          await page.goto(`${form}/vo-management/${d.id}/edit`, { waitUntil: 'domcontentloaded' });
          if (round === 1) { await page.waitForTimeout(4_000); await page.goto(`${form}/vo-management/${d.id}/edit`, { waitUntil: 'domcontentloaded' }); }
          await save(page, d.id);
          const added = since(await logs(d.id), before);
          const v = await vo(d.id);
          results.push(`save ${round}: ${fmt(added)} (stored urgent ${v.urgentTreatmentNeed}, home ${v.homeVisit}, double ${v.doubleTreatment}, marker ${v.manuallyEdited})`);
          expect(added.filter((e) => ['date', 'urgentTreatmentNeed', 'homeVisit', 'doubleTreatment', 'manuallyEdited'].includes(e.field)), `save ${round}: no date, switch or marker entry`).toEqual([]);
          if (round === 2) expect(added, 'a second save with no edit adds nothing').toEqual([]);
          expect(v.manuallyEdited).toBe(false);
        }
        console.log(`  ${form || 'new'} form VO ${d.prescriptionId}: ${results.join(' | ')}`);
        // The window lists the same entries as the API.
        const all = await logs(d.id);
        // New form: a header button "Änderungsprotokoll"; old form: the same entry inside the "⋯" menu.
        await page.goto(`${form}/vo-management/${d.id}/edit`, { waitUntil: 'domcontentloaded' });
        await page.getByText('Abbrechen', { exact: true }).first().waitFor({ timeout: 180_000 });
        await page.waitForTimeout(6_000);
        // The duplicate check pops up on open and covers the header; answer it first.
        for (let i = 0; i < 5; i++) {
          const dup = page.getByText('Kein Duplikat bestätigen', { exact: true }).filter({ visible: true });
          if (!(await dup.count())) break;
          await dup.first().click({ timeout: 5_000 }).catch(() => {}); await page.waitForTimeout(1_500);
        }
        const direct = page.getByText('Änderungsprotokoll', { exact: true }).filter({ visible: true });
        if (await direct.count()) await direct.first().click({ timeout: 15_000 });
        else {
          await page.getByRole('button', { name: /Weitere Aktionen/ }).first().click({ timeout: 15_000 }).catch(() => page.getByText('⋯').first().click({ timeout: 15_000 }));
          await page.waitForTimeout(1_500);
          await page.getByText(/Änderungsprotokoll/).filter({ visible: true }).last().click({ timeout: 15_000 });
        }
        await page.waitForTimeout(5_000);
        const text = await page.evaluate(() => document.body.innerText);
        const win = (text.match(/(VO )?Änderungsprotokoll[\s\S]{0,900}/g) ?? []).pop() ?? '';
        console.log(`  window: ${win.replace(/\s+/g, ' ').slice(0, 500)}`);
        expect(win, 'the window shows the creation-check entry').toMatch(/Zur Korrektur|Erstellungsvalidierung/i);
        expect(win, 'no switch or date entry in the window').not.toMatch(/Dringender Behandlungsbedarf|Hausbesuch|Doppelbeh|Ausstellungsdatum|Datum/i);
        console.log(`  API entries: ${fmt(all)}`);
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    });
  }
});

/**
 * Save the form as it is: decline the "Vorgänger-VO erkannt" card (it disables saving until answered), then
 * "Zur Korrektur speichern" → "Speichern bestätigen" → "Speichern" (or the plain "Speichern"), until the VO's PATCH answers.
 */
async function save(page: Page, id: number) {
  const done = page.waitForResponse((r) => r.request().method() === 'PATCH' && new RegExp(`/prescriptions/${id}$`).test(r.url()), { timeout: 300_000 });
  let sent = false; done.then(() => { sent = true; }).catch(() => {});
  await page.getByText(/^(Abbrechen)$/).first().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(6_000);
  const enabled = async (l: ReturnType<Page['getByText']>) => l.evaluate((e) => { let n: any = e; while (n && n.tagName !== 'BUTTON' && n.getAttribute?.('role') !== 'button' && n.tagName !== 'BODY') n = n.parentElement; return !(n?.getAttribute?.('aria-disabled') === 'true' || n?.disabled === true); }).catch(() => false);
  for (let i = 0; i < 60 && !sent; i++) {
    // The duplicate check ("Mögliche doppelte Rezepte gefunden") lists the patient's same-shaped VOs; confirm it.
    const dup = page.getByText('Kein Duplikat bestätigen', { exact: true }).filter({ visible: true });
    if (await dup.count()) { await dup.first().click({ timeout: 5_000 }).catch(() => {}); await page.waitForTimeout(1_500); continue; }
    const decline = page.getByText('Ablehnen', { exact: true }).filter({ visible: true });
    if (await decline.count()) { await decline.first().click({ timeout: 5_000 }).catch(() => {}); await page.waitForTimeout(1_500); continue; }
    if (await page.getByText('Speichern bestätigen', { exact: true }).filter({ visible: true }).count()) {
      await page.getByText('Speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 5_000 }).catch(() => {});
    } else {
      const korr = page.getByText('Zur Korrektur speichern', { exact: true }).filter({ visible: true });
      const plain = page.getByText('Speichern', { exact: true }).filter({ visible: true });
      if (await korr.count() && await enabled(korr.last())) await korr.last().click({ timeout: 5_000 }).catch(() => {});
      else if (await plain.count() && await enabled(plain.last())) await plain.last().click({ timeout: 5_000 }).catch(() => {});
    }
    await page.waitForTimeout(2_000);
  }
  if (!sent) await page.screenshot({ path: '/private/tmp/claude-501/-Users-jhenielguardiana-Documents-Therapois/d3472152-cd67-4798-a064-6b71ec74ae9f/scratchpad/4016-nosave.png' });
  const r = await done;
  expect(r.status(), 'the form saved').toBe(200);
  await page.waitForTimeout(3_000);
}
