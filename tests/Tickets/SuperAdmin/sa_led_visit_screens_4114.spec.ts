import { test, expect, type Page, type BrowserContext, type APIRequestContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { API_BASE } from '../../../Pages/util/api-token';
import { LedVisitApi, TR } from '../../../Pages/superadmin/sa.led-visit.page';

/**
 * RC 3.17 epic #4114 — the screens: the "Besuch" choice in the documentation dialog (#4097 AC1/AC2), the
 * "Beh. #" column (#4097 AC5), the same-day refusal message (#4115 AC3) and the three amber hints on the
 * billing validation page (#4116 / #4117 / #4118 AC4-6).
 *
 * Fixtures: the PM's patient 6430 (therapist Merve Elbasan) read only — 6430-9 is Completed and missing
 * L-ED (a working T Board row), 6430-8 lists L-ED with nothing documented (not on the board: it waits
 * behind 6430-5 as a follow-up, #4009, so it is reached through the billing page), 6430-7 carries the
 * patient's 2nd and 3rd unit of 2026. Dialog saves on those are answered in the browser (a fake 201 whose
 * body is read). The #4115 message is produced on THROW-AWAY VOs of patient 9597 by a real save the server
 * must refuse; a guard deletes anything that slipped through, and the VOs are soft-deleted afterwards.
 */
const LED_LABEL = 'Erstdiagnostik (L-ED)';
const HINT_4116 = 'Pro Verordnungsfall (gleicher ICD-Code und gleiche Gesellschaft, VO-Ausstellung weniger als 6 Monate auseinander) darf nur eine Erstdiagnostik (L-ED) abgerechnet werden.';
const HINT_4117 = 'Je Kalenderjahr dürfen höchstens 2 Einheiten Diagnostik (L-ED und L-BD zusammen) abgerechnet werden.';
const HINT_4118 = 'Wenn L-ED in den Heilmitteln der VO steht, muss eine L-ED dokumentiert sein, sonst wird sie nicht abgerechnet.';

type H = { ctx: BrowserContext; page: Page; bodies: any[]; close: () => Promise<void> };
async function open(browser: any, api: APIRequestContext, mode: 'fake' | 'real', width = 2000): Promise<H> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width, height: 1200 } });
  const page = await ctx.newPage();
  await new SaveRefreshPage(api, page).seedSession();
  const bodies: any[] = [];
  await ctx.route(`${API_BASE}/**`, async (r) => {
    const q = r.request();
    if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|check-overlap|\/search\b|check-billing|check-creation/.test(q.url())) return r.fallback();
    if (/activities\/bulk/.test(q.url())) {
      const sent = JSON.parse(q.postData() || '[]'); bodies.push(sent);
      if (mode === 'real') return r.fallback();
      return r.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify((Array.isArray(sent) ? sent : []).map((a: any, i: number) => ({ id: 999990 + i, ...a }))) });
    }
    if (/organizer\/bulk/.test(q.url())) return r.fulfill({ status: 200, contentType: 'application/json', body: '{"count":0}' });
    return r.fulfill({ status: 422, contentType: 'application/ld+json', body: JSON.stringify({ violations: [] }) });
  });
  return { ctx, page, bodies, close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1200); await ctx.close(); } };
}
async function billingPage(h: H, voId: number) {
  await h.page.goto(`/billing/validate/${voId}`, { waitUntil: 'commit', timeout: 120_000 });
  await h.page.getByText('Behandlung hinzufügen', { exact: true }).first().waitFor({ timeout: 180_000 });
  await h.page.getByText('Erneut prüfen', { exact: true }).first().waitFor({ timeout: 120_000 });
  await h.page.waitForTimeout(6000); // the page re-runs the checks on open
}
async function addTreatmentDialog(h: H) {
  await h.page.getByText('Behandlung hinzufügen', { exact: true }).first().click();
  const s = h.page.getByTestId('modal-surface').last();
  await s.getByText(/^Notiz/).first().waitFor({ timeout: 30_000 });
  await h.page.waitForTimeout(3000);
  return s;
}
const text = (l: any) => l.innerText().then((t: string) => t.replace(/\n+/g, ' | '));

