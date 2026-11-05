import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_APP, prodLogin, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * PRODUCTION — RC 3.17 #4061: after "Doku erfassen" on the web T Board, the saved VO's row shows the new values at
 * once — "Beh. Status" n+1 / total, "Startfrist" → "Begonnen", "Tage seit Beh." dash → 0 — with no refresh and no
 * reload, for the list save (one or two rows ticked) and the row's detail panel. Staging: the PM's run (21 Oct).
 *
 * READ-ONLY, so the SERVER half is simulated in the browser: `POST /activities/bulk` is answered 201 and
 * `POST /prescriptions/organizer/bulk` 200 after 2 s (production's measured timing), nothing reaching production.
 * From the moment the organizer call answers, every board read (`GET /therapist-prescription-groups…`) is fetched
 * from production and the saved VOs' rows are patched to what the server would serve with the new session; a read
 * that STARTED before that moment keeps the real pre-save answer — the race the ticket describes (early reads
 * answered before the session was visible, and no later read). So the test proves the client re-reads after the
 * save and paints the answer without a refresh; it cannot prove the server's own read is fresh (that is the PM's
 * staging run). Board: Jhenqa Test (user 198) as the Super Admin; fixtures are her untreated VOs (0 / n), picked
 * live. Leak guard: the fixtures' sessions and `updatedAt`.
 */
const CORS = { 'access-control-allow-origin': PROD_APP, 'access-control-allow-credentials': 'true' };
const BOARD = /\/therapist-prescription-groups\?/;
const todayIso = () => `${new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })}T00:00:00+00:00`;

type Harness = { ctx: BrowserContext; page: Page; b: RunningVosBlock; doku: DokuModalPage; reads: { t: number; path: string; patched: boolean }[]; savedAt: () => number; unexpected: () => string[]; close: () => Promise<void> };

let rq: APIRequestContext; let sa = '';
const get = async (p: string) => { const r = await rq.get(`${PROD_API}${p}`, { headers: { Authorization: `Bearer ${sa}`, Accept: 'application/ld+json' }, timeout: 120_000 }); return r.json(); };

/** Patches one board row to what the server serves after one new session today. */
function afterSession(p: any) {
  const d = todayIso();
  Object.assign(p, {
    activityCount: (p.activityCount ?? 0) + 1, remainingTreatments: Math.max(0, (p.remainingTreatments ?? 0) - 1),
    currentWeekTreatments: (p.currentWeekTreatments ?? 0) + 1, treatmentStarted: true, hasActivityDatedToday: true,
    daysSinceLastTreatment: 0, lastTreatmentDate: d, lastActivityDate: d, startActivityDate: p.startActivityDate ?? d,
    isFirstVoNeverTreated: false, organizer: 'treated', lastNotes: 'qa4061',
  });
}

async function setup(browser: any): Promise<Harness> {
  const saved = new Set<string>(); let visibleAt = 0; let savedAt = 0;
  const reads: Harness['reads'] = [];
  const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 900, allow: /^POST \/activities\/check-overlap$/ });
  await page.route(`${PROD_API}/**`, async (r) => {
    const q = r.request(); const u = q.url();
    if (q.method() === 'POST' && /activities\/bulk/.test(u)) {
      const rows = JSON.parse(q.postData() || '[]') as any[];
      for (const a of rows) saved.add(String(a.prescription).split('/').pop()!);
      savedAt = Date.now();
      return r.fulfill({ status: 201, headers: CORS, contentType: 'application/json', body: JSON.stringify(rows.map((a, i) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }))) });
    }
    if (q.method() === 'POST' && /organizer\/bulk/.test(u)) {
      await new Promise((z) => setTimeout(z, 2_000));
      visibleAt = Date.now();
      return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: '{"count":0}' });
    }
    if (q.method() === 'GET' && BOARD.test(u)) {
      const started = Date.now();
      const res = await r.fetch();
      const patch = saved.size > 0 && visibleAt > 0 && started >= visibleAt;
      reads.push({ t: started, path: decodeURIComponent(u.replace(PROD_API, '')), patched: patch });
      if (!patch) return r.fulfill({ response: res });
      const body = await res.json();
      const walk = (x: any): void => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { if (x.prescriptionId && saved.has(String(x.id))) afterSession(x); else Object.values(x).forEach(walk); } };
      walk(body);
      return r.fulfill({ response: res, body: JSON.stringify(body) });
    }
    return r.fallback();
  });
  const b = new RunningVosBlock(page);
  await b.open('Jhenqa Test', 1440, 900);
  return { ctx, page, b, doku: new DokuModalPage(page), reads, savedAt: () => savedAt, unexpected,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}

