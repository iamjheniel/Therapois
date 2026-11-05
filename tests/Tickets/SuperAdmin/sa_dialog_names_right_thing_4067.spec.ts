import { test, expect, type Page, type APIRequestContext, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest } from '@playwright/test';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4067 — two windows name the right thing.
 * Row 1: the patient form's "Einrichtung bei offenen VOs aktualisieren?" names the facility where the open VOs
 *   ARE (each, comma-separated), with the singular "1 offene VO".
 * Row 2: the waiting line's discard confirmation ("Dokumentation verwerfen?") names patient and VO like the list
 *   line, only the VO when the line reads "Dokumentation", and "+N weitere" for an entry with several.
 *
 * Row 1 writes nothing to the patient: the window's buttons are answered 422 in the browser. Its two-facility
 * case needs a second open VO at another facility; no patient holds one now (the PM moved 117008), so ONE
 * throw-away VO for patient 117013 is created at "Alpenland Marzahn" and soft-deleted in `afterAll`.
 * Row 2 runs on the web, which shares the confirmation with the tablet (`discardConfirmMessage.ts`), using
 * #3959's harness: every write answered in the browser, the documentation queued offline, its replay refused
 * with the server's own "VO deleted" answer — a real "Nicht gespeichert" entry, no session and no VO deleted.
 */

const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const VO_DELETED = { '@type': 'ConstraintViolationList', 'hydra:description': 'prescription: controls.activity.vo_deleted', violations: [{ propertyPath: 'prescription', message: 'controls.activity.vo_deleted' }] };
const MSG_TAIL = 'Die dokumentierte Behandlung wird dauerhaft gelöscht.';

let rq: APIRequestContext; let tok = '';
const H = (ct?: string) => ({ Authorization: `Bearer ${tok}`, Accept: 'application/ld+json', ...(ct ? { 'Content-Type': ct } : {}) });
const made: number[] = [];
const idOf = (x: any) => (typeof x === 'string' ? Number(x.split('/').pop()) : x?.id ?? Number(String(x?.['@id'] ?? '').split('/').pop()));
const get = async (p: string) => { const r = await rq.get(`${API_BASE}${p}`, { headers: H(), timeout: 120_000 }); expect(r.status(), p).toBe(200); return r.json(); };

/** Patient form → change "Einrichtung (ER)" → "Änderungen speichern" → the window's text. Nothing saved. */
async function facilityQuestion(page: Page, patientId: number, current: string, newFacility: RegExp) {
  const writes: string[] = [];
  await page.route(/api\.staging\.therapios\.de\/(patients|prescriptions)\//, (r) => {
    const m = r.request().method();
    if (['PATCH', 'PUT', 'POST', 'DELETE'].includes(m) && !/\/search\b|duplicate-check|insurance-number-check/.test(r.request().url())) {
      writes.push(`${m} ${new URL(r.request().url()).pathname}`);
      return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ 'hydra:description': 'QA: intercepted', violations: [] }) });
    }
    return r.fallback();
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/patient-management/${patientId}/edit`, { waitUntil: 'domcontentloaded' });
  const label = page.getByText(/^Einrichtung \(ER\)/).filter({ visible: true }).first();
  await label.waitFor({ timeout: 180_000 });
  await page.waitForTimeout(4_000);
  // The field is a search dialog: open it by the field under the label, type, pick the option.
  // The field shows the patient's facility ("Haus am Zernsee Werder (E9)"); the first such text is the field.
  await page.getByText(new RegExp(`^${current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)).filter({ visible: true }).first().click({ timeout: 20_000 });
  await page.waitForTimeout(1_500);
  await page.locator('input:visible').last().fill(newFacility.source.replace(/\\/g, '').replace(/[\^$]/g, '').split(' ')[0]);
  await page.waitForTimeout(3_000);
  await page.getByText(newFacility).filter({ visible: true }).last().click({ timeout: 20_000 });
  await page.waitForTimeout(1_500);
  await page.getByText('Änderungen speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 20_000 });
  const title = page.getByText('Einrichtung bei offenen VOs aktualisieren?', { exact: true }).filter({ visible: true }).first();
  await title.waitFor({ timeout: 60_000 });
  const text = await title.evaluate((t) => { let n = t as HTMLElement; while (n.parentElement && !/VOs verschieben/.test(n.innerText)) n = n.parentElement; return n.innerText; });
  const buttons = ['VOs unverändert lassen', 'VOs verschieben'].filter(Boolean);
  return { text: text.replace(/\s+/g, ' ').trim(), writes, buttons };
}