test.describe('#4114 L-ED epic — screens', () => {
  test('#4097 AC1/AC2 — T Board: Completed 6430-9 keeps "Doku erfassen" and offers only the L-ED visit; 6430-7 offers none', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(500_000);
    const h = await open(browser, request, 'fake', 1440);
    const b = new RunningVosBlock(h.page); const doku = new DokuModalPage(h.page);
    try {
      await b.open('Merve Elbasan', 1440, 1000);
      for (const [vo, expectLed] of [['6430-9', true], ['6430-7', false]] as const) {
        await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 3_000 }).catch(() => {});
        await b.search(vo);
        const i = (await b.rows()).findIndex((r) => r.vo === vo);
        expect(i, `${vo} is a working row on the T Board`).toBeGreaterThanOrEqual(0);
        await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
        await doku.open(); await doku.noteField().waitFor({ timeout: 20_000 }); await h.page.waitForTimeout(3000);
        const t = await text(doku.modal());
        console.log(`  ${vo}: ${t.slice(0, 400)}`);
        if (expectLed) {
          expect(t, '6430-9: the L-ED visit is offered').toContain(LED_LABEL);
          expect(t, '6430-9 (Completed): no treatment — no Heilmittel field').not.toMatch(/Heilmittel suchen|Heilmittel \*/);
          await doku.noteField().fill('QA #4097 AC1 Completed');
          await doku.modal().getByText(LED_LABEL, { exact: true }).click({ timeout: 5_000 }).catch(() => {});
          // 6430-9 carries copayment invoice R526-83 since 28 Oct, so #4302's "Rechnung vorhanden" question comes
          // first; "Bestätigen" lets the (browser-answered) save through.
          await doku.modal().getByRole('button', { name: 'Speichern', exact: true }).click();
          const confirm = h.page.getByText('Rechnung vorhanden', { exact: true }).filter({ visible: true });
          if (await confirm.first().waitFor({ timeout: 8_000 }).then(() => true, () => false)) {
            console.log('  6430-9: "Rechnung vorhanden" asked first (invoice on the VO) → Bestätigen');
            await h.page.getByText('Bestätigen', { exact: true }).filter({ visible: true }).last().click();
          }
          await expect.poll(() => h.bodies.length, { timeout: 30_000 }).toBeGreaterThan(0);
          console.log(`  6430-9 save body (answered in the browser): ${JSON.stringify(h.bodies.at(-1)?.[0] ?? null).slice(0, 300)}`);
          expect(h.bodies.at(-1)?.[0]?.visitKind, 'the entry is sent as an L-ED visit').toBe('l_ed');
          expect(h.bodies.at(-1)?.[0]?.treatment, 'with no Heilmittel').toBeUndefined();
        } else {
          expect(t, '6430-7 (L-ED already on a session): no L-ED visit offered').not.toContain(LED_LABEL);
          await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
          const v = h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true }); if (await v.count()) await v.click();
        }
      }
    } finally { await h.close(); }
  });

  test('#4097 AC2 (PR #4379) — on a VO with two Heilmittel the L-ED visit saves with no Heilmittel; a treatment still needs one', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    // VOs listing L-E30H + L-BD + L-ED + HB-L with no L-ED yet (Merve Elbasan). Saves answered in the browser.
    const BOARD = ['96536436-1', '96530033-1', '96530059-3'];
    const BILLING = { vo: '96530033-1', id: 37318 };
    const save = (m: any) => m.getByRole('button', { name: 'Speichern', exact: true });
    const check = async (h: H, m: any, label: string) => {
      let t = await text(m);
      expect(t, `${label}: L-ED offered`).toContain(LED_LABEL);
      // A treatment entry on a two-Heilmittel VO still asks for the Heilmittel (AC2, last sentence).
      await m.locator('textarea').first().fill(`QA #4097 PR4379 ${label}`);
      await h.page.waitForTimeout(1000);
      t = await text(m);
      const pick = /Heilmittel/.test(t);
      console.log(`  ${label} treatment entry: Heilmittel choice shown ${pick}, Speichern enabled ${await save(m).isEnabled()}`);
      expect(pick, `${label}: a treatment entry shows the Heilmittel choice`).toBe(true);
      expect(await save(m).isEnabled(), `${label}: a treatment entry cannot save without a Heilmittel`).toBe(false);
      // The L-ED visit: no Heilmittel choice, Speichern enabled, sent as a visit with no Heilmittel.
      await m.getByText(LED_LABEL, { exact: true }).click();
      await h.page.waitForTimeout(1500);
      t = await text(m);
      expect(t, `${label}: no Heilmittel choice for the visit`).not.toMatch(/Heilmittel auswählen|Heilmittel suchen|Heilmittel \*/);
      expect(t, `${label}: no "Bitte alle erforderlichen Felder ausfüllen"`).not.toContain('Bitte alle erforderlichen Felder ausfüllen');
      await expect(save(m), `${label}: Speichern enabled for the visit`).toBeEnabled({ timeout: 10_000 });
      const n = h.bodies.length;
      await save(m).click();
      await expect.poll(() => h.bodies.length, { timeout: 30_000 }).toBeGreaterThan(n);
      const sent = h.bodies.at(-1)[0];
      console.log(`  ${label} save body (answered in the browser): ${JSON.stringify(sent).slice(0, 300)}`);
      expect(sent.visitKind).toBe('l_ed');
      expect(sent.treatment, 'no Heilmittel').toBeUndefined();
      expect(sent.treatments ?? [], 'no Heilmittel').toEqual([]);
    };

    // Web T Board (Super Admin on Merve's board).
    let h = await open(browser, request, 'fake', 1440);
    try {
      const b = new RunningVosBlock(h.page); const doku = new DokuModalPage(h.page);
      await b.open('Merve Elbasan', 1440, 1000);
      let done = false;
      for (const vo of BOARD) {
        await b.search(vo);
        const i = (await b.rows()).findIndex((r) => r.vo === vo);
        console.log(`  T Board: ${vo} row ${i}`);
        if (i < 0) continue;
        await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
        await doku.open(); await doku.noteField().waitFor({ timeout: 20_000 }); await h.page.waitForTimeout(3000);
        await check(h, doku.modal(), `T Board ${vo}`);
        done = true; break;
      }
      expect(done, 'one of the fixtures is a working row on the T Board').toBe(true);
    } finally { await h.close(); }

    // Admin "Behandlung hinzufügen" on the billing validation page.
    h = await open(browser, request, 'fake');
    try {
      await billingPage(h, BILLING.id);
      const s = await addTreatmentDialog(h);
      await check(h, s, `billing page ${BILLING.vo}`);
    } finally { await h.close(); }
  });

  test('#4097 AC1/AC2 + #4118 AC4 — billing page of 6430-8: "Besuch" choice in "Behandlung hinzufügen"; the "L-ED dokumentiert" hint', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const h = await open(browser, request, 'fake');
    try {
      await billingPage(h, 36574);
      const page = await text(h.page.locator('body'));
      expect(page, '#4118: the hint text').toContain(HINT_4118);
      expect(page, '#4118: amber, in the Hinweise group').toMatch(/Hinweise/);
      expect(await h.page.getByText('Validierung bestanden', { exact: true }).first().isVisible(), '#4118 AC4: the admin can still validate').toBe(true);
      const s = await addTreatmentDialog(h);
      let t = await text(s);
      console.log(`  6430-8 dialog: ${t.slice(0, 500)}`);
      expect(t, 'AC2: the "Besuch" choice').toMatch(/Besuch[\s|]*Behandlung[\s|]*Erstdiagnostik \(L-ED\)/);
      await s.getByText(LED_LABEL, { exact: true }).click();
      await h.page.waitForTimeout(1500);
      t = await text(s);
      console.log(`  with L-ED chosen: ${t.slice(0, 400)}`);
      expect(t, 'AC2: no Heilmittel choice for a visit').not.toMatch(/Heilmittel suchen|Dauer \(Minuten\)/);
      expect(t, 'AC2: no Doppelbehandlung').not.toMatch(/Doppelbehandlung/);
      expect(t, 'AC2: note, Durchgeführt/Geplant and the refusal stay').toMatch(/Notiz[\s\S]*Durchgeführt[\s\S]*Geplant[\s\S]*verweigert/);
      await s.locator('textarea').first().fill('QA #4097 AC2');
      await s.getByRole('button', { name: 'Speichern', exact: true }).click();
      await expect.poll(() => h.bodies.length, { timeout: 30_000 }).toBeGreaterThan(0);
      console.log(`  save body (answered in the browser): ${JSON.stringify(h.bodies[0][0]).slice(0, 300)}`);
      expect(h.bodies[0][0].visitKind).toBe('l_ed');
    } finally { await h.close(); }
  });

  test('#4117 AC4/AC5 — billing page of 6430-7: the amber "third diagnostic unit" hint naming the earlier units', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(300_000);
    const h = await open(browser, request, 'fake');
    try {
      await billingPage(h, 36573);
      const page = await text(h.page.locator('body'));
      const at = page.indexOf(HINT_4117);
      console.log(`  6430-7: ${at >= 0 ? page.slice(at, at + 400) : '(hint not found)'}`);
      expect(page).toContain(HINT_4117);
      expect(page, 'the note names the 2 Jul L-ED on 6430-5').toContain('Frühere Einheit: L-ED am 02.07.2026 auf VO 6430-5');
      expect(page).toMatch(/Hinweise/);
      expect(await h.page.getByText('Validierung bestanden', { exact: true }).first().isVisible()).toBe(true);
    } finally { await h.close(); }
  });

  test('#4116 AC5/AC6 + #4097 AC5 + #4115 AC3 — throw-away pair: amber repeat hint, "Beh. #" shows "-", the same-day refusal in the dialog', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const api = new LedVisitApi(request);
    const today = new Date().toISOString().slice(0, 10);
    try {
      const earlier = await api.vo('screen earlier', { patient: 9597, issued: '2026-07-02', icd: 190 });
      const later = await api.vo('screen later', { patient: 9597, issued: '2026-10-13', icd: 190 });
      expect((await api.visit(earlier, '2026-07-03')).status).toBe(200);
      expect((await api.visit(later, today)).status).toBe(200);
      expect((await api.treatment(later, '2026-10-20')).status).toBe(200);
      const before = (await api.sessions(later.id)).length;
      const h = await open(browser, request, 'real');
      try {
        await billingPage(h, later.id);
        const page = await text(h.page.locator('body'));
        const at = page.indexOf(HINT_4116);
        console.log(`  ${later.prescriptionId}: ${at >= 0 ? page.slice(at, at + 260) : '(hint not found)'}`);
        expect(page, '#4116: the hint').toContain(HINT_4116);
        expect(page, '#4116 AC6: the note names the earlier VO and its L-ED day').toContain(`L-ED bereits auf VO ${earlier.prescriptionId} am 03.07.2026`);
        // #4097 AC5: the treatment history numbers the treatment 1 and the visit "-".
        const rows = await h.page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && /^\d\d\.\d\d\.\d{4}$/.test((e.textContent || '').trim()))
          .map((e) => { const r = e.getBoundingClientRect(); const row = [...document.querySelectorAll('body *')].filter((x) => x.childElementCount === 0 && Math.abs(x.getBoundingClientRect().y - r.y) < 6 && x.getBoundingClientRect().x < r.x && (x.textContent || '').trim()).map((x) => (x.textContent || '').trim()); return `${(e.textContent || '').trim()} ← ${row.join(' ')}`; }));
        console.log(`  history rows: ${rows.join(' || ')}`);
        const day = today.split('-').reverse().join('.');
        expect(rows.filter((r) => r.startsWith(day)).pop() ?? '', `#4097 AC5: the visit's "Beh. #" is "-"`).toMatch(/(^|\s)-$/);
        expect(rows.filter((r) => r.startsWith('20.10.2026')).pop() ?? '', 'the treatment is number 1').toMatch(/(^|\s)1$/);
        // #4115 AC3: a treatment today through "Behandlung hinzufügen" → refused by the server, message in the dialog.
        const s = await addTreatmentDialog(h);
        const t = await text(s);
        if (/Besuch/.test(t)) await s.getByText('Behandlung', { exact: true }).last().click().catch(() => {});
        await s.locator('textarea').first().fill('QA #4115 AC3 same day');
        const dur = s.getByText('Dauer wählen', { exact: true });
        if (await dur.count()) { await dur.first().click(); await h.page.getByText(/^30( Minuten| min)?$/).last().click({ timeout: 10_000 }).catch(() => {}); }
        await s.getByRole('button', { name: 'Speichern', exact: true }).click();
        const msg = `Eine Behandlung und eine L-ED-Erstdiagnostik dürfen nicht am selben Tag erfolgen. Für diesen Patienten ist am ${day} bereits eine L-ED dokumentiert (VO ${later.prescriptionId}).`;
        await expect.poll(async () => (await text(h.page.locator('body'))).includes(msg), { timeout: 30_000 }).toBe(true);
        console.log(`  #4115 message on screen: "${msg}"`);
        expect(await s.isVisible(), 'the dialog stays open').toBe(true);
      } finally { await h.close(); }
      const after = await api.sessions(later.id);
      const leaked = after.filter((a) => a.date.startsWith(today) && a.visitKind === 'treatment');
      for (const a of leaked) await api.send('DELETE', `/activities/${a.id}`);
      expect(leaked.length, 'LEAK GUARD: the refused treatment was not saved').toBe(0);
      expect(after.length).toBe(before);
    } finally { await api.cleanup(); }
  });

  test('#4115 AC3 — web T Board: an L-ED visit on a treatment day is refused, the message under the patient name, the dialog stays', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const api = new LedVisitApi(request);
    const today = new Date().toISOString().slice(0, 10);
    try {
      // Different ICD codes, so the board shows both (it hides a same-ICD follow-up behind the older VO, #4009).
      const A = await api.vo('board A treatment', { patient: 9597, issued: '2026-10-01', icd: 190, lines: [[TR.LE30H, '10'], [TR.HBL, '10']] });
      const B = await api.vo('board B visit', { patient: 9597, issued: '2026-10-01', icd: 300 });
      expect((await api.treatment(A, today)).status).toBe(200);
      const h = await open(browser, request, 'real', 1440);
      const b = new RunningVosBlock(h.page); const doku = new DokuModalPage(h.page);
      try {
        await b.open('Merve Elbasan', 1440, 1000);
        await b.search(B.prescriptionId);
        const i = (await b.rows()).findIndex((r) => r.vo === B.prescriptionId);
        expect(i, `${B.prescriptionId} is on the board`).toBeGreaterThanOrEqual(0);
        await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
        await doku.open(); await doku.noteField().waitFor({ timeout: 20_000 }); await h.page.waitForTimeout(3000);
        await doku.noteField().fill('QA #4115 AC3 T Board');
        await doku.modal().getByText(LED_LABEL, { exact: true }).click({ timeout: 10_000 });
        await doku.saveButton().click();
        const msg = `Eine L-ED-Erstdiagnostik und eine Behandlung dürfen nicht am selben Tag erfolgen. Für diesen Patienten ist am ${today.split('-').reverse().join('.')} bereits eine Behandlung dokumentiert (VO ${A.prescriptionId}).`;
        await expect.poll(async () => (await doku.modal().innerText().catch(() => '')).includes(msg), { timeout: 45_000 }).toBe(true);
        const t = await doku.modal().innerText();
        const nameAt = t.indexOf('Blanko Zwei FT3642T'); const msgAt = t.indexOf(msg);
        console.log(`  T Board dialog after the refused save: …${t.slice(Math.max(0, nameAt - 10), msgAt + msg.length + 20).replace(/\n+/g, ' | ')}…`);
        expect(nameAt >= 0 && msgAt > nameAt, 'the message sits under the patient name').toBe(true);
        expect(await doku.modal().isVisible(), 'the dialog stays open').toBe(true);
      } finally { await h.close(); }
      const leaked = (await api.sessions(B.id)).length;
      expect(leaked, 'LEAK GUARD: nothing was saved on B').toBe(0);
    } finally { await api.cleanup(); }
  });

  test('#4097 AC1 — the "Besuch" choice in the Admin Board\'s and the VO form\'s treatment history (6430-8)', {
    tag: ['@SuperAdmin', '@LedVisit4114', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(500_000);
    // Admin Board: search 6430-8, the row's Doku icon opens the history, then "Behandlung hinzufügen".
    let h = await open(browser, request, 'fake', 2200);
    try {
      await h.page.goto('/dashboard', { waitUntil: 'commit', timeout: 120_000 });
      const box = h.page.getByPlaceholder(/suchen/i).first(); await box.waitFor({ timeout: 120_000 }); await h.page.waitForTimeout(3000);
      await box.fill('6430-8'); await h.page.keyboard.press('Enter');
      for (let i = 0; i < 8 && !(await h.page.getByText('6430-8', { exact: true }).nth(1).isVisible().catch(() => false)); i++) {
        const r = h.page.getByText('Erneut versuchen', { exact: true }); if (await r.isVisible().catch(() => false)) await r.click();
        await h.page.waitForTimeout(8000);
      }
      const hdr = await h.page.getByText('Doku', { exact: true }).first().boundingBox();
      const cell = await h.page.getByText('6430-8', { exact: true }).last().boundingBox();
      await h.page.mouse.click(hdr!.x + hdr!.width / 2, cell!.y + cell!.height / 2);
      await h.page.getByText('Dokumentation (Behandlungsverlauf)').first().waitFor({ timeout: 60_000 });
      const s = await addTreatmentDialog(h);
      const t = await text(s);
      console.log(`  Admin Board › Doku › Behandlung hinzufügen (6430-8): ${t.slice(0, 260)}`);
      expect(t).toMatch(/Besuch[\s|]*Behandlung[\s|]*Erstdiagnostik \(L-ED\)/);
    } finally { await h.close(); }
    await new Promise((z) => setTimeout(z, 15_000)); // each context logs in; /auth is 5/min
    // VO form: "Weitere Aktionen" (⋯) › Behandlungsverlauf › Behandlung hinzufügen.
    h = await open(browser, request, 'fake', 1600);
    try {
      await h.page.goto('/vo-management/36574/edit', { waitUntil: 'commit', timeout: 120_000 });
      await h.page.getByText('VO bearbeiten [6430-8]', { exact: true }).waitFor({ timeout: 180_000 }); await h.page.waitForTimeout(4000);
      await h.page.getByRole('button', { name: 'Weitere Aktionen' }).click({ timeout: 20_000 });
      await h.page.getByText('Behandlungsverlauf', { exact: true }).last().click({ timeout: 20_000 });
      const s = await addTreatmentDialog(h);
      const t = await text(s);
      console.log(`  VO form › Behandlungsverlauf › Behandlung hinzufügen (6430-8): ${t.slice(0, 260)}`);
      expect(t).toMatch(/Besuch[\s|]*Behandlung[\s|]*Erstdiagnostik \(L-ED\)/);
      expect(h.bodies).toEqual([]);
    } finally { await h.close(); }
  });
});
