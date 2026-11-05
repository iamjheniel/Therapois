import { test, expect, type Page } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_APP, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4063: in the Flow Boards note panels ("Maßnahmen-Verlauf", "Problem-Verlauf") a failed save
 * keeps the typed text / chosen type, is sent ONCE per click (no automatic repeats — before the fix ~6 over 33 s), and a
 * second click saves the entry once. Staging: sa_note_save_failure_4063.spec.ts.
 *
 * READ-ONLY — the whole server is simulated for the note routes, in the browser: a failing click is answered 500, the
 * second click a 201 echoing the POST body as a note with a made-up id, and every later READ of the notes list gets
 * that note appended (exactly what the server would answer), so "the list shows it once" is a real check. "Als
 * erledigt markieren" is then failed on that simulated note (500). Nothing reaches production; the 418 guard records
 * any other write. Each failure is watched 35 s (the old retries ran out to ~33 s). Panels are opened on the FIRST
 * therapist row of each screen; no name is logged.
 */
const OBSERVE_MS = 35_000;
const NOTES = /\/therapist-performance-notes/;
const CORS = { 'access-control-allow-origin': PROD_APP, 'access-control-allow-credentials': 'true' };
type Hit = { at: number; method: string };
let rq: APIRequestContext;

async function setup(browser: any) {
  const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1600, height: 1400 });
  const hits: Hit[] = []; let failing = false; const fakes: any[] = [];
  await page.route('**/therapist-performance-notes**', async (r) => {
    const q = r.request();
    if (q.method() === 'GET') {
      if (!fakes.length) return r.fallback();
      const res = await r.fetch(); let body: any; try { body = await res.json(); } catch { return r.fulfill({ response: res }); }
      const list = Array.isArray(body) ? body : body.member;
      if (Array.isArray(list)) { const sample = list[0] ?? {}; for (const f of fakes) list.push({ ...sample, ...f }); if (!Array.isArray(body) && typeof body.totalItems === 'number') body.totalItems += fakes.length; }
      return r.fulfill({ response: res, body: JSON.stringify(body) });
    }
    hits.push({ at: Date.now(), method: q.method() });
    if (failing) return r.fulfill({ status: 500, headers: CORS, contentType: 'application/json', body: '{"title":"An error occurred","detail":"QA #4063 forced 500"}' });
    if (q.method() === 'POST') {
      const sent = JSON.parse(q.postData() || '{}');
      const id = 9_900_000 + fakes.length;
      const note = { ...sent, '@id': `/therapist-performance-notes/${id}`, '@type': 'TherapistPerformanceNote', id, completed: false, isCompleted: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      fakes.push(note);
      return r.fulfill({ status: 201, headers: CORS, contentType: 'application/ld+json', body: JSON.stringify(note) });
    }
    return r.fulfill({ status: 500, headers: CORS, contentType: 'application/json', body: '{"detail":"QA #4063 unexpected"}' });
  });
  return { ctx, page, hits, fakes, unexpected,
    fail: (on: boolean) => { failing = on; hits.length = 0; },
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}
const visibleText = (p: Page) => p.evaluate(() => document.body.innerText);
const inPanel = (p: Page, title: string, text: string) => p.evaluate(([title, text]) => {
  const vis = (e: Element) => (e as HTMLElement).getClientRects().length > 0;
  const t = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && vis(e) && (e.textContent || '').trim() === title);
  let n: Element | null = t ?? null;
  while (n && !/Eintrag hinzufügen|Problem speichern/.test((n as HTMLElement).innerText || '')) n = n.parentElement;
  if (!n) return -1;
  return [...n.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && vis(e) && (e.textContent || '').includes(text)).length;
}, [title, text] as const);
const button = (p: Page, label: string) => p.getByText(label, { exact: true }).filter({ visible: true }).last();
async function enabled(p: Page, label: string) {
  return button(p, label).evaluate((e) => { let n: any = e; while (n && n.getAttribute && n.getAttribute('role') !== 'button' && n.tagName !== 'BUTTON') n = n.parentElement; return !(n?.getAttribute?.('aria-disabled') === 'true' || n?.disabled); });
}
const timeline = (hits: Hit[]) => hits.map((h) => ((h.at - hits[0].at) / 1000).toFixed(1)).join(', ');

