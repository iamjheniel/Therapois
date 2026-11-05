import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * PRODUCTION — RC 3.17 #4067, two windows name the right thing. Staging: sa_dialog_names_right_thing_4067.spec.ts.
 * Row 1: the patient form's "Einrichtung bei offenen VOs aktualisieren?" names where the open VOs ARE (each facility
 *   once, comma-separated), singular "1 offene VO".
 * Row 2: the waiting line's "Dokumentation verwerfen?" names patient + VO like the list line, the VO only when the
 *   line reads "Dokumentation", and "+N weitere" for an entry with several.
 *
 * READ-ONLY. Row 1: the facility field is changed on the form and "Änderungen speichern" pressed; the window is READ
 * and left unanswered; every write is answered 418 in the browser and none is tried before an answer. Fixtures picked
 * on 3 Nov 2026: patient 10973 (at facility 209, its open VOs 10973-1/-2 at 143); the two-facility patient is chosen at
 * run time from 8440 / 10750 / 10743, because production data moves (8440-8 was moved to 39 within the hour). Row 2 runs on the web (the confirmation is shared with the tablet, `discardConfirmMessage.ts`) on a
 * therapist's board as the Super Admin (two running rows of one patient, chosen live): the documentation is saved OFFLINE into the local queue, its replay is answered in the
 * browser with the server's own "VO deleted" refusal, so a real "Nicht gespeichert" entry exists and no session is
 * written; the board read is filtered in the browser to drop the VO / its patient. Leak guard: sessions + `updatedAt`.
 */
const VO_DELETED = { '@type': 'ConstraintViolationList', 'hydra:description': 'prescription: controls.activity.vo_deleted', violations: [{ propertyPath: 'prescription', message: 'controls.activity.vo_deleted' }] };
const MSG_TAIL = 'Die dokumentierte Behandlung wird dauerhaft gelöscht.';
// The window counts every VO that is not closed — "Fertig Behandelt" included (measured: 10973-1).
const CLOSED = ['Archiviert', 'Abgerechnet', 'Abgebrochen', 'Abgelaufen', 'Gelöscht'];
// Two RUNNING rows of one patient on a therapist's board, chosen in beforeAll (a waiting follow-up such as 905302-2
// sits behind its running VO (#4009) and is no row of its own, so dropping the running VO leaves no row with a name).
let BOARD_VOS: string[] = []; let PATIENT = ''; let THERAPIST = '';
const pace = () => new Promise((z) => setTimeout(z, 13_000));
const name = (x: any) => String(x?.name ?? '').trim();

let rq: APIRequestContext; let tok = '';
const g = (p: string) => prodGet(rq, tok, p, 'application/json');

