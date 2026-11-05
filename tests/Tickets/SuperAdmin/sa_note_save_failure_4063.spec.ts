import { test, expect, type Page, type BrowserContext, type APIRequestContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { API_BASE, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4063 (PR #4099) — Flow Boards note panels: a failed save keeps the typed text and the chosen
 * problem type, is sent ONCE per click (no automatic retries — before the fix 6 over ~30 s), and a
 * second click saves the entry once. Panels "Maßnahmen-Verlauf" and "Problem-Verlauf".
 *
 * A failure is forced in the browser: `ctx.route` answers the note save (`POST /therapist-performance-notes`)
 * or "Als erledigt markieren" (`PATCH …/{id}/toggle-completion`) with 500 and counts the hits; nothing
 * reaches the server. The successful second click writes ONE real note on the QA therapist row
 * "… FT4024P19 Probe" (the first row on staging); every note created is DELETEd in `finally` (admin route).
 * Each failure is observed for 35 s — the old retries ran at ~2, 3, 5, 9, 17 and 33 s.
 */
const OBSERVE_MS = 35_000;
type Hit = { at: number; method: string; url: string };

async function setup(browser: any, request: APIRequestContext) {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1600, height: 1400 } });
  const page = await ctx.newPage();
  await new SaveRefreshPage(request, page).seedSession();
  const hits: Hit[] = []; let failing = false; const created: number[] = [];
  await ctx.route('**/therapist-performance-notes**', async (r) => {
    const q = r.request();
    if (q.method() === 'GET') return r.fallback();
    hits.push({ at: Date.now(), method: q.method(), url: q.url() });
    if (failing) return r.fulfill({ status: 500, contentType: 'application/json', body: '{"title":"An error occurred","detail":"QA #4063 forced 500"}' });
    const res = await r.fetch();
    if (q.method() === 'POST' && res.status() === 201) { try { created.push((await res.json()).id); } catch { /* body */ } }
    return r.fulfill({ response: res });
  });
  return {
    ctx, page, hits, created,
    fail: (on: boolean) => { failing = on; hits.length = 0; },
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); },
  };
}
async function deleteNotes(request: APIRequestContext, ids: number[]) {
  const t = (await (await request.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } })).json()).token;
  for (const id of ids) {
    const r = await request.delete(`${API_BASE}/therapist-performance-notes/${id}`, { headers: { Authorization: `Bearer ${t}` } });
    console.log(`  cleanup: note ${id} deleted → ${r.status()}`);
  }
}
async function notesById(request: APIRequestContext, ids: number[]) {
  const t = (await (await request.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } })).json()).token;
  // `order[id]` is ignored and the collection is oldest first, so new notes are on the LAST page.
  const H = { headers: { Authorization: `Bearer ${t}`, Accept: 'application/ld+json' } };
  const total = (await (await request.get(`${API_BASE}/therapist-performance-notes?itemsPerPage=1`, H)).json()).totalItems as number;
  const last = Math.max(1, Math.ceil(total / 100));
  const out: any[] = [];
  for (const pg of [last - 1, last].filter((x) => x >= 1)) out.push(...((await (await request.get(`${API_BASE}/therapist-performance-notes?itemsPerPage=100&page=${pg}`, H)).json()).member ?? []));
  return out.filter((n: any) => ids.includes(n.id));
}
const visibleText = (p: Page) => p.evaluate(() => document.body.innerText);
/** How often `text` shows inside the slide-in panel: the ancestor of its title that also holds its save button. */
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
/** Seconds after the first hit, e.g. "0.0" — one entry per request. */
const timeline = (hits: Hit[]) => hits.map((h) => ((h.at - hits[0].at) / 1000).toFixed(1)).join(', ');