/** The whole painted row of a VO: rail + every data cell overlapping its height, by column key. */
async function rowCells(page: Page, vo: string): Promise<Record<string, string> | null> {
  return page.evaluate((vo) => {
    const rail = [...document.querySelectorAll('[data-testid="v2-rail-cell-prescriptionId"]')].find((c) => (c as HTMLElement).innerText.split('\n')[0].trim() === vo);
    if (!rail) return null;
    const rr = (rail.parentElement as HTMLElement).getBoundingClientRect();
    const out: Record<string, string> = { rail: (rail.parentElement as HTMLElement).innerText.replace(/\s+/g, ' ') };
    for (const c of document.querySelectorAll('[data-testid^="v2-cell-"]')) {
      const b = c.getBoundingClientRect();
      if (b.height && b.top < rr.bottom - 2 && b.bottom > rr.top + 2) out[c.getAttribute('data-testid')!.replace('v2-cell-', '')] = (c as HTMLElement).innerText.replace(/\s+/g, ' ').trim();
    }
    return out;
  }, vo);
}
const allText = (c: Record<string, string> | null) => (c ? Object.values(c).join(' | ') : '');

/** Polls the row until it shows the post-save values; returns ms after the save request. */
async function watch(h: Harness, vo: string, total: number, ms = 30_000) {
  const end = Date.now() + ms; let c: Record<string, string> | null = null;
  while (Date.now() < end) {
    c = await rowCells(h.page, vo);
    const t = allText(c);
    if (new RegExp(`\\b1 ?/ ?${total}\\b`).test(t) && /Begonnen/.test(c?.deadlines ?? t) && (c?.daysSinceLastTreatment ?? '').trim().startsWith('0')) return { after: Date.now() - h.savedAt(), cells: c };
    await h.page.waitForTimeout(250);
  }
  return { after: -1, cells: c };
}

async function untreated(): Promise<{ vo: string; id: number; total: number; patient: number }[]> {
  const b = await get('/therapist-prescription-groups?therapist=198');
  const out: any[] = [];
  for (const g of b.member?.[0]?.active ?? []) for (const p of g.prescriptions ?? []) if (p.treatmentStatus === 'Aktiv' && p.activityCount === 0 && !p.hasActivityDatedToday && p.treatmentStartDeadline) out.push({ vo: p.prescriptionId, id: p.id, total: p.totalTreatments, patient: g.patientId });
  return out;
}

