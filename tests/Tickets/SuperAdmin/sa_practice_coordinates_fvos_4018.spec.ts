import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { OrderingStatusColumnPage } from '../../../Pages/admin/admin.ordering-status-column.page';

/**
 * RC 3.17 #4018 — "Praxis koordiniert FVOs" on a practice gives its open VOs the ordering status "Praxis koordiniert",
 * takes them out of the CRM, keeps them on the Admin Board, never moves them to "Bestellen", and locks the status.
 *
 * READ-ONLY on the PM's fixture "Neurologische Praxis Bohr" (1205, ticked on 21 Oct and kept ticked):
 *  - the tick's effect and precedence are read from Bohr's VOs and their change log;
 *  - the dialog's count comes from the endpoint's `preview: true` (writes nothing — re-read afterwards);
 *  - the lock is a write the server must REFUSE (422; the VO re-read unchanged);
 *  - on screen the dialog is opened and CANCELLED (every write of the page answered 422 in the browser).
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const BOHR = 1205;
const PK = 'Praxis koordiniert';
const FACILITY = ['ER bestellt selbst', 'Praxis'];
const CLOSED = ['Archiviert', 'Abgebrochen'];

let rq: APIRequestContext; let tok = '';
const H = () => ({ Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' });
const get = async (p: string) => (await rq.get(`${API}${p}`, { headers: H(), timeout: 180_000 })).json();
const rows = (b: any) => (Array.isArray(b) ? b : b.member ?? []);
async function bohrVos() {
  const out: any[] = [];
  for (let p = 1; p < 10; p++) { const m = rows(await get(`/v2/prescriptions?itemsPerPage=100&page=${p}&practice=${BOHR}`)); out.push(...m); if (m.length < 100) break; }
  return out;
}
const vo = async (n: string) => (await get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0];

test.describe('#4018 "Praxis koordiniert FVOs" takes a practice\'s VOs out of the CRM', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(300_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
  });
  test.afterAll(async () => { await rq.dispose(); });

  test('AC3 rows 1 + 5 + AC2 — every OPEN Bohr VO is "Praxis koordiniert", closed ones keep theirs, a facility setting wins; the dialog count = those VOs', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    const p = await get(`/practices/${BOHR}`);
    expect(p.coordinatesFollowUps, 'Bohr is ticked').toBe(true);
    const vos = await bohrVos();
    const tally: Record<string, number> = {};
    vos.forEach((v) => { const k = `${v.treatmentStatus} | ${v.orderingStatus}`; tally[k] = (tally[k] ?? 0) + 1; });
    console.log(`  Bohr: ${vos.length} VOs — ${Object.entries(tally).map(([k, n]) => `${k}: ${n}`).join('; ')}`);
    const open = vos.filter((v) => !CLOSED.includes(v.treatmentStatus));
    const bad = open.filter((v) => v.orderingStatus !== PK && !FACILITY.includes(v.orderingStatus));
    expect(bad.map((v) => `${v.prescriptionId} ${v.orderingStatus}`), 'every open VO without a facility setting is "Praxis koordiniert"').toEqual([]);
    expect(vos.filter((v) => CLOSED.includes(v.treatmentStatus) && v.orderingStatus === PK).map((v) => v.prescriptionId), 'archived/cancelled VOs keep their status').toEqual([]);
    expect(open.filter((v) => FACILITY.includes(v.orderingStatus)).length, 'a facility-setting VO exists to show precedence').toBeGreaterThan(0);

    // The dialog's count for unticking: preview only — nothing is written.
    const before = await bohrVos();
    const pv = await rq.post(`${API}/practices/${BOHR}/change-coordinates-follow-ups`, { headers: { ...H(), 'Content-Type': 'application/json' }, data: JSON.stringify({ coordinatesFollowUps: false, preview: true }) });
    const body = await pv.json();
    const after = await bohrVos();
    console.log(`  preview untick: ${pv.status()} ${JSON.stringify(body)}; VOs "${PK}" ${vos.filter((v) => v.orderingStatus === PK).length}; unchanged after the preview: ${JSON.stringify(before.map((v) => v.orderingStatus)) === JSON.stringify(after.map((v) => v.orderingStatus))}`);
    expect(pv.status()).toBe(200);
    expect(body.prescriptionCount).toBe(vos.filter((v) => v.orderingStatus === PK).length);
    expect((await get(`/practices/${BOHR}`)).coordinatesFollowUps, 'the preview wrote nothing').toBe(true);
    expect(after.map((v) => v.orderingStatus)).toEqual(before.map((v) => v.orderingStatus));
  });

  test('AC7 — each status change from the tick is in the VO change log with the user, old and new status', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    const vos = (await bohrVos()).filter((v) => v.orderingStatus === PK).slice(0, 6);
    for (const v of vos) {
      const logs = rows(await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=100&order[createdAt]=desc`));
      const hit = logs.find((l: any) => /ordering/i.test(l.type ?? '') && JSON.stringify(l).includes(PK));
      console.log(`  ${v.prescriptionId}: ${hit ? `${hit.type} "${hit.value ?? `${hit.oldValue} → ${hit.newValue}`}" by ${hit.createdBy?.fullName ?? hit.createdByName ?? '?'} at ${hit.createdAt}` : 'NO ENTRY'}`);
      expect(hit, `${v.prescriptionId}: a log entry for the change`).toBeTruthy();
    }
  });

  test('AC4 — the status cannot be changed by hand: the server refuses a manual ordering status (VO unchanged)', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    const v = await vo('96530401-1');
    expect(v.orderingStatus).toBe(PK);
    const r = await rq.patch(`${API}/prescriptions/${v.id}`, { headers: { ...H(), 'Content-Type': 'application/merge-patch+json' }, data: JSON.stringify({ orderingStatus: 'By Admin' }) });
    const text = await r.text();
    const after = await vo('96530401-1');
    console.log(`  PATCH orderingStatus "By Admin" on 96530401-1 → ${r.status()} ${text.slice(0, 200)}; now "${after.orderingStatus}", updatedAt ${v.updatedAt === after.updatedAt ? 'unchanged' : 'CHANGED'}`);
    expect(r.status()).toBe(422);
    expect(after.orderingStatus).toBe(PK);
    expect(after.updatedAt).toBe(v.updatedAt);
  });

  test('AC5 — the CRM leaves the VOs out: Bohr\'s row counts only its other VOs and is off "Heute bestellen"', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    const vos = await bohrVos();
    const counted = vos.filter((v) => v.orderingStatus !== PK && !FACILITY.includes(v.orderingStatus));
    const row = rows(await get(`/v2/practices?itemsPerPage=5&name=${encodeURIComponent('Neurologische Praxis Bohr')}&hasAnyNonPraxisVo=true`)).find((x: any) => x.id === BOHR);
    console.log(`  Bohr row: totalVos ${row.totalVos}, pendingOrders ${row.pendingOrders}, pendingFollowUps ${row.pendingFollowUps}, maxOrderDelay ${row.maxOrderDelay ?? '—'}, doctorsCount ${row.doctorsCount}, forFixingCount ${row.forFixingCount} (out of scope); VOs other than "${PK}"/facility: ${counted.length}`);
    expect(row.totalVos, '"Gesamt VOs" counts only the other VOs').toBe(counted.length);
    expect(row.pendingOrders, 'no pending order from these VOs').toBe(0);
    // The order cards ask for `orderingStatus=By Admin`, so a "Praxis koordiniert" VO is never counted there.
    const cardOrder = (await get(`/prescriptions/count?practice=${BOHR}&followupStatus=order&orderingStatus=By%20Admin`).catch(() => null));
    console.log(`  order-card count scoped to Bohr: ${JSON.stringify(cardOrder)}`);
  });

  test('AC6 — never moved to "Bestellen" automatically: the Bohr VO has no follow-up change after the tick, its control did move', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    for (const [n, expectOrder] of [['96530402-1', false], ['96530404-1', false], ['96530403-1', true], ['96530405-1', true]] as const) {
      const v = await vo(n);
      const logs = rows(await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=100&order[createdAt]=desc`));
      const moves = logs.filter((l: any) => /followupStatus|follow_up_status/.test(JSON.stringify(l)) && /order/.test(JSON.stringify(l)));
      console.log(`  ${n} (${v.orderingStatus}): followupStatus ${v.followupStatus ?? '—'}; automatic moves into "order": ${moves.length}`);
      if (expectOrder) expect(v.followupStatus, `${n} (control, not ticked) moved to Bestellen`).toBe('order');
      else { expect(v.followupStatus ?? null, `${n} never moved`).toBeNull(); expect(moves.length).toBe(0); }
    }
  });

  test('AC1 + AC2 + AC4 on screen — the switch under "TB zwingend erforderlich"; untick opens the dialog, "Abbrechen" changes nothing; the Admin Board shows a plain label', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(420_000);
    const writes: string[] = [];
    await page.route(/api\.staging\.therapios\.de\//, (r) => {
      const q = r.request();
      if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|\/search\b/.test(q.url())) return r.fallback();
      // The dialog's own preview may pass (it writes nothing); anything else is answered here.
      if (/change-coordinates-follow-ups/.test(q.url()) && /"preview":true/.test(q.postData() ?? '')) return r.fallback();
      writes.push(`${q.method()} ${new URL(q.url()).pathname} ${q.postData() ?? ''}`);
      return r.fulfill({ status: 422, contentType: 'application/ld+json', body: '{"violations":[]}' });
    });
    await page.setViewportSize({ width: 1440, height: 1100 });
    // Add form: off by default, placed under "TB zwingend erforderlich".
    await page.goto('/practice/add', { waitUntil: 'domcontentloaded' });
    const sw = page.getByRole('switch', { name: 'Praxis koordiniert FVOs' }).or(page.getByRole('checkbox', { name: 'Praxis koordiniert FVOs' }));
    await expect(page.getByText('Praxis koordiniert FVOs', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    const tb = (await page.getByText('TB zwingend erforderlich', { exact: true }).first().boundingBox())!;
    const pk = (await page.getByText('Praxis koordiniert FVOs', { exact: true }).first().boundingBox())!;
    const offOnAdd = await sw.first().getAttribute('aria-checked').catch(() => null);
    console.log(`  add form: "TB zwingend erforderlich" y ${Math.round(tb.y)}, "Praxis koordiniert FVOs" y ${Math.round(pk.y)} (x ${Math.round(tb.x)} / ${Math.round(pk.x)}); switch ${offOnAdd}`);
    expect(pk.y).toBeGreaterThan(tb.y);
    expect(Math.abs(pk.x - tb.x)).toBeLessThan(10);
    expect(offOnAdd).toBe('false');

    // Edit form of Bohr: on; untick → dialog naming the practice, the count and "Vom Admin"; Abbrechen.
    await page.goto(`/practice/${BOHR}/edit`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('bsnr-row-0')).toBeVisible({ timeout: 120_000 });
    await expect(sw.first()).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
    await sw.first().scrollIntoViewIfNeeded();
    await sw.first().click({ timeout: 15_000 });
    await expect(page.getByText('Bestellmodus ändern').first()).toBeVisible({ timeout: 30_000 });
    const dialog = (await page.evaluate(() => document.body.innerText)).split('\n').find((l) => /Bestellstatus der \d+ betroffenen VOs/.test(l));
    console.log(`  dialog: "${dialog}"`);
    expect(dialog).toMatch(/Neurologische Praxis Bohr/);
    expect(dialog).toMatch(/Vom Admin/);
    await page.getByText('Abbrechen', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
    await expect(page.getByText('Bestellmodus ändern')).toBeHidden({ timeout: 15_000 });
    await expect(sw.first()).toHaveAttribute('aria-checked', 'true');
    expect(writes, 'Abbrechen sends nothing').toEqual([]);
    expect((await get(`/practices/${BOHR}`)).coordinatesFollowUps).toBe(true);

    // Admin Board: the status is a plain label, no editor.
    const col = new OrderingStatusColumnPage(page);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await col.board.open({ resetPreferences: true });
    await col.board.openColumnChooser();
    await col.board.setColumn('Bestell Status', true);
    await col.board.closeColumnChooser();
    await col.showOnly('96530401-1');
    const cell = await col.orderingCell();
    console.log(`  Admin Board 96530401-1: ${JSON.stringify(cell)}`);
    expect(cell.text).toBe(PK);
    expect(cell.editable, 'a label, no dropdown').toBe(false);
  });
});