type Kind = 'action' | 'problem';
/** TO Verwaltung › Auslastung: the first row is the QA therapist "… FT4024P19 Probe". */
async function openToVerwaltung(page: Page) {
  await page.goto('/to-management', { waitUntil: 'commit', timeout: 120_000 });
  await page.getByText('Maßnahme hinzufügen...', { exact: true }).first().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(5000);
  return async (kind: Kind) => page.getByText(kind === 'action' ? 'Maßnahme hinzufügen...' : 'Problem hinzufügen...', { exact: true }).first().click({ timeout: 15_000 });
}
/** Flow Boards › Therapeuten-Orga › Übersicht, view "Therapeut:innen", filtered to Merve Elbasan (the PM's FT therapist). */
async function openOrga(page: Page) {
  await page.addInitScript(() => { try { sessionStorage.setItem('flowBoards.selectedTab', JSON.stringify('therapeutenOrga')); } catch { /* */ } });
  await page.goto('/flow-boards', { waitUntil: 'commit', timeout: 120_000 });
  await page.getByText('Übersicht', { exact: true }).first().waitFor({ timeout: 180_000 }); await page.waitForTimeout(6000);
  await page.getByText('Alle Therapeut:innen', { exact: true }).first().click({ timeout: 15_000 });
  await page.waitForTimeout(1500);
  const search = page.locator('input:visible').last(); await search.fill('Merve'); await page.waitForTimeout(2500);
  await page.getByText('Merve Elbasan', { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 });
  await page.keyboard.press('Escape'); await page.waitForTimeout(8000);
  await page.getByText('Therapeut:innen', { exact: true }).last().click({ timeout: 15_000 });
  await page.getByText('Merve Elbasan', { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 180_000 }); await page.waitForTimeout(5000);
  return async (kind: Kind) => {
    // The board shows Merve in several tables; the Übersicht row is the first one below its "Therapeut:in" header.
    await page.getByText('Übersicht', { exact: true }).first().scrollIntoViewIfNeeded(); await page.waitForTimeout(1500);
    const at = await page.evaluate((col) => {
      const leaf = (t: string) => [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim() === t).map((e) => e.getBoundingClientRect());
      const header = leaf('Therapeut:in')[0]; const head = leaf(col).find((r) => Math.abs(r.y - header.y) < 8)!;
      const row = leaf('Merve Elbasan').filter((r) => r.y > header.y).sort((a, b) => a.y - b.y)[0];
      return { x: head.x + 20, y: row.y + row.height / 2 };
    }, kind === 'action' ? 'Maßnahme' : 'Problem / Thema');
    console.log(`  Orga: clicking the ${kind} cell of Merve Elbasan at ${Math.round(at.x)},${Math.round(at.y)}`);
    await page.mouse.click(at.x, at.y);
  };
}
const SCREENS = [['TO Verwaltung › Auslastung', openToVerwaltung], ['Therapeuten-Orga › Übersicht', openOrga]] as const;

