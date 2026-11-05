import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';

/**
 * RC 3.17 #4304 (Sentry THERAPIOS-API-17W / -17V / -196) — `PrescriptionPresenter::getMedications()`,
 * `getTreatmentCodes()` and `getOrderText()` threw a TypeError on a prescribed row whose catalog treatment
 * was removed, so every read presenting such a VO answered 500 — a whole therapist board failed for one VO.
 * Fix bd6f8bcf1: those rows are skipped. READ-ONLY.
 *
 * Fixtures (the PM's): VOs 100910-3/-6/-7/-8/-9/-10 (Sara Fischer, user 24) each hold one prescribed row
 * whose treatment is gone; 101903-2 (same therapist, KG intact) is the control.
 */
const BROKEN = [{ vo: '100910-3', id: 35718 }, { vo: '100910-6', id: 35721 }, { vo: '100910-7', id: 35722 },
  { vo: '100910-8', id: 35723 }, { vo: '100910-9', id: 35725 }, { vo: '100910-10', id: 35726 }];
const CONTROL = { vo: '101903-2', id: 35724 };
const THERAPIST = 24;

test.describe('#4304 a VO listing a removed treatment no longer fails the read', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext; let token = '';
  const get = async (path: string) => {
    const t0 = Date.now();
    const r = await api.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 180_000 });
    return { status: r.status(), ms: Date.now() - t0, body: await r.json().catch(() => null) as any };
  };
  test.beforeAll(async ({ playwright }) => {
    api = await playwright.request.newContext();
    token = (await (await api.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 })).json()).token;
  });
  test.afterAll(async () => { await api?.dispose(); });

  test('AC1 — each VO reads 200 and leaves the missing treatment out; the control keeps its KG', {
    tag: ['@SuperAdmin', '@RemovedTreatment4304', '@ReadOnly'],
  }, async () => {
    for (const v of [...BROKEN, CONTROL]) {
      const r = await get(`/prescriptions/${v.id}`);
      const rows = (r.body?.prescribedTreatments ?? []) as any[];
      const missing = rows.filter((x) => !x.treatment).length;
      console.log(`  ${v.vo}: ${r.status} · prescribed rows ${rows.length} (${missing} without treatment) · codes ${JSON.stringify(r.body?.treatmentCodes)} · medications ${JSON.stringify(r.body?.medications)} · order text ${JSON.stringify(r.body?.orderText)}`);
      expect(r.status, v.vo).toBe(200);
      if (v === CONTROL) {
        expect(JSON.stringify([r.body?.treatmentCodes, r.body?.medications]), 'the control keeps KG').toContain('KG');
      } else {
        expect(missing, `${v.vo} still holds a row without its treatment (the fixture)`).toBeGreaterThan(0);
        for (const k of ['treatmentCodes', 'medications', 'orderText']) {
          const val = r.body?.[k];
          if (val !== undefined) expect(JSON.stringify(val), `${v.vo} ${k}: nothing invented for the missing row`).not.toMatch(/null|undefined/);
        }
      }
    }
    // The collection and the board's list read present the same VOs together.
    const list = await get(`/prescriptions?${[...BROKEN, CONTROL].map((v) => `id[]=${v.id}`).join('&')}`);
    console.log(`  /prescriptions?id[]=… → ${list.status}, ${list.body?.member?.length} rows`);
    expect(list.status).toBe(200);
    expect(list.body.member.length).toBe(BROKEN.length + 1);
    const v2 = await get(`/v2/prescriptions?${[...BROKEN, CONTROL].map((v) => `prescriptionId[]=${v.vo}`).join('&')}`);
    console.log(`  /v2/prescriptions → ${v2.status}`);
    expect(v2.status).toBe(200);
  });

  test('AC2 — the board holding them loads: the API read 200 with all six in it, and on screen', {
    tag: ['@SuperAdmin', '@RemovedTreatment4304', '@ReadOnly', '@Slow'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    const r = await get(`/therapist-prescription-groups?therapist=${THERAPIST}`);
    const text = JSON.stringify(r.body ?? '');
    const found = BROKEN.filter((v) => text.includes(`"${v.vo}"`)).map((v) => v.vo);
    console.log(`  /therapist-prescription-groups?therapist=${THERAPIST} → ${r.status} in ${(r.ms / 1000).toFixed(1)} s, ${(text.length / 1e6).toFixed(1)} MB; fixtures in it: ${found.join(', ')}`);
    expect(r.status).toBe(200);
    expect(found.sort()).toEqual(BROKEN.map((v) => v.vo).sort());

    const statuses: string[] = [];
    page.on('response', (res) => { if (/therapist-prescription-groups/.test(res.url())) statuses.push(`${res.status()} ${decodeURIComponent(res.url().split('?')[1] ?? '')}`); });
    const b = new RunningVosBlock(page);
    await b.open('Sara Fischer');
    // The six are expired, so they sit in the collapsed "Inaktive Patienten" group, not as running rows.
    await page.waitForTimeout(3_000);
    const painted = (await b.rows()).length;
    const inPayload = JSON.stringify(b.payload ?? '');
    const body = await page.locator('body').innerText();
    const header = body.match(/\d+ VOs · \d+ aktiv/)?.[0];
    console.log(`  board reads: ${statuses.join(' | ')}; header "${header}"; painted rows ${painted}; fixtures in the board's own payload ${BROKEN.filter((v) => inPayload.includes(`"${v.vo}"`)).length}`);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((s) => s.startsWith('200')), 'every board read 200').toBe(true);
    expect(painted, 'the board paints its rows').toBeGreaterThan(0);
    expect(header, 'the header count').toBeTruthy();
    expect(BROKEN.every((v) => inPayload.includes(`"${v.vo}"`)), 'all six are in what the board loaded').toBe(true);
    expect(body).not.toContain('Daten konnten nicht geladen werden');
  });
});
