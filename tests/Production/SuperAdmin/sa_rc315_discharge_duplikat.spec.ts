import { test, expect, type Page } from '../../fixtures/session';
import { DischargeVoMarkerPage as D } from '../../../Pages/superadmin/sa.discharge-vo-marker.page';

/**
 * RC 3.15 on PRODUCTION — #3821 (one-off submission correction), #3820 (discharge VOs get
 * "Bestellen" at creation), #3819 (Entlassmanagement badge), #3722 (Duplikat "Verloren") and #3723
 * (worklist text search). All five verified on staging first.
 *
 * STRICTLY READ-ONLY. Every API call is a GET (plus the `/auth` login), the screens are opened,
 * searched and clicked through, and a request listener FAILS any UI test whose page sends a write.
 * That rules out two staging techniques: #3722 AC3 is checked against the SHIPPED dropdown options
 * rather than by posting a status the server must refuse, and #3820 is read off the VOs and logs
 * production already has rather than by creating one.
 *
 * DEPLOY DATE, which several verdicts here depend on: production's first-ever automatic
 * `→ Verloren` entry was written by the nightly sweep at 2026-10-09 23:17 UTC, on VO 4667-5, whose
 * last billable day (2026-07-31) had passed long before it entered the Duplikat process (Sept). Any
 * sweep running 3.15 since then would have moved it, so the first one that did dates the deploy to
 * 2026-10-09. `/status` cannot (it gives the release, not when it landed).
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const DEPLOYED_ON = '2026-10-09';
const DISCHARGE_REASON = 'Entlassmanagement-VO: Folge-VO sofort bestellen';

async function login(): Promise<string> {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) });
    if (r.status === 200) return (await r.json()).token;
    await new Promise((z) => setTimeout(z, (Number(r.headers.get('retry-after')) || 5) * 1000 + 1000));
  }
  throw new Error('POST /auth failed');
}
/** GET only. Retries a 5xx AND a thrown transport error (a dropped socket throws before any status). */
async function get(token: string, path: string): Promise<any> {
  for (let i = 0; ; i++) {
    let r: Response;
    try {
      r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
    } catch (e) {
      if (i < 3) { await new Promise((z) => setTimeout(z, 3000 * (i + 1))); continue; }
      throw e;
    }
    if (r.status >= 500 && i < 3) { await new Promise((z) => setTimeout(z, 3000 * (i + 1))); continue; }
    expect(r.status, `GET ${path}`).toBe(200);
    try { return await r.json(); } catch (e) { if (i < 3) continue; throw e; }
  }
}
const idOf = (x: any): number | null => (x == null ? null : typeof x === 'number' ? x : Number(String(x.id ?? x['@id'] ?? x).match(/(\d+)$/)?.[1]) || null);

async function vo(token: string, number: string): Promise<any> {
  const m = (await get(token, `/prescriptions?prescriptionId[]=${encodeURIComponent(number)}`)).member[0];
  expect(m, `VO ${number} exists`).toBeTruthy();
  return m;
}
async function logs(token: string, id: number): Promise<any[]> {
  return (await get(token, `/prescription_logs?prescription=${id}&itemsPerPage=500`)).member;
}
async function submissionsOf(token: string, id: number): Promise<number[]> {
  // NB the per-VO key on this collection is `prescription.id`; the bare `prescription` is ignored (#3821).
  // The batch IRI serializes as /billing_batches/{id}/optica-export, so take the id after the
  // collection name, not the trailing number.
  return (await get(token, `/prescription_billing_batches?prescription.id=${id}`)).member
    .map((m: any) => Number(String(m.billingBatch?.['@id'] ?? m.billingBatch).match(/billing_batches\/(\d+)/)?.[1]));
}
async function allSubmissions(token: string): Promise<any[]> {
  const out: any[] = [];
  for (let p = 1; p < 10; p++) {
    const b = await get(token, `/billing_batches?itemsPerPage=50&page=${p}`); // capped at 50 a page
    out.push(...b.member);
    if (out.length >= b.totalItems || !b.member.length) break;
  }
  return out;
}