test.describe('PRODUCTION #4061 the T Board row shows the new count right after a save (read-only, server simulated in the browser)', () => {
  test.describe.configure({ mode: 'serial' });
  let fx: Awaited<ReturnType<typeof untreated>> = [];
  const before: Record<number, string> = {};
  const footprint = async (id: number) => JSON.stringify([(await get(`/activities?prescription=${id}&itemsPerPage=1`)).totalItems, (await get(`/prescriptions/${id}`)).updatedAt]);

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    rq = await pwRequest.newContext(); sa = (await prodLogin(rq)).token;
    fx = await untreated();
    console.log(`  untreated Aktiv VOs on Jhenqa's board: ${fx.map((f) => `${f.vo} 0/${f.total}`).join(', ')}`);
    for (const f of fx) before[f.id] = await footprint(f.id);
  });
  test.afterAll(async () => {
    for (const f of fx) { const now = await footprint(f.id); expect(now, `nothing written to ${f.vo}`).toBe(before[f.id]); }
    console.log(`  leak guard: ${fx.length} VOs unchanged`);
    await rq?.dispose();
  });

  const runSave = async (h: Harness, vos: { vo: string; total: number }[], how: 'list' | 'panel') => {
    await h.b.search(vos.length > 1 ? '' : vos[0].vo).catch(async () => { /* empty search: the whole board */ });
    for (const v of vos) {
      const c = await rowCells(h.page, v.vo);
      console.log(`  ${v.vo} before: Beh. ${allText(c).match(/\b\d+ ?\/ ?\d+\b/)?.[0]} | Startfrist "${c?.deadlines}" | Tage seit Beh. "${c?.daysSinceLastTreatment}"`);
      expect(allText(c), `${v.vo} starts at 0 / ${v.total}`).toMatch(new RegExp(`\\b0 ?/ ?${v.total}\\b`));
    }
    if (how === 'list') {
      for (const v of vos) {
        const i = (await h.b.rows()).findIndex((r) => r.vo === v.vo);
        await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
      }
      await h.doku.open();
    } else {
      // The row's detail panel: click a data cell of the row (a name click leaves v2), then the panel's "Doku erfassen".
      await h.page.evaluate((vo) => {
        const rail = [...document.querySelectorAll('[data-testid="v2-rail-cell-prescriptionId"]')].find((c) => (c as HTMLElement).innerText.split('\n')[0].trim() === vo)!;
        const rr = (rail.parentElement as HTMLElement).getBoundingClientRect();
        const cell = [...document.querySelectorAll('[data-testid="v2-cell-frequency"],[data-testid="v2-cell-date"]')].find((c) => { const b = c.getBoundingClientRect(); return b.top < rr.bottom - 2 && b.bottom > rr.top + 2; }) as HTMLElement;
        cell.click();
      }, vos[0].vo);
      await h.page.waitForTimeout(1500);
      await h.page.getByText('Doku erfassen', { exact: true }).filter({ visible: true }).first().click({ timeout: 20_000 });
    }
    await h.doku.noteField().waitFor({ timeout: 20_000 });
    await h.page.waitForTimeout(3000); // Formik re-initialises once its data lands (#3996)
    await h.doku.fillNoteForEveryPatient('qa4061 production read-only');
    // A VO prescribing two Heilmittel asks which one was given: tick the first chip under each such field.
    const pick = h.page.getByText(/^Heilmittel auswählen/).filter({ visible: true });
    for (let i = 0; i < (await pick.count()); i++) {
      const b = (await pick.nth(i).boundingBox())!;
      await h.page.mouse.click(b.x + 22, b.y + b.height + 20);
      await h.page.waitForTimeout(800);
    }
    await h.page.getByTestId('modal-surface').first().getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
    for (let i = 0; i < 40 && !h.savedAt(); i++) {
      const again = h.page.getByText('Trotzdem speichern', { exact: true }).filter({ visible: true });
      if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
      await h.page.waitForTimeout(250);
    }
    expect(h.savedAt(), 'the save went out (answered in the browser)').toBeGreaterThan(0);
    for (const v of vos) {
      const w = await watch(h, v.vo, v.total);
      console.log(`  ${v.vo} after (${how}): ${w.after >= 0 ? `${(w.after / 1000).toFixed(1)} s after the save` : 'NOT within 30 s'} — Beh. ${allText(w.cells).match(/\b\d+ ?\/ ?\d+\b/)?.[0]} | Startfrist "${w.cells?.deadlines}" | Tage seit Beh. "${w.cells?.daysSinceLastTreatment}"`);
      expect(w.after, `${v.vo}: 1 / ${v.total}, "Begonnen" and 0 without a refresh`).toBeGreaterThanOrEqual(0);
    }
    const after = h.reads.filter((r) => r.t >= h.savedAt());
    console.log(`  board reads after the save: ${after.map((r) => `${((r.t - h.savedAt()) / 1000).toFixed(1)}s ${r.patched ? 'fresh' : 'pre-save'} ${r.path.replace(/^\/therapist-prescription-groups\?/, '').slice(0, 90)}`).join(' · ')}`);
    expect(after.some((r) => r.patched), 'a board read AFTER the session became visible (the refetch the fix adds)').toBe(true);
    // The row keeps the new values (the bug's other face: a later full read put the old copy back).
    await h.page.waitForTimeout(15_000);
    for (const v of vos) expect(allText(await rowCells(h.page, v.vo)), `${v.vo} still 1 / ${v.total} 15 s later`).toMatch(new RegExp(`\\b1 ?/ ?${v.total}\\b`));
    expect(h.unexpected(), 'no other write tried').toEqual([]);
  };

  test('AC1 + AC2 way 1 — "Doku erfassen (1)" above the list: 0 / n → 1 / n, Startfrist → Begonnen, Tage seit Beh. → 0, no refresh', {
    tag: ['@SuperAdmin', '@BoardCounts4061', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    expect(fx.length, 'an untreated Aktiv VO on the board').toBeGreaterThan(0);
    const h = await setup(browser);
    try { await runSave(h, [fx[0]], 'list'); } finally { await h.close(); }
  });

  test('AC2 way 1 — two rows ticked, "Doku erfassen (2)": both rows change', {
    tag: ['@SuperAdmin', '@BoardCounts4061', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    test.skip(fx.length < 2, 'needs two untreated Aktiv VOs on the board');
    await new Promise((z) => setTimeout(z, 13_000));
    const h = await setup(browser);
    try {
      await runSave(h, fx.slice(0, 2), 'list');
    } finally { await h.close(); }
  });

  test('AC2 way 2 — "Doku erfassen" in the row\'s detail panel', {
    tag: ['@SuperAdmin', '@BoardCounts4061', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    await new Promise((z) => setTimeout(z, 13_000));
    const h = await setup(browser);
    try { await runSave(h, [fx[fx.length > 1 ? 1 : 0]], 'panel'); } finally { await h.close(); }
  });
});