type Kind = 'action' | 'problem';
async function openToVerwaltung(page: Page) {
  // Right after sign-in the app's own start-up redirect can pull the page back to the Admin Board — retry.
  for (let i = 0; i < 4; i++) {
    await page.goto('/to-management', { waitUntil: 'commit', timeout: 120_000 });
    if (await page.getByText('Maßnahme hinzufügen...', { exact: true }).first().waitFor({ timeout: 60_000 }).then(() => true, () => false)) break;
  }
  await page.getByText('Maßnahme hinzufügen...', { exact: true }).first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(5000);
  return async (kind: Kind) => page.getByText(kind === 'action' ? 'Maßnahme hinzufügen...' : 'Problem hinzufügen...', { exact: true }).first().click({ timeout: 15_000 });
}
/** Flow Boards › Therapeuten-Orga › Übersicht, view "Therapeut:innen": the first therapist row below its header. */
async function openOrga(page: Page) {
  await page.addInitScript(() => { try { sessionStorage.setItem('flowBoards.selectedTab', JSON.stringify('therapeutenOrga')); } catch { /* */ } });
  for (let i = 0; i < 4; i++) {
    await page.goto('/flow-boards', { waitUntil: 'commit', timeout: 120_000 });
    if (await page.getByText('Übersicht', { exact: true }).first().waitFor({ timeout: 90_000 }).then(() => true, () => false)) break;
  }
  await page.getByText('Übersicht', { exact: true }).first().waitFor({ timeout: 60_000 }); await page.waitForTimeout(8000);
  await page.getByText('Therapeut:innen', { exact: true }).last().click({ timeout: 30_000 });
  await page.waitForTimeout(8000);
  return async (kind: Kind) => {
    await page.getByText('Übersicht', { exact: true }).first().scrollIntoViewIfNeeded(); await page.waitForTimeout(1500);
    const at = await page.evaluate((col) => {
      const leaf = (t: string) => [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim() === t).map((e) => e.getBoundingClientRect());
      const header = leaf('Therapeut:in')[0]; const head = leaf(col).find((r) => Math.abs(r.y - header.y) < 8)!;
      const rows = [...document.querySelectorAll('[data-testid^="working-hours-name-t"]')].map((e) => e.getBoundingClientRect()).filter((r) => r.height && r.y > header.y).sort((a, b) => a.y - b.y);
      return { x: head.x + 20, y: rows[0].y + rows[0].height / 2 };
    }, kind === 'action' ? 'Maßnahme' : 'Problem / Thema');
    await page.mouse.click(at.x, at.y);
  };
}
const SCREENS = [['TO Verwaltung › Auslastung', openToVerwaltung], ['Therapeuten-Orga › Übersicht', openOrga]] as const;