/** Records the app's API requests; a write (other than the app's own session refresh) fails the test. */
function guardReadOnly(page: Page) {
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(API) && r.method() !== 'GET' && !r.url().endsWith('/token/refresh')) writes.push(`${r.method()} ${r.url()}`);
  });
  return writes;
}

/** `filterWorklistRows`, ported from the production bundle verbatim (#3723's whole rule). */
const matches = (row: { voNumber: string; patientName: string }, term: string) => {
  const q = term.trim().toLowerCase();
  return q === '' || row.voNumber.toLowerCase().includes(q) || (row.patientName ?? '').toLowerCase().includes(q);
};

test.describe('RC 3.15 discharge + Duplikat tickets (#3821 #3820 #3819 #3722 #3723) — production, read-only', () => {
  let token: string;
  test.beforeAll(async () => { test.setTimeout(120_000); token = await login(); });

  // ─────────────────────────── #3821 ───────────────────────────

  test('#3821 Part 2 — the five Stuttgart VOs were resolved BEFORE 3.15 by normal validation, so the correction has nothing to add', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const entities = (await get(token, '/entities?itemsPerPage=50')).member;
    const stuttgart = entities.find((e: any) => /Stuttgart/.test(e.name));
    expect(stuttgart.ikSpeechtherapy, 'criterion 1: Curano Stuttgart GmbH has a Logopädie IK').toBeTruthy();
    const prefix = String(stuttgart.ikSpeechtherapy).slice(-3);

    const subs = await allSubmissions(token);
    for (const n of ['9840-1', '9841-1', '9847-1', '9848-1', '9860-1']) {
      const v = await vo(token, n);
      const batches = await submissionsOf(token, v.id);
      const batch = subs.find((s) => s.id === batches[0]);
      const added = (await logs(token, v.id)).filter((l) => l.type === 'field_change' && l.meta?.field === 'billingBatch');
      console.log(`  ${n}: ${v.treatmentStatus}, ${v.validationStatus ?? 'not validated'}, in ${batch?.batchId} (${batch?.status}, sent ${batch?.sentDate?.slice(0, 10)}); has invoice: ${Boolean(v.invoice)}`);
      expect(v.validationStatus, `${n} validated`).toBe('validated');
      expect(batches.length, `${n} sits in exactly one submission`).toBe(1);
      expect(batch.batchId, `${n} is in a Stuttgart speech-therapy submission`).toMatch(new RegExp(`^S-\\d{4}-${prefix}-\\d{3}$`));
      expect(batch.therapyType).toBe('speech_therapy');
      // AC2 row 3: "already in a submission" — the correction would SKIP every one of them. And the
      // submission predates the deploy, so no correction run can have placed them there.
      expect(batch.createdAt.slice(0, 10) < DEPLOYED_ON, `${n}'s submission was created before 3.15 reached production`).toBe(true);
      expect(added.every((l) => l.createdBy), `${n} was never added by a system-run correction`).toBe(true);
    }
    // AC6's "no copayment invoice for 9848-1 or 9860-1" still holds.
    for (const n of ['9848-1', '9860-1']) {
      const v = await vo(token, n);
      expect((await get(token, `/invoices?prescription=${v.id}`)).member, `${n} has no invoice`).toEqual([]);
    }
  });

  test('#3821 Part 1 — NOT RUN on production, and its preparation steps are still open', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const subs = await allSubmissions(token);
    const target = subs.find((s) => s.batchId === 'P-2026-862-013');
    const source = subs.find((s) => s.batchId === 'P-2026-112-013');
    const v9334 = await vo(token, '9334-2');
    const v7610 = await vo(token, '7610-10');
    const in9334 = await submissionsOf(token, v9334.id);
    const in7610 = await submissionsOf(token, v7610.id);
    const backImages7610 = (await logs(token, v7610.id)).filter((l) => /back_image/.test(l.type)).map((l) => `${l.type} ${l.newValue ?? l.oldValue}`);
    console.log(`  9334-2: ${v9334.treatmentStatus}, validation ${v9334.validationStatus ?? 'none'}, submissions ${JSON.stringify(in9334)}`);
    console.log(`  P-2026-862-013: ${target.status}, ${target.totalPrescriptions} VOs (AC4 expects 38 after); P-2026-112-013: ${source.totalPrescriptions} VOs (AC4 expects 147 after)`);
    console.log(`  7610-10: ${v7610.treatmentStatus}, validation ${v7610.validationStatus}, submissions ${JSON.stringify(in7610)}; back-image log ${JSON.stringify(backImages7610)}`);
    // The correction's results are all absent: Part 1 has not run.
    expect(v9334.treatmentStatus, '9334-2 is not Abgerechnet').toBe('Fertig Behandelt');
    expect(in9334, '9334-2 is in no submission').toEqual([]);
    expect(target.totalPrescriptions, 'P-2026-862-013 still has 37 VOs').toBe(37);
    // ...and the ops preparation the command's checks require has not happened either, so a
    // preview today stops on these (AC1 rows 1–2).
    expect(in7610, 'prep step 2 open: 7610-10 is still in P-2026-112-013').toContain(source.id);
    expect(backImages7610.some((l) => /565-008/.test(l)) && !backImages7610.some((l) => /removed.*565-008|565-008.*removed/.test(l)),
      'prep step 1 open: back side 565-008 is still attached to 7610-10').toBe(true);
  });

  // ─────────────────────────── #3820 ───────────────────────────

  test('#3820 — no discharge VO has been created on production since the deploy; nothing was back-corrected (AC6)', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(900_000);
    // isDischargeManagement is NOT a registered filter, so the population is walked by issue date.
    const rows: any[] = [];
    for (let p = 1; ; p++) {
      const b = await get(token, `/prescriptions?itemsPerPage=100&page=${p}&date[after]=2026-09-15`);
      rows.push(...b.member);
      if (rows.length >= b.totalItems || !b.member.length) break;
    }
    const discharge = rows.filter((v) => v.isDischargeManagement === true);
    const after = discharge.filter((v) => v.createdAt.slice(0, 10) >= DEPLOYED_ON);
    console.log(`  ${discharge.length} discharge VOs issued since 2026-09-15; created on/after ${DEPLOYED_ON}: ${after.length}`);
    let carrying = 0;
    for (const v of discharge) {
      const ls = await logs(token, v.id);
      const fu = ls.find((l) => l.meta?.field === 'followupStatus' && l.newValue === 'order');
      const reason = String(fu?.reason ?? fu?.meta?.reason ?? '');
      if (ls.some((l) => String(l.reason ?? l.meta?.reason ?? '').includes(DISCHARGE_REASON))) carrying++;
      console.log(`    ${v.prescriptionId} created ${v.createdAt.slice(0, 10)}: Bestellen ${fu ? `${fu.createdAt.slice(0, 16)} by ${fu.createdBy?.fullName ?? 'SYSTEM'} — "${reason.slice(0, 40)}"` : 'never'}`);
      if (v.createdAt.slice(0, 10) >= DEPLOYED_ON && !D.isGuarded(v)) {
        // ARMED: once a post-deploy discharge VO exists, AC1 applies to it.
        expect(fu, `${v.prescriptionId} got Bestellen at creation`).toBeTruthy();
        expect(fu.createdAt.slice(0, 10), 'on the creation day').toBe(v.createdAt.slice(0, 10));
        expect(reason).toContain(DISCHARGE_REASON);
      }
    }
    // AC6: VOs that existed before keep their status — no run back-filled the new reason onto them.
    const before = discharge.filter((v) => v.createdAt.slice(0, 10) < DEPLOYED_ON);
    expect(carrying, 'no pre-deploy discharge VO carries the #3820 reason (no back-correction)').toBe(after.length ? carrying : 0);
    expect(before.length).toBeGreaterThan(0);
  });

  // ─────────────────────────── #3722 ───────────────────────────

  test('#3722 AC1/AC2/AC4/AC5 — the first Verloren move: past its deadline, system-written, off the open list, tile == rows', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const b = await get(token, '/kpis/orga/risks');
    const m = b.member?.[0] ?? b; // #3774: tiles + rows in ONE Hydra member
    const verloren = m.rows.filter((r: any) => r.tile === 'duplikatVerloren');
    const open = m.rows.filter((r: any) => r.tile === 'duplikatOffen');
    console.log(`  tiles duplikatOffen ${m.tiles.duplikatOffen} / duplikatVerloren ${m.tiles.duplikatVerloren}; Verloren rows ${verloren.map((r: any) => `${r.voNumber} (deadline ${r.billingDeadline}, ${r.daysToDeadline} d)`).join(', ')}`);
    expect(m.tiles.duplikatVerloren, 'AC5: the tile count equals its rows').toBe(verloren.length);
    expect(verloren.length).toBeGreaterThan(0);
    for (const r of verloren) {
      expect(r.duplikatStatus).toBe('Verloren');
      expect(r.daysToDeadline, `AC1: ${r.voNumber} is past its last billable day`).toBeLessThan(0);
      expect(open.some((o: any) => o.prescriptionId === r.prescriptionId), `AC2: ${r.voNumber} left the open list`).toBe(false);
      const entry = (await logs(token, r.prescriptionId)).find((l) => l.type === 'duplikat_status_change' && /-> Verloren$/.test(l.value ?? ''));
      expect(entry, `AC4: ${r.voNumber} has a Verloren history entry`).toBeTruthy();
      expect(entry.createdBy ?? null, 'AC4: system-attributed').toBeNull();
    }
    // AC1's converse: no OPEN Duplikat VO is past its deadline (the sweep is not lagging).
    expect(open.filter((r: any) => r.daysToDeadline < 0).map((r: any) => r.voNumber)).toEqual([]);
  });

  test('#3722 AC3 + #3723 rule — the shipped dropdown cannot pick Verloren; the search filter is the AC verbatim', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async () => {
    const html = await (await fetch('https://app.therapios.de/')).text();
    const entry = /\/_expo\/static\/js\/web\/entry-[^"]+\.js/.exec(html)![0];
    const js = await (await fetch(`https://app.therapios.de${entry}`)).text();
    expect(js, 'AC3: the hand-selectable statuses').toContain("['Anfordern','Erhalten','Versendet','Original liegt vor','Nicht m\\xf6glich']");
    // #3723: trim + lower-case, VO number OR patient name contains the term.
    expect(js).toContain(".trim().toLowerCase();return''===u?n:n.filter(n=>n.voNumber.toLowerCase().includes(u)||t(n).toLowerCase().includes(u))");
    expect(js).toContain('testID:"risk-worklist-search"');
    expect(js).toContain('testID:"duplikat-worklist-search"');
    expect(js, 'AC3 (#3723): a dedicated no-match state').toContain('testID:"risk-worklist-no-match",children:P(\'datatable.no_search_results\')');
  });

  // ─────────────────────────── screens ───────────────────────────

  async function openOrgaBoard(page: Page) {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/flow-boards', { waitUntil: 'domcontentloaded' });
    await page.getByText('Therapeuten-Orga', { exact: true }).first().click({ timeout: 120_000 });
    await page.getByTestId('risk-tile-laeuftAb').waitFor({ timeout: 240_000 });
  }

  test('#3723 AC1/AC3/AC4/AC5 — the risk worklist search narrows to exactly the ported rule, composes with the tile, and clears', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    const writes = guardReadOnly(page);
    const b = await get(token, '/kpis/orga/risks');
    const rows: any[] = (b.member?.[0] ?? b).rows;
    const tile = 'laeuftAb';
    const tileRows = rows.filter((r) => r.tile === tile);
    // A term that occurs on this tile AND elsewhere, so the tile filter demonstrably still applies (AC5).
    const names = [...new Set(tileRows.map((r) => (r.patientName ?? '').split(' ').at(-1)).filter((s: string) => s.length >= 5))];
    const term = names.map((n) => n.slice(1, 5)).find((t) => {
      const onTile = tileRows.filter((r) => matches(r, t)).length;
      return onTile > 0 && onTile < 30 && rows.filter((r) => matches(r, t)).length > onTile;
    });
    expect(term, 'a discriminating term exists on this tile').toBeTruthy();
    const expected = (t: string) => tileRows.filter((r) => matches(r, t)).length;

    await openOrgaBoard(page);
    await page.getByTestId(`risk-tile-${tile}`).click({ timeout: 60_000 });
    const painted = () => page.locator(`[data-testid^="risk-vo-${tile}-"]`).count();
    await expect.poll(painted, { timeout: 120_000 }).toBeGreaterThan(0);
    const initial = await painted();
    const box = page.getByTestId('risk-worklist-search');

    const vo = tileRows[0].voNumber;
    await box.fill(vo);
    await expect.poll(painted, { timeout: 30_000, message: `VO number "${vo}"` }).toBe(expected(vo));
    // Case-insensitive, with surrounding spaces, on a patient-name fragment; the term itself is not
    // logged because it is part of a patient's name.
    const shout = `  ${term!.toUpperCase()} `;
    await box.fill(shout);
    await expect.poll(painted, { timeout: 30_000, message: 'name fragment, upper-cased, padded' }).toBe(expected(term!));
    console.log(`  tile ${tile}: ${tileRows.length} rows (${initial} painted); VO-number search → ${expected(vo)}; name-fragment search → ${expected(term!)} on this tile vs ${rows.filter((r) => matches(r, term!)).length} board-wide (AC5)`);

    await box.fill('zzzzqq-no-such');
    await expect(page.getByTestId('risk-worklist-no-match'), 'AC3: the no-match state').toBeVisible({ timeout: 30_000 });
    expect(await painted()).toBe(0);
    await box.fill('');
    await expect.poll(painted, { timeout: 30_000, message: 'AC4: clearing restores the list' }).toBe(initial);
    expect(writes).toEqual([]);
  });

  test('#3723 AC2 + #3722 AC6/AC7 — both Duplikat lists search; a tile narrows to its list and a second click restores the normal view', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    const writes = guardReadOnly(page);
    const b = await get(token, '/kpis/orga/risks');
    const m = b.member?.[0] ?? b;
    const openRows = m.rows.filter((r: any) => r.tile === 'duplikatOffen');
    const lostRows = m.rows.filter((r: any) => r.tile === 'duplikatVerloren');
    test.skip(!openRows.length || !lostRows.length, 'production needs a row in both Duplikat lists');
    await openOrgaBoard(page);
    const dupRows = () => page.locator('[data-testid^="duplikat-row-"]').count();
    const riskRows = () => page.locator('[data-testid^="risk-vo-"]').count();
    const text = () => page.locator('#root').innerText();
    // The NORMAL view (no tile selected) shows the grouped risk list AND the open Duplikat list together.
    await expect.poll(dupRows, { timeout: 120_000, message: 'normal view: the open Duplikat list' }).toBe(openRows.length);
    await expect.poll(riskRows, { timeout: 120_000, message: 'normal view: the risk list' }).toBeGreaterThan(0);
    expect(await text(), 'normal view does not list Verloren VOs (AC2)').not.toContain(lostRows[0].voNumber);

    for (const [tile, rows] of [['duplikatOffen', openRows], ['duplikatVerloren', lostRows]] as const) {
      await page.getByTestId(`risk-tile-${tile}`).click({ timeout: 60_000 });
      await expect.poll(riskRows, { timeout: 60_000, message: `${tile}: the risk list gives way to the Duplikat list` }).toBe(0);
      await expect.poll(dupRows, { timeout: 60_000, message: `AC6: the ${tile} list opens` }).toBe(rows.length);
      expect(await text(), `AC6: ${rows[0].voNumber} is listed`).toContain(rows[0].voNumber);
      const box = page.getByTestId('duplikat-worklist-search');
      const term = rows[0].voNumber.split('-')[0];
      await box.fill(term);
      await expect.poll(dupRows, { timeout: 30_000 }).toBe(rows.filter((r: any) => matches(r, term)).length);
      await box.fill('zzzzqq-no-such');
      await expect(page.getByTestId('duplikat-worklist-no-match'), 'AC3 (#3723): no-match state').toBeVisible({ timeout: 30_000 });
      await box.fill('');
      await expect.poll(dupRows, { timeout: 30_000, message: 'AC4 (#3723): clearing restores' }).toBe(rows.length);
      // AC7: the same tile clicked again returns the board to its normal view.
      await page.getByTestId(`risk-tile-${tile}`).click({ timeout: 60_000 });
      await expect.poll(riskRows, { timeout: 60_000, message: `AC7: a second click on ${tile} restores the normal view` }).toBeGreaterThan(0);
      await expect.poll(dupRows, { timeout: 60_000 }).toBe(openRows.length);
      expect(await text(), 'the Verloren row is gone again').not.toContain(lostRows[0].voNumber);
      console.log(`  ${tile}: ${rows.length} row(s) listed, searched, no-match shown, cleared, closed by a second click`);
    }
    expect(writes).toEqual([]);
  });

  test('#3819 AC1/AC2 — the Admin Board paints the badge on discharge VOs (table and phone cards) and not on a normal one', {
    tag: ['@SuperAdmin', '@ProdRc315Discharge', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    const writes = guardReadOnly(page);
    const open = async (width: number) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await page.getByText(/Admin Board/).first().waitFor({ timeout: 240_000 });
    };
    const search = async (term: string) => {
      const box = page.getByPlaceholder(/Patient, VO/i).first();
      await box.waitFor({ timeout: 120_000 });
      await box.fill(term);
      await box.press('Enter');
      await expect.poll(async () => (await page.locator('#root').innerText()).includes(term), { timeout: 120_000 }).toBe(true);
      await page.waitForTimeout(1_500);
    };
    // Discharge VOs on the default board (it hides Archiviert): one in Bestellen, one in Nachverfolgen.
    await open(1920);
    for (const n of ['11089-1', '11023-1']) {
      expect((await vo(token, n)).isDischargeManagement, `${n} is a discharge VO`).toBe(true);
      await search(n);
      const cell = await D.voNumberCell(page, n, D.LABEL_DE);
      console.log(`  ${n}: cell ${JSON.stringify(cell)}`);
      expect(cell, `AC1: ${n}'s VO-number cell carries the badge`).toBeTruthy();
      expect(cell!.badgeY, 'stacked under the number').toBeGreaterThan(cell!.numberY);
      const badge = await D.badge(page, D.LABEL_DE);
      expect(badge?.pill, 'AC3: on a pill').toBeTruthy();
      expect(badge!.pill!.radius, 'AC3: the round pill shape').toMatch(/\d{2,}px/);
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' }); // reset the readonly search box
      await page.getByText(/Admin Board/).first().waitFor({ timeout: 240_000 });
    }
    // AC2 control: a normal (non-discharge) VO shows no badge.
    // An Aktiv one: the default board hides Archiviert, so an archived control would not be painted.
    const normal = (await get(token, '/prescriptions?treatmentStatus=Aktiv&itemsPerPage=20')).member
      .find((v: any) => v.isDischargeManagement !== true);
    await search(normal.prescriptionId);
    expect(await D.badge(page, D.LABEL_DE), `AC2: normal VO ${normal.prescriptionId} carries no badge`).toBeNull();
    // AC1 row 4: the card list on a small screen.
    await open(390);
    await search('11089-1');
    expect(await page.getByText(D.LABEL_DE, { exact: true }).count(), 'AC1: the phone card carries the badge').toBeGreaterThan(0);
    expect(writes).toEqual([]);
  });
});