test.describe('#4067 the facility-move window and the discard confirmation name the right thing', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API_BASE}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 13_000)); }
  });
  test.afterAll(async () => {
    for (const id of made) {
      const r = await rq.patch(`${API_BASE}/prescriptions/${id}/delete`, { headers: H('application/merge-patch+json'), data: JSON.stringify({ reason: 'other', note: 'QA #4067 throw-away VO', parentChoice: 'unchanged' }) });
      console.log(`  cleanup: VO ${id} soft-deleted → ${r.status()}`);
    }
    await rq?.dispose();
  });

  test('Row 1, one open VO — names the VO\'s facility (not the patient\'s), singular "1 offene VO"; the question is unchanged; nothing saved', {
    tag: ['@SuperAdmin', '@DialogTexts4067', '@ReadOnly'],
  }, async ({ page }) => {
    const p = await get('/patients/9846'); // 117011 "Vorab D FT3981P16"
    const vos = (await get('/prescriptions?patient.id=9846&itemsPerPage=50')).member.filter((v: any) => !['Archiviert', 'Abgebrochen', 'Fertig Behandelt', 'Abgelaufen', 'Abgerechnet'].includes(v.treatmentStatus));
    const vosFac = [...new Set(vos.map((v: any) => v.elderlyCareHome?.name?.trim()))];
    console.log(`  patient at "${p.elderlyCareHome?.name}", open VOs ${vos.map((v: any) => v.prescriptionId)} at ${JSON.stringify(vosFac)}`);
    expect(vosFac.length).toBe(1);
    expect(vosFac[0], 'fixture: the VO is elsewhere than the patient').not.toBe(p.elderlyCareHome?.name?.trim());
    const q = await facilityQuestion(page, 9846, p.elderlyCareHome.name.trim(), /^Alpenland Marzahn/);
    console.log(`  window: ${q.text}\n  writes answered in the browser: ${JSON.stringify(q.writes)}`);
    expect(q.text).toContain(`Vorab D FT3981P16 hat 1 offene VO, aktuell bei ${vosFac[0]}`);
    expect(q.text, 'singular').not.toContain('1 offene VOs');
    expect(q.text, 'not the patient\'s own facility').not.toContain(`aktuell bei ${p.elderlyCareHome?.name?.trim()}`);
    expect(q.text).toContain('Auch zu Alpenland Marzahn verschieben?');
    expect(q.text).toContain('VOs unverändert lassen');
    expect(q.text).toContain('VOs verschieben');
    expect(q.writes, 'nothing reached the server before an answer').toEqual([]);
  });

  test('Row 1, open VOs at two facilities — names each, comma-separated, plural count', {
    tag: ['@SuperAdmin', '@DialogTexts4067', '@Mutating'],
  }, async ({ page }) => {
    // Patient 117013 (id 9848): two open VOs at "Praxis Flow Test Praxis 2 (PM)"; add one at "Alpenland Marzahn".
    const seed = await get(`/prescriptions/${(await get('/prescriptions?prescriptionId[]=117013-1')).member[0].id}`);
    const alpen = (await get('/elderly_care_homes?search[name]=Alpenland%20Marzahn&itemsPerPage=5')).member[0];
    const r = await rq.post(`${API_BASE}/prescriptions`, { headers: H('application/ld+json'), data: JSON.stringify({
      date: seed.date, patient: '/patients/9848', therapist: `/users/${idOf(seed.therapist)}`, practice: seed.practice ? `/practices/${idOf(seed.practice)}` : undefined,
      doctor: seed.doctor ? `/doctors/${idOf(seed.doctor)}` : undefined, icdCode: seed.icdCode ? `/icd_codes/${idOf(seed.icdCode)}` : undefined,
      diagnosisCode: seed.diagnosisCode, diagnosisGroup: seed.diagnosisGroup,
      prescribedTreatments: seed.prescribedTreatments.map((t: any) => ({ treatment: `/treatments/${idOf(t.treatment)}`, numberOfTreatments: String(t.numberOfTreatments), frequencyPerWeek: t.frequencyPerWeek })),
      insuranceType: seed.insuranceType, versichertenstatus: seed.versichertenstatus ?? '10000', therapyType: seed.therapyType, mode: 'individual',
      entity: `/entities/${idOf(seed.entity)}`, elderlyCareHome: `/elderly_care_homes/${alpen.id}`, treatmentStatus: 'Aktiv', actionRequired: false,
    }) });
    const b = await r.json(); expect(r.status(), JSON.stringify(b).slice(0, 200)).toBe(201); made.push(b.id);
    const vos = (await get('/prescriptions?patient.id=9848&itemsPerPage=50')).member.filter((v: any) => v.treatmentStatus === 'Aktiv');
    const facs = [...new Set(vos.map((v: any) => v.elderlyCareHome?.name?.trim()))];
    console.log(`  117013 open VOs ${vos.map((v: any) => `${v.prescriptionId}@${v.elderlyCareHome?.name}`).join(', ')}`);
    expect(facs.length).toBe(2);
    const q = await facilityQuestion(page, 9848, (await get('/patients/9848')).elderlyCareHome.name.trim(), /^Haus am Zernsee Werder/);
    console.log(`  window: ${q.text}\n  writes answered in the browser: ${JSON.stringify(q.writes)}`);
    expect(q.text).toMatch(new RegExp(`hat ${vos.length} offene VOs, aktuell bei `));
    for (const f of facs) expect(q.text, `names ${f}`).toContain(f as string);
    const at = q.text.match(/aktuell bei (.*?)\. Auch zu/)?.[1] ?? '';
    console.log(`  facilities named: "${at}"`);
    expect(at.split(', ').map((s) => s.trim()).sort(), 'each facility once, comma-separated').toEqual((facs as string[]).sort());
    expect(q.text).toContain('Auch zu Haus am Zernsee Werder verschieben?');
  });

  // One offline save per browser context: a second offline save in the same tab is refused by the form.
  for (const scenario of ['two documentations ("+1 weitere")', 'one documentation (patient name, then "Dokumentation")'] as const) {
  test(`Row 2 — the discard confirmation names patient + VO; ${scenario}`, {
    tag: ['@SuperAdmin', '@DialogTexts4067', '@ReadOnly'],
  }, async ({ browser }) => {
    const multi = scenario.startsWith('two');
    const drop: { vo?: string; patientOf?: string } = {};
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await new SaveRefreshPage(rq, page).seedSession();
    const writes: string[] = [];
    await ctx.route(`${API_BASE}/**`, async (r) => {
      const q = r.request();
      if (q.method() === 'GET' && /therapist-prescription-groups\?/.test(q.url()) && (drop.vo || drop.patientOf)) {
        const res = await r.fetch(); const body = await res.json();
        for (const root of body.member ?? []) for (const k of ['active', 'others']) if (root[k]) {
          root[k] = root[k].filter((g: any) => !drop.patientOf || ![...(g.prescriptions ?? []), ...(g.completed ?? [])].some((p: any) => p.prescriptionId === drop.patientOf));
          for (const g of root[k]) for (const kk of ['prescriptions', 'completed']) if (g[kk]) g[kk] = g[kk].filter((p: any) => p.prescriptionId !== drop.vo);
        }
        return r.fulfill({ response: res, body: JSON.stringify(body) });
      }
      if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|check-overlap|\/search\b/.test(q.url())) return r.fallback();
      writes.push(`${q.method()} ${new URL(q.url()).pathname}`);
      if (/\/activities/.test(q.url())) return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify(VO_DELETED) });
      return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ 'hydra:description': 'QA: intercepted', violations: [] }) });
    });
    const b = new RunningVosBlock(page);
    const doku = new DokuModalPage(page);
    const today = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' });

    const queue = async (vos: string[]) => {
      drop.vo = undefined; drop.patientOf = undefined;
      // Init scripts run on EVERY later navigation too, so clear the queue once per round (a token marks it).
      await page.addInitScript((token) => {
        if (localStorage.getItem('qa4067-round') === token) return;
        for (const k of Object.keys(localStorage)) if (/REACT_QUERY_OFFLINE_CACHE|dataprovider\/queue/.test(k)) localStorage.removeItem(k);
        localStorage.setItem('qa4067-round', token);
      }, `${vos.join('+')}-${Date.now()}`);
      await b.open('Karsten Jahns', 1280, 900);
      await b.search('1966-3');
      for (const vo of vos) {
        const i = (await b.rows()).findIndex((r) => r.vo === vo);
        expect(i, `${vo} is on the board`).toBeGreaterThanOrEqual(0);
        await page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
      }
      await ctx.setOffline(true); await page.waitForTimeout(2_000);
      await doku.open(); await doku.noteField().waitFor({ timeout: 15_000 }); await page.waitForTimeout(3_000);
      // Several entries open collapsed: expand each, then fill every note.
      if (vos.length > 1) await doku.fillNoteForEveryPatient('ft4067 offline');
      else await doku.noteField().fill('ft4067 offline', { timeout: 10_000 });
      await doku.saveButton().click({ timeout: 15_000 });
      await page.getByText(/Änderung(en)? nicht gesendet/).first().waitFor({ timeout: 20_000 }).catch(async () => {
        await page.screenshot({ path: '/private/tmp/claude-501/-Users-jhenielguardiana-Documents-Therapois/d3472152-cd67-4798-a064-6b71ec74ae9f/scratchpad/4067-save.png' });
      });
      await expect(page.getByText(/Änderung(en)? nicht gesendet/).first()).toBeVisible({ timeout: 5_000 });
      const q = JSON.parse(await page.evaluate(() => localStorage.getItem('dataprovider/queue/v1') || '{}'));
      console.log(`  queued: ${JSON.stringify(q.entries?.map((e: any) => ({ meta: e.meta, state: e.state })))}`);
      await ctx.setOffline(false);
    };
    /** Reload with the given drop, wait for the replay to fail, open "Warteschlange", press "Verwerfen" on the entry. */
    const confirmText = async (d: { vo?: string; patientOf?: string }) => {
      Object.assign(drop, d);
      await page.addInitScript(() => { for (const k of Object.keys(localStorage)) if (/REACT_QUERY_OFFLINE_CACHE/.test(k)) localStorage.removeItem(k); });
      await b.open('Karsten Jahns', 1280, 900);
      await expect.poll(async () => /"state":"failed"/.test(await page.evaluate(() => localStorage.getItem('dataprovider/queue/v1') || '')), { timeout: 120_000 }).toBe(true);
      await page.getByRole('button', { name: /Warteschlange/i }).first().click({ timeout: 20_000 });
      const panel = page.locator('[role="dialog"]').last();
      await expect(panel).toContainText(/NICHT GESPEICHERT/i, { timeout: 30_000 });
      await page.waitForTimeout(1_500);
      const list = (await panel.innerText()).match(/NICHT GESPEICHERT \(\d+\)\n([\s\S]*?)(\nAlle Änderungen|$)/i)?.[1] ?? '';
      await panel.getByText('Verwerfen', { exact: true }).first().click({ timeout: 15_000 });
      const title = page.getByText('Dokumentation verwerfen?', { exact: true }).filter({ visible: true }).last();
      await title.waitFor({ timeout: 15_000 });
      const box = await title.evaluate((t) => { let n = t as HTMLElement; while (n.parentElement && !/Abbrechen/.test(n.innerText)) n = n.parentElement; return n.innerText; });
      return { list: list.replace(/\n+/g, ' | ').replace(/[ \u00a0]+/g, ' ').trim(), confirm: box.replace(/\s*\n\s*/g, ' | ').trim() };
    };

    try {
      let c: { list: string; confirm: string };
      if (multi) {
      // One save documenting two VOs of the patient → one entry with "+1 weitere".
      await queue(['1966-32', '1966-35']);
      c = await confirmText({ vo: '1966-32' });
      console.log(`  two documentations — list: ${c.list}\n    confirm: ${c.confirm}`);
      expect(c.list).toMatch(/\+1 weitere/);
      expect(c.confirm).toMatch(/Diese Dokumentation von Konstantin Adam \(VO 1966-3[25]\) wirklich verwerfen\?/);
      expect(c.confirm).toContain('+1 weitere');
      await page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await page.waitForTimeout(2_000);
      await page.keyboard.press('Escape'); await page.waitForTimeout(1_000);
      } else {
      // 1) one documentation on 1966-32; 1966-32 gone from the board, the patient keeps 1966-35 → line names the patient.
      await queue(['1966-32']);
      c = await confirmText({ vo: '1966-32' });
      console.log(`  with patient name — list: ${c.list}\n    confirm: ${c.confirm}`);
      expect(c.list).toContain(`Konstantin Adam · VO 1966-32 · ${today}`);
      expect(c.confirm).toContain('Dokumentation verwerfen?');
      expect(c.confirm).toContain(`Diese Dokumentation von Konstantin Adam (VO 1966-32) wirklich verwerfen? ${MSG_TAIL}`);
      expect(c.confirm).not.toMatch(/weitere/);
      await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await page.keyboard.press('Escape'); await page.waitForTimeout(1_000);

      // 2) the same entry with the whole patient gone → the line reads "Dokumentation" → VO only.
      c = await confirmText({ patientOf: '1966-32' });
      console.log(`  without patient name — list: ${c.list}\n    confirm: ${c.confirm}`);
      expect(c.list).toMatch(/Dokumentation · VO 1966-32 · /);
      expect(c.confirm).toContain(`Diese Dokumentation (VO 1966-32) wirklich verwerfen? ${MSG_TAIL}`);
      // Confirm the discard: the entry goes, nothing is sent (the queue is local).
      await page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
      await expect.poll(async () => /"state":"failed"/.test(await page.evaluate(() => localStorage.getItem('dataprovider/queue/v1') || '')), { timeout: 20_000 }).toBe(false);
      await page.keyboard.press('Escape'); await page.waitForTimeout(1_000);
      }

      console.log(`  writes answered in the browser: ${JSON.stringify([...new Set(writes)])}`);
      expect(writes.every((w) => /\/activities|organizer/.test(w)), `only the refused replays: ${writes}`).toBe(true);
    } finally { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1_500); await ctx.close(); }
  });
  }
});