test.describe('PRODUCTION #4063 a failed note save keeps the typed text (read-only, note routes simulated in the browser)', () => {
  test.describe.configure({ mode: 'serial' });
  test.beforeAll(async () => { rq = await pwRequest.newContext(); });
  test.afterAll(async () => { await rq?.dispose(); });

  for (const [screen, open] of SCREENS) {
    test(`AC1/AC3/AC4/AC5 ${screen} — "Maßnahmen-Verlauf": failed add keeps the text, one request; second click saves once; failed "Als erledigt markieren" keeps the state`, {
      tag: ['@SuperAdmin', '@NoteSaveFailure4063', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      await new Promise((z) => setTimeout(z, 13_000));
      const h = await setup(browser);
      const text = `QA4063 Maßnahme ${Date.now()}`;
      try {
        const openPanel = await open(h.page);
        await openPanel('action');
        await h.page.getByText('Maßnahmen-Verlauf', { exact: true }).waitFor({ timeout: 30_000 });
        const field = h.page.getByPlaceholder('Maßnahme hinzufügen...').filter({ visible: true }).last();
        await field.fill(text);
        h.fail(true);
        await button(h.page, 'Eintrag hinzufügen').click({ timeout: 15_000 });
        await expect.poll(async () => /Eintrag konnte nicht hinzugefügt werden/.test(await visibleText(h.page)), { timeout: 15_000 }).toBe(true);
        await h.page.waitForTimeout(OBSERVE_MS);
        console.log(`  failed add: requests at ${timeline(h.hits)} s; text kept ${(await field.inputValue()) === text}; button enabled ${await enabled(h.page, 'Eintrag hinzufügen')}`);
        expect(h.hits.length, 'AC3: one request per click, no automatic repeats').toBe(1);
        expect(await field.inputValue(), 'AC1: the typed text stays').toBe(text);
        expect(await enabled(h.page, 'Eintrag hinzufügen'), 'AC1: clickable again').toBe(true);

        h.fail(false);
        await button(h.page, 'Eintrag hinzufügen').click({ timeout: 15_000 });
        await expect.poll(() => h.fakes.length, { timeout: 30_000 }).toBe(1);
        await expect(field).toHaveValue('', { timeout: 15_000 });
        await h.page.waitForTimeout(4000);
        const shown = await inPanel(h.page, 'Maßnahmen-Verlauf', text);
        console.log(`  second click: ${h.hits.length} request(s), field cleared, shown ${shown}× in the panel`);
        expect(h.hits.length, 'AC4: the second click saves once').toBe(1);
        expect(shown, 'AC4: the list shows it once').toBe(1);

        h.fail(true);
        // The PATCH is answered 500 in the browser whichever entry's button this is.
        const mark = button(h.page, 'Als erledigt markieren');
        await mark.click({ timeout: 15_000 });
        await h.page.waitForTimeout(OBSERVE_MS);
        const stillOpen = await mark.isVisible().catch(() => false);
        console.log(`  failed "Als erledigt markieren": requests at ${timeline(h.hits)} s (${h.hits.map((x) => x.method).join(',')}); entry still open ${stillOpen}`);
        expect(h.hits.length, 'AC3: one request').toBe(1);
        expect(h.hits[0].method).toBe('PATCH');
        expect(stillOpen, 'AC3: the entry keeps its state').toBe(true);
        expect(h.unexpected(), 'nothing else written').toEqual([]);
      } finally { await h.close(); }
    });

    test(`AC2/AC3/AC4/AC5 ${screen} — "Problem-Verlauf": type and "Andere" text kept, one request; second click saves once`, {
      tag: ['@SuperAdmin', '@NoteSaveFailure4063', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(700_000);
      await new Promise((z) => setTimeout(z, 13_000));
      const h = await setup(browser);
      const text = `QA4063 Andere ${Date.now()}`;
      try {
        const openPanel = await open(h.page);
        await openPanel('problem');
        await h.page.getByText('Problem-Verlauf', { exact: true }).waitFor({ timeout: 30_000 });
        const typeField = async () => { const b = await h.page.getByText('Neues Problem hinzufügen', { exact: true }).filter({ visible: true }).last().boundingBox(); return { x: b!.x + 30, y: b!.y + b!.height + 30 }; };
        const choose = async (type: string) => { const panel = h.page.getByText('Problem-Verlauf', { exact: true }).filter({ visible: true }).last().locator('xpath=ancestor::*[contains(., "Problem speichern")][1]'); const field = panel.getByText(/^(Problem auswählen\.\.\.|Technische Probleme|Andere)$/).filter({ visible: true }).first(); if (await field.count()) await field.click({ timeout: 10_000 }); else { const f = await typeField(); await h.page.mouse.click(f.x, f.y); } await h.page.waitForTimeout(1500); await h.page.getByText(type, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 }); await h.page.waitForTimeout(1200); };
        const typeShown = async () => h.page.evaluate(() => { const s = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim() === 'Neues Problem hinzufügen').pop(); const r = s!.getBoundingClientRect(); return [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && e.getBoundingClientRect().x >= r.x - 5 && Math.abs(e.getBoundingClientRect().y - r.y - 44) < 14).map((e) => (e.textContent || '').trim()).filter(Boolean).join(' '); });

        await choose('Technische Probleme');
        h.fail(true);
        await button(h.page, 'Problem speichern').click({ timeout: 15_000 });
        await expect.poll(async () => /Problem konnte nicht erfasst werden/.test(await visibleText(h.page)), { timeout: 15_000 }).toBe(true);
        await h.page.waitForTimeout(OBSERVE_MS);
        const t1 = await typeShown();
        console.log(`  failed "Technische Probleme": requests at ${timeline(h.hits)} s; type field "${t1}"`);
        expect(h.hits.length, 'AC3').toBe(1);
        expect(t1, 'AC2: the type stays selected').toContain('Technische Probleme');
        expect(await enabled(h.page, 'Problem speichern')).toBe(true);

        await choose('Andere');
        const desc = h.page.getByPlaceholder('Problem beschreiben...').filter({ visible: true }).last();
        await desc.fill(text);
        h.fail(true);
        await button(h.page, 'Problem speichern').click({ timeout: 15_000 });
        await h.page.waitForTimeout(OBSERVE_MS);
        const t2 = await typeShown();
        console.log(`  failed "Andere": requests at ${timeline(h.hits)} s; type "${t2}"; text kept ${(await desc.inputValue()) === text}`);
        expect(h.hits.length, 'AC3').toBe(1);
        expect(t2).toContain('Andere');
        expect(await desc.inputValue(), 'AC2: the "Andere" text stays').toBe(text);
        expect(await enabled(h.page, 'Problem speichern')).toBe(true);

        h.fail(false);
        await button(h.page, 'Problem speichern').click({ timeout: 15_000 });
        await expect.poll(() => h.fakes.length, { timeout: 30_000 }).toBe(1);
        await h.page.waitForTimeout(4000);
        const shown = await inPanel(h.page, 'Problem-Verlauf', text);
        console.log(`  second click: ${h.hits.length} request(s); shown ${shown}× in the panel`);
        expect(h.hits.length).toBe(1);
        expect(shown, 'AC4: once in the list').toBe(1);
        expect(h.unexpected(), 'nothing else written').toEqual([]);
      } finally { await h.close(); }
    });
  }
});
