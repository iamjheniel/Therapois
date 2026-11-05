import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, servedAppJs, bundleHas, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4018: "Praxis koordiniert FVOs" on a practice gives its open VOs the ordering status
 * "Praxis koordiniert", takes them out of the CRM, keeps them on the Admin Board, never moves them to "Bestellen",
 * and locks the status. Staging: sa_practice_coordinates_fvos_4018.spec.ts (the PM's practice 1205).
 *
 * STRICTLY READ-ONLY: ticking the box is a write on every open VO of a practice, and its dialog's count comes from a
 * POST — neither is sent here. On 3 Nov 2026 NO practice on production is ticked and no VO has the status, so the
 * practice and VO checks are ARMED: they bite on the first practice an admin ticks. What is checked today: the
 * field is served on every practice, the ordering-status filter works (so a 0 means none), the texts ship, and the
 * switch sits under "TB zwingend erforderlich", off, on the add and edit forms (opened, never saved).
 */
const PK = 'Praxis koordiniert';
const FACILITY = ['ER bestellt selbst', 'Praxis'];
const CLOSED = ['Archiviert', 'Abgebrochen'];

test.describe('PRODUCTION #4018 "Praxis koordiniert FVOs" (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);
  let rq: APIRequestContext; let tok = '';
  let practices: any[] = [];
  const get = (p: string, a = 'application/json') => prodGet(rq, tok, p, a);
  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const n = (await get('/practices?itemsPerPage=1', 'application/ld+json')).totalItems;
    for (let p = 1; p <= Math.ceil(n / 500); p++) practices.push(...await get(`/practices?itemsPerPage=500&page=${p}`));
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC3 — the field is served on every practice; the "Praxis koordiniert" filter works; ticked practices and their VOs (ARMED)', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    const ticked = practices.filter((p) => p.coordinatesFollowUps === true);
    const pkTotal = (await get(`/prescriptions?orderingStatus=${encodeURIComponent(PK)}&itemsPerPage=1`, 'application/ld+json')).totalItems;
    const control = (await get('/prescriptions?orderingStatus=By%20Admin&itemsPerPage=1', 'application/ld+json')).totalItems;
    console.log(`  ${practices.length} practices, field served on ${practices.filter((p) => 'coordinatesFollowUps' in p).length}, ticked ${ticked.length}; VOs "${PK}" ${pkTotal} (control "By Admin" ${control})`);
    expect(practices.every((p) => 'coordinatesFollowUps' in p), 'every practice serves the field').toBe(true);
    expect(control, 'the ordering-status filter narrows (so a 0 is real)').toBeGreaterThan(0);
    const bad: string[] = [];
    for (const p of ticked) {
      const vos: any[] = []; for (let pg = 1; pg < 20; pg++) { const m = await get(`/v2/prescriptions?practice=${p.id}&itemsPerPage=100&page=${pg}`); vos.push(...m); if (m.length < 100) break; }
      for (const v of vos) {
        if (!CLOSED.includes(v.treatmentStatus) && v.orderingStatus !== PK && !FACILITY.includes(v.orderingStatus)) bad.push(`practice ${p.id}: open VO ${v.prescriptionId} is "${v.orderingStatus}"`);
        if (CLOSED.includes(v.treatmentStatus) && v.orderingStatus === PK) bad.push(`practice ${p.id}: closed VO ${v.prescriptionId} got "${PK}"`);
        if (v.orderingStatus === PK && v.followupStatus === 'order') bad.push(`practice ${p.id}: VO ${v.prescriptionId} "${PK}" is in Bestellen (AC6)`);
      }
      const row = (await get(`/v2/practices?itemsPerPage=5&name=${encodeURIComponent(p.name)}`)).find((x: any) => x.id === p.id);
      const counted = vos.filter((v) => v.orderingStatus !== PK && !FACILITY.includes(v.orderingStatus)).length;
      if (row && row.totalVos !== counted) bad.push(`practice ${p.id}: CRM "Gesamt VOs" ${row.totalVos}, VOs outside "${PK}"/facility ${counted} (AC5)`);
    }
    if (pkTotal && !ticked.length) bad.push(`${pkTotal} VOs carry "${PK}" with no practice ticked`);
    if (!ticked.length) test.info().annotations.push({ type: 'armed', description: 'no practice on production has "Praxis koordiniert FVOs" ticked' });
    expect(bad).toEqual([]);
  });

  test('AC1/AC2/AC4 — the texts ship: the switch, the dialog, the status label and the "updated for N VOs" message', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async () => {
    const { js } = await servedAppJs(rq);
    const texts = ['Praxis koordiniert FVOs', 'Bestellmodus ändern', PK];
    const found = texts.map((t) => [t, bundleHas(js, t)] as const);
    console.log(`  ${found.map(([t, ok]) => `"${t}": ${ok ? 'shipped' : 'MISSING'}`).join('; ')}`);
    for (const [t, ok] of found) expect(ok, t).toBe(true);
  });

  test('AC1 on screen — the switch sits under "TB zwingend erforderlich", off, on the add and edit forms (never saved)', {
    tag: ['@SuperAdmin', '@PracticeCoordinates4018', '@ReadOnly'],
  }, async ({ browser }) => {
    const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1100 });
    try {
      const sw = page.getByRole('switch', { name: 'Praxis koordiniert FVOs' }).or(page.getByRole('checkbox', { name: 'Praxis koordiniert FVOs' }));
      const place = async (label: string) => {
        await expect(page.getByText('Praxis koordiniert FVOs', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
        const tb = (await page.getByText('TB zwingend erforderlich', { exact: true }).first().boundingBox())!;
        const pk = (await page.getByText('Praxis koordiniert FVOs', { exact: true }).first().boundingBox())!;
        const state = await sw.first().getAttribute('aria-checked').catch(() => null);
        console.log(`  ${label}: "TB zwingend erforderlich" y ${Math.round(tb.y)} x ${Math.round(tb.x)}; "Praxis koordiniert FVOs" y ${Math.round(pk.y)} x ${Math.round(pk.x)}; switch ${state}`);
        expect(pk.y).toBeGreaterThan(tb.y);
        expect(Math.abs(pk.x - tb.x)).toBeLessThan(10);
        expect(state).toBe('false');
      };
      await page.goto('/practice/add', { waitUntil: 'domcontentloaded' });
      await place('add form');
      const p = practices.find((x) => x.coordinatesFollowUps === false && x.id);
      await page.goto(`/practice/${p.id}/edit`, { waitUntil: 'domcontentloaded' });
      await place(`edit form of practice ${p.id}`);
      expect(unexpected(), 'nothing was saved').toEqual([]);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });
});