async function facilityQuestion(page: Page, patientId: number, current: string, target: string) {
  await page.goto(`/patient-management/${patientId}/edit`, { waitUntil: 'domcontentloaded' });
  await page.getByText(/^Einrichtung \(ER\)/).filter({ visible: true }).first().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(4_000);
  await page.getByText(new RegExp(`^${current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)).filter({ visible: true }).first().click({ timeout: 20_000 });
  await page.waitForTimeout(1_500);
  await page.locator('input:visible').last().fill(target);
  await page.waitForTimeout(3_000);
  await page.getByText(new RegExp(`^${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)).filter({ visible: true }).last().click({ timeout: 20_000 });
  await page.waitForTimeout(1_500);
  await page.getByText('Änderungen speichern', { exact: true }).filter({ visible: true }).last().click({ timeout: 20_000 });
  const title = page.getByText('Einrichtung bei offenen VOs aktualisieren?', { exact: true }).filter({ visible: true }).first();
  await title.waitFor({ timeout: 60_000 });
  const text = await title.evaluate((t) => { let n = t as HTMLElement; while (n.parentElement && !/VOs verschieben/.test(n.innerText)) n = n.parentElement; return n.innerText; });
  return text.replace(/\s+/g, ' ').trim();
}

test.describe('PRODUCTION #4067 the facility-move window and the discard confirmation name the right thing (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  const before: Record<string, string> = {};
  const footprint = async (vo: string) => { const v = (await g(`/prescriptions?prescriptionId[]=${vo}`))[0]; return JSON.stringify([(await prodGet(rq, tok, `/activities?prescription=${v.id}&itemsPerPage=1`)).totalItems, v.updatedAt]); };
  test.beforeAll(async () => {
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    test.setTimeout(600_000);
    // Candidates: patients with two Aktiv VOs of one therapist (newest VOs first); confirmed on that therapist's board.
    const tot = (await prodGet(rq, tok, '/prescriptions?treatmentStatus=Aktiv&itemsPerPage=1')).totalItems;
    const pairs = new Map<string, any[]>();
    for (let pg = Math.ceil(tot / 200); pg > Math.ceil(tot / 200) - 6 && pg > 0; pg--) for (const v of await g(`/prescriptions?treatmentStatus=Aktiv&itemsPerPage=200&page=${pg}`)) {
      const idOf = (x: any) => x?.id ?? String(x?.['@id'] ?? x).split('/').pop();
      const k = `${idOf(v.therapist)}:${idOf(v.patient)}`;
      (pairs.get(k) ?? pairs.set(k, []).get(k)!).push(v);
    }
    const tried = new Set<string>();
    for (const [k, vs] of pairs) {
      if (vs.length < 2 || BOARD_VOS.length) continue;
      const th = k.split(':')[0]; if (tried.has(th) || tried.size >= 15) continue; tried.add(th);
      const board = await g(`/therapist-prescription-groups?therapist=${th}`);
      const grp = ((board.member ?? board)?.[0]?.active ?? []).find((x: any) => (x.prescriptions ?? []).filter((v: any) => v.treatmentStatus === 'Aktiv').length >= 2);
      if (!grp) continue;
      BOARD_VOS = grp.prescriptions.filter((v: any) => v.treatmentStatus === 'Aktiv').slice(0, 2).map((v: any) => v.prescriptionId);
      PATIENT = grp.patientName; THERAPIST = (await g(`/users/${th}`)).fullName;
    }
    expect(BOARD_VOS.length, 'a patient with two running rows on some therapist\'s board').toBe(2);
    console.log(`  row 2 fixture: ${BOARD_VOS.join(' + ')} (one patient), board of therapist ${String(THERAPIST).split(' ')[0][0]}.`);
    for (const vo of BOARD_VOS) before[vo] = await footprint(vo);
  });
  test.afterAll(async () => {
    for (const vo of BOARD_VOS) expect(await footprint(vo), `nothing written to ${vo}`).toBe(before[vo]);
    console.log(`  leak guard: ${BOARD_VOS.join(', ')} unchanged`);
    await rq?.dispose();
  });

  for (const [label, candidates] of [['open VOs at another facility than the patient', [10973]], ['open VOs at two facilities', [8440, 10750, 10743]]] as const) {
    test(`Row 1 — ${label}: the window names where the VOs are`, {
      tag: ['@SuperAdmin', '@DialogTexts4067', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      const two = candidates.length > 1;
      let pat: any, p: any, vos: any[] = [], facs: string[] = [];
      for (const n of candidates) {
        pat = (await g(`/patients?search[patientId]=${n}&itemsPerPage=5`)).find((x: any) => Number(x.patientId) === n);
        p = await g(`/patients/${pat.id}`);
        vos = (await g(`/prescriptions?patient.id=${pat.id}&itemsPerPage=100`)).filter((v: any) => !CLOSED.includes(v.treatmentStatus));
        facs = [...new Set(vos.map((v: any) => name(v.elderlyCareHome)).filter(Boolean))] as string[];
        console.log(`  patient ${n}: own facility id ${p.elderlyCareHome?.id}; open VOs ${vos.map((v: any) => `${v.prescriptionId} ${v.treatmentStatus}@${v.elderlyCareHome?.id}`).join(', ')}`);
        if (two ? facs.length >= 2 : facs.length === 1 && facs[0] !== name(p.elderlyCareHome)) break;
        facs = [];
      }
      const own = name(p.elderlyCareHome);
      test.skip(!facs.length, `no production patient in ${JSON.stringify(candidates)} currently fits this case`);
      // Target: a facility none of them is at.
      const homes = await g('/elderly_care_homes?itemsPerPage=60&order[name]=asc');
      const target = name(homes.find((h: any) => /^[A-Za-zÄÖÜ][\w .\-äöüß]{5,}$/.test(name(h)) && !facs.includes(name(h)) && name(h) !== own && h.active !== false));
      expect(target, 'a target facility').toBeTruthy();
      await pace();
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
      try {
        const text = await facilityQuestion(page, pat.id, own, target);
        const at = text.match(/aktuell bei (.*?)\. Auch zu/)?.[1] ?? '';
        console.log(`  window: "${text.replace(/^.*? hat /, '<patient> hat ')}"`);
        const masked = text.replace(/^.*? hat /, '<patient> hat ');
        expect(masked).toMatch(new RegExp(`hat ${vos.length} offene VO${vos.length === 1 ? '' : 's'}, aktuell bei `));
        if (vos.length === 1) expect(masked, 'singular').not.toContain('1 offene VOs');
        expect(at.split(', ').map((s) => s.trim()).sort(), 'each facility of the open VOs once').toEqual([...facs].sort());
        if (!facs.includes(own)) expect(at, 'not the patient\'s own facility').not.toContain(own);
        expect(masked).toContain(`Auch zu ${target} verschieben?`);
        for (const b of ['VOs unverändert lassen', 'VOs verschieben']) expect(masked).toContain(b);
        expect(unexpected(), 'nothing saved before an answer').toEqual([]);
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    });
  }

  for (const scenario of ['one documentation (patient name, then "Dokumentation")', 'two documentations ("+1 weitere")'] as const) {
    test(`Row 2 — the discard confirmation names patient + VO; ${scenario}`, {
      tag: ['@SuperAdmin', '@DialogTexts4067', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      const multi = scenario.startsWith('two');
      await pace();
      const patient = PATIENT;
      const drop: { vo?: string; patientOf?: string } = {};
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1280, height: 900, allow: /^POST \/activities\/check-overlap$/ });
      await page.route(`${PROD_API}/**`, async (r) => {
        const q = r.request();
        if (q.method() === 'GET' && /therapist-prescription-groups\?/.test(q.url()) && (drop.vo || drop.patientOf)) {
          const res = await r.fetch(); const body = await res.json();
          for (const root of body.member ?? []) for (const k of ['active', 'others']) if (root[k]) {
            root[k] = root[k].filter((x: any) => !drop.patientOf || ![...(x.prescriptions ?? []), ...(x.completed ?? [])].some((p: any) => p.prescriptionId === drop.patientOf));
            for (const x of root[k]) for (const kk of ['prescriptions', 'completed']) if (x[kk]) x[kk] = x[kk].filter((p: any) => p.prescriptionId !== drop.vo);
          }
          return r.fulfill({ response: res, body: JSON.stringify(body) });
        }
        if (q.method() === 'POST' && /\/activities(\/bulk)?$/.test(new URL(q.url()).pathname)) return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify(VO_DELETED) });
        return r.fallback();
      });
      const b = new RunningVosBlock(page); const doku = new DokuModalPage(page);
      const today = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' });
      const vos = multi ? BOARD_VOS : [BOARD_VOS[0]];
      try {
        await page.addInitScript(() => { if (localStorage.getItem('qa4067-cleared')) return; for (const k of Object.keys(localStorage)) if (/REACT_QUERY_OFFLINE_CACHE|dataprovider\/queue/.test(k)) localStorage.removeItem(k); localStorage.setItem('qa4067-cleared', '1'); });
        await b.open(THERAPIST, 1280, 900);
        await b.search(BOARD_VOS[0].split('-')[0]);
        for (const vo of vos) {
          const i = (await b.rows()).findIndex((r) => r.vo === vo);
          expect(i, `${vo} on the board`).toBeGreaterThanOrEqual(0);
          await page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
        }
        await ctx.setOffline(true); await page.waitForTimeout(2_000);
        await doku.open(); await doku.noteField().waitFor({ timeout: 15_000 }); await page.waitForTimeout(3_000);
        if (vos.length > 1) await doku.fillNoteForEveryPatient('qa4067 offline'); else await doku.noteField().fill('qa4067 offline', { timeout: 10_000 });
        await doku.saveButton().click({ timeout: 15_000 });
        await expect(page.getByText(/Änderung(en)? nicht gesendet/).first()).toBeVisible({ timeout: 25_000 });
        await ctx.setOffline(false);

        const confirmText = async (d: { vo?: string; patientOf?: string }) => {
          Object.assign(drop, d);
          await page.addInitScript(() => { for (const k of Object.keys(localStorage)) if (/REACT_QUERY_OFFLINE_CACHE/.test(k)) localStorage.removeItem(k); });
          await b.open(THERAPIST, 1280, 900);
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
          const mask = (s: string) => s.split(patient).join('<patient>');
          return { list: list.replace(/\n+/g, ' | ').replace(/[  ]+/g, ' ').trim(), confirm: box.replace(/\s*\n\s*/g, ' | ').trim(), mask };
        };

        if (multi) {
          const c = await confirmText({ vo: BOARD_VOS[0] });
          console.log(`  two documentations — list: ${c.mask(c.list)}\n    confirm: ${c.mask(c.confirm)}`);
          expect(c.list).toMatch(/\+1 weitere/);
          expect(c.confirm).toContain(`Diese Dokumentation von ${patient} (VO ${BOARD_VOS[0].split('-')[0]}-`);
          expect(c.confirm).toContain('+1 weitere');
          await page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
        } else {
          let c = await confirmText({ vo: BOARD_VOS[0] });
          console.log(`  with patient name — list: ${c.mask(c.list)}\n    confirm: ${c.mask(c.confirm)}`);
          expect(c.list.replace(/ +/g, ' ')).toContain(`${patient} · VO ${BOARD_VOS[0]} · ${today}`);
          expect(c.confirm).toContain('Dokumentation verwerfen?');
          expect(c.confirm).toContain(`Diese Dokumentation von ${patient} (VO ${BOARD_VOS[0]}) wirklich verwerfen? ${MSG_TAIL}`);
          expect(c.confirm).not.toMatch(/weitere/);
          await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
          await page.keyboard.press('Escape'); await page.waitForTimeout(1_000);
          c = await confirmText({ patientOf: BOARD_VOS[0] });
          console.log(`  without patient name — list: ${c.mask(c.list)}\n    confirm: ${c.mask(c.confirm)}`);
          expect(c.list.replace(/ +/g, ' ')).toMatch(new RegExp(`Dokumentation · VO ${BOARD_VOS[0]} · `));
          expect(c.confirm).toContain(`Diese Dokumentation (VO ${BOARD_VOS[0]}) wirklich verwerfen? ${MSG_TAIL}`);
          await page.getByText('Verwerfen', { exact: true }).filter({ visible: true }).last().click({ timeout: 10_000 });
        }
        await expect.poll(async () => /"state":"failed"/.test(await page.evaluate(() => localStorage.getItem('dataprovider/queue/v1') || '')), { timeout: 20_000 }).toBe(false);
        expect(unexpected(), 'no write other than the refused replay').toEqual([]);
      } finally { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1_500); await ctx.close(); }
    });
  }
});