test.describe('#4063 a failed note save keeps the typed text', () => {
for (const [screen, open] of SCREENS) {
  test(`AC1/AC3/AC4/AC5 ${screen} — "Maßnahmen-Verlauf": failed add keeps the text, one request; second click saves once; failed "Als erledigt markieren" keeps the state`, {
    tag: ['@SuperAdmin', '@NoteSaveFailure4063', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const h = await setup(browser, request);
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
      console.log(`  failed add: requests at ${timeline(h.hits)} s; field "${await field.inputValue()}"; button enabled ${await enabled(h.page, 'Eintrag hinzufügen')}`);
      expect(h.hits.length, 'AC3: one request per click, no automatic repeats').toBe(1);
      expect(await field.inputValue(), 'AC1: the typed text stays').toBe(text);
      expect(await enabled(h.page, 'Eintrag hinzufügen'), 'AC1: the button can be clicked again').toBe(true);

      h.fail(false);
      await button(h.page, 'Eintrag hinzufügen').click({ timeout: 15_000 });
      await expect.poll(() => h.created.length, { timeout: 30_000 }).toBe(1);
      await expect(field).toHaveValue('', { timeout: 15_000 });
      await h.page.waitForTimeout(3000);
      const shown = await inPanel(h.page, 'Maßnahmen-Verlauf', text);
      console.log(`  second click: ${h.hits.length} request(s), field cleared, the entry shown ${shown}× in the panel (the table cell behind it updates too); note id ${h.created[0]}`);
      expect(h.hits.length, 'AC4: the second click saves once').toBe(1);
      expect(shown, 'AC4: the list shows it once').toBe(1);
      expect((await notesById(request, h.created)).length, 'AC4: one record').toBe(1);

      // AC3: "Als erledigt markieren" on that entry fails → one request, state unchanged.
      h.fail(true);
      await button(h.page, 'Als erledigt markieren').click({ timeout: 15_000 });
      await h.page.waitForTimeout(OBSERVE_MS);
      const stillOpen = await button(h.page, 'Als erledigt markieren').isVisible().catch(() => false);
      const note = (await notesById(request, h.created))[0];
      console.log(`  failed "Als erledigt markieren" (Maßnahmen-Verlauf): requests at ${timeline(h.hits)} s; still "Als erledigt markieren" = ${stillOpen}; stored completed = ${note?.completed ?? note?.isCompleted}`);
      expect(h.hits.length, 'AC3: one request').toBe(1);
      expect(h.hits[0].method).toBe('PATCH');
      expect(stillOpen, 'AC3: the entry keeps its state').toBe(true);
    } catch (e) { await h.page.screenshot({ path: test.info().outputPath('panel.png') }).catch(() => {}); throw e; } finally { await h.close(); await deleteNotes(request, h.created); }
  });

  test(`AC2/AC3/AC4/AC5 ${screen} — "Problem-Verlauf": type and "Andere" text kept, one request; second click saves once; failed "Als erledigt markieren" keeps the state`, {
    tag: ['@SuperAdmin', '@NoteSaveFailure4063', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(700_000);
    const h = await setup(browser, request);
    const text = `QA4063 Andere ${Date.now()}`;
    try {
      const openPanel = await open(h.page);
      await openPanel('problem');
      await h.page.getByText('Problem-Verlauf', { exact: true }).waitFor({ timeout: 30_000 });
      // The type field shows "Problem auswählen..." or the chosen type; it sits under "Neues Problem hinzufügen".
      const typeField = async () => { const b = await h.page.getByText('Neues Problem hinzufügen', { exact: true }).filter({ visible: true }).last().boundingBox(); return { x: b!.x + 30, y: b!.y + b!.height + 30 }; };
      const choose = async (type: string) => { const panel = h.page.getByText('Problem-Verlauf', { exact: true }).filter({ visible: true }).last().locator('xpath=ancestor::*[contains(., "Problem speichern")][1]'); const field = panel.getByText(/^(Problem auswählen\.\.\.|Technische Probleme|Andere)$/).filter({ visible: true }).first(); if (await field.count()) await field.click({ timeout: 10_000 }); else { const f = await typeField(); await h.page.mouse.click(f.x, f.y); } await h.page.waitForTimeout(1500); await h.page.getByText(type, { exact: true }).filter({ visible: true }).last().click({ timeout: 15_000 }); await h.page.waitForTimeout(1200); };
      const typeShown = async () => h.page.evaluate(() => { const s = [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim() === 'Neues Problem hinzufügen').pop(); const r = s!.getBoundingClientRect(); return [...document.querySelectorAll('body *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && e.getBoundingClientRect().x >= r.x - 5 && Math.abs(e.getBoundingClientRect().y - r.y - 44) < 14).map((e) => (e.textContent || '').trim()).filter(Boolean).join(' '); });

      // Technische Probleme
      await choose('Technische Probleme');
      h.fail(true);
      await button(h.page, 'Problem speichern').click({ timeout: 15_000 });
      await expect.poll(async () => /Problem konnte nicht erfasst werden/.test(await visibleText(h.page)), { timeout: 15_000 }).toBe(true);
      await h.page.waitForTimeout(OBSERVE_MS);
      const t1 = await typeShown();
      console.log(`  failed "Technische Probleme": requests at ${timeline(h.hits)} s; type field "${t1}"; button enabled ${await enabled(h.page, 'Problem speichern')}`);
      expect(h.hits.length, 'AC3').toBe(1);
      expect(t1, 'AC2: the type stays selected').toContain('Technische Probleme');
      expect(await enabled(h.page, 'Problem speichern')).toBe(true);

      // Andere + description
      await choose('Andere');
      const desc = h.page.getByPlaceholder('Problem beschreiben...').filter({ visible: true }).last();
      await desc.fill(text);
      h.fail(true);
      await button(h.page, 'Problem speichern').click({ timeout: 15_000 });
      await h.page.waitForTimeout(OBSERVE_MS);
      const t2 = await typeShown();
      console.log(`  failed "Andere": requests at ${timeline(h.hits)} s; type "${t2}"; text "${await desc.inputValue()}"`);
      expect(h.hits.length, 'AC3').toBe(1);
      expect(t2).toContain('Andere');
      expect(await desc.inputValue(), 'AC2: the "Andere" text stays').toBe(text);
      expect(await enabled(h.page, 'Problem speichern')).toBe(true);

      // AC4: the second click saves once.
      h.fail(false);
      await button(h.page, 'Problem speichern').click({ timeout: 15_000 });
      await expect.poll(() => h.created.length, { timeout: 30_000 }).toBe(1);
      await h.page.waitForTimeout(3000);
      const shown = await inPanel(h.page, 'Problem-Verlauf', text);
      console.log(`  second click: ${h.hits.length} request(s); entry shown ${shown}× in the panel; note ${h.created[0]}`);
      expect(h.hits.length).toBe(1);
      expect(shown, 'AC4: once in the list').toBe(1);
      expect((await notesById(request, h.created)).length).toBe(1);

      // AC3: failed "Als erledigt markieren".
      h.fail(true);
      await button(h.page, 'Als erledigt markieren').click({ timeout: 15_000 });
      await h.page.waitForTimeout(OBSERVE_MS);
      const stillOpen = await button(h.page, 'Als erledigt markieren').isVisible().catch(() => false);
      console.log(`  failed "Als erledigt markieren" (Problem-Verlauf): requests at ${timeline(h.hits)} s; still open = ${stillOpen}`);
      expect(h.hits.length).toBe(1);
      expect(stillOpen, 'AC3: the entry keeps its state').toBe(true);
    } catch (e) { await h.page.screenshot({ path: test.info().outputPath('panel.png') }).catch(() => {}); throw e; } finally { await h.close(); await deleteNotes(request, h.created); }
  });
}
});
