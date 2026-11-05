import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { API_BASE } from '../../../Pages/util/api-token';
import { OrderApi } from '../../../Pages/superadmin/sa.order-target-count.page';

/**
 * RC 3.17 epic #4042 — the screens: the "Erhöhung" column on the practice page (#4045 AC3), the
 * "Keine Erhöhung möglich" dialog (#4045 AC4), the address dialog line (#4043 AC5) and the
 * "Erhöhung nicht umgesetzt" view (#4046 AC3), on the PM's practice "Praxis FT4042P17 Ordering".
 *
 * READ-ONLY: every write the page sends is answered in the browser (a 422 on the context), so the
 * dialogs are opened, filled and cancelled and nothing is marked, stamped or saved.
 * Traps: the CRM start page lists practices per TAB, so the practice is searched on "Alle"; the row
 * select boxes are icon glyphs (U+F0131) with no checkbox role, found by the row's y.
 */
type Leaf = { x: number; y: number; t: string };
const leaves = (p: Page): Promise<Leaf[]> => p.evaluate(() => [...document.querySelectorAll('body *')]
  .filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length && (e.textContent || '').trim())
  .map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), t: (e.textContent || '').trim() }; }));

async function openPractice(browser: any, request: any, search = 'FT4042P17'): Promise<{ ctx: BrowserContext; p: Page; writes: string[]; close: () => Promise<void> }> {
  const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 2200, height: 1200 } });
  const p = await ctx.newPage();
  await new SaveRefreshPage(request, p).seedSession();
  const writes: string[] = [];
  await ctx.route(`${API_BASE}/**`, (r) => {
    const q = r.request();
    if (['GET', 'OPTIONS'].includes(q.method()) || /\/auth$|token\/refresh|\/search\b/.test(q.url())) return r.fallback();
    writes.push(`${q.method()} ${new URL(q.url()).pathname}`);
    return r.fulfill({ status: 422, contentType: 'application/json', body: '{"violations":[]}' });
  });
  await p.goto('/crm', { waitUntil: 'commit', timeout: 120_000 });
  await p.getByText(/Heute bestellen/).first().waitFor({ timeout: 240_000 }); await p.waitForTimeout(8000);
  await p.getByText(/^Alle( \(\d+\))?$/).first().click({ force: true }); await p.waitForTimeout(6000);
  const box = p.getByPlaceholder(/such/i).first(); await box.click(); await box.fill(search); await p.keyboard.press('Enter'); await p.waitForTimeout(10000);
  await p.getByText('Anzeigen', { exact: true }).first().click({ force: true, timeout: 60_000 });
  await p.getByText('Praxis-Infos', { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 90_000 }); await p.waitForTimeout(6000);
  return { ctx, p, writes, close: async () => { await p.goto('about:blank').catch(() => {}); await p.waitForTimeout(1200); await ctx.close(); } };
}
async function tab(p: Page, label: string) {
  await p.getByText(label, { exact: true }).first().click({ force: true });
  await p.getByText('LHB/BVB', { exact: true }).first().waitFor({ timeout: 120_000 }); await p.waitForTimeout(5000);
}
/** Header leaves of the table, left to right. */
async function headers(p: Page): Promise<string[]> {
  const ls = await leaves(p); const y = ls.find((l) => l.t === 'LHB/BVB')!.y;
  return ls.filter((l) => Math.abs(l.y - y) < 6).sort((a, b) => a.x - b.x).map((l) => l.t);
}
/** Ticks the row of one VO by clicking the select glyph on its line. */
async function tick(p: Page, vo: string) {
  const ls = await leaves(p); const row = ls.find((l) => l.t === `[${vo}]`)!;
  const glyph = ls.filter((l) => l.t === '\u{F0131}' && Math.abs(l.y - row.y) < 12).sort((a, b) => a.x - b.x)[0];
  await p.mouse.click(glyph.x + 6, glyph.y + 8);
  await p.waitForTimeout(1500);
}

test.describe('#4042 target count epic — screens (practice FT4042P17, nothing saved)', () => {
  test('#4045 AC3/AC4/AC8 + #4043 AC5 — Bestellung tab: "Erhöhung" after "LHB/BVB", the decline dialog gated on its reason, the address dialog line', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const h = await openPractice(browser, request);
    try {
      await tab(h.p, 'Bestellung');
      const hs = await headers(h.p);
      console.log(`  Bestellung headers: ${hs.join(' | ')}`);
      expect(hs[hs.indexOf('LHB/BVB') + 1], '#4045 AC3: "Erhöhung" next to "LHB/BVB"').toBe('Erhöhung');
      const labels = [...new Set((await leaves(h.p)).map((l) => l.t).filter((t) => /^(Erhöhung angefragt|Keine Erhöhung nötig|Erhöhung abgelehnt)$/.test(t)))];
      console.log(`  status labels painted: ${labels.join(', ')}`);
      expect(labels.length, 'the labels render').toBeGreaterThan(0);
      // #4045 AC4: one VO ticked → the bar offers both actions; the dialog's Confirm waits for a reason.
      await tick(h.p, '96530514-1');
      for (const b of ['Keine Erhöhung möglich', 'Erhöhung wieder möglich']) await expect(h.p.getByText(b, { exact: true }).first(), b).toBeVisible({ timeout: 15_000 });
      await h.p.getByText('Keine Erhöhung möglich', { exact: true }).first().click();
      await h.p.getByText('Grund (Pflichtfeld)', { exact: true }).first().waitFor({ timeout: 15_000 });
      const dialog = (await leaves(h.p)).map((l) => l.t).join(' | ');
      console.log(`  dialog: ${dialog.slice(dialog.indexOf('Keine Erhöhung möglich'), dialog.indexOf('Keine Erhöhung möglich') + 400)}`);
      expect(dialog).toContain('1 VO ausgewählt. Für diese VO und ihre späteren Folge-VOs wird keine höhere Menge mehr angefragt.');
      await expect(h.p.getByPlaceholder('Warum ist keine Erhöhung möglich?')).toBeVisible();
      const confirm = h.p.getByRole('button', { name: 'Bestätigen', exact: true }).last();
      const disabled = async () => (await confirm.getAttribute('aria-disabled')) === 'true' || await confirm.isDisabled();
      expect(await disabled(), 'AC4: Bestätigen disabled while the reason is empty').toBe(true);
      await h.p.getByPlaceholder('Warum ist keine Erhöhung möglich?').fill('   ');
      const blankDisabled = await disabled();
      await h.p.getByPlaceholder('Warum ist keine Erhöhung möglich?').fill('QA #4045 Grund');
      expect(await disabled(), 'enabled once a reason is typed').toBe(false);
      console.log(`  Bestätigen with only spaces typed: disabled = ${blankDisabled}`);
      await h.p.getByRole('button', { name: 'Abbrechen', exact: true }).last().click();
      await h.p.waitForTimeout(1500);
      // #4043 AC5: the address dialog line.
      await h.p.getByText('Generate Initial Order Form', { exact: true }).first().click();
      await expect(h.p.getByText('Versand per Post direkt an die Einrichtung', { exact: true })).toBeVisible({ timeout: 20_000 });
      await expect(h.p.getByText('Hinterlegung in der ER Berlin')).toHaveCount(0);
      expect(h.writes, 'nothing was sent').toEqual([]);
    } finally { await h.close(); }
  });

  test('#4046 AC3 + #4045 AC3 — Nachverfolgung: the view after "Angehalten von Arzt", its count, "Gewünschte Menge", the same VOs as the API', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const api = new OrderApi(request);
    const viewApi = (await api.rows(true)).map((r: any) => `${r.prescriptionId}:${r.desiredCount}`).sort();
    const h = await openPractice(browser, request);
    try {
      await tab(h.p, 'Nachverfolgung');
      const ls = await leaves(h.p);
      const y = ls.find((l) => l.t === 'Alle VOs')!.y;
      const row = ls.filter((l) => Math.abs(l.y - y) < 6).sort((a, b) => a.x - b.x).map((l) => l.t);
      console.log(`  view row: ${row.join(' ')}`);
      const i = row.indexOf('Erhöhung nicht umgesetzt');
      expect(row[i - 2], '#4046 AC3: after "Angehalten von Arzt"').toBe('Angehalten von Arzt');
      expect(Number(row[i + 1]), 'its count = the API view').toBe(viewApi.length);
      const hs = await headers(h.p);
      expect(hs[hs.indexOf('LHB/BVB') + 1], '#4045 AC3: every view of the tab').toBe('Erhöhung');
      await h.p.getByText('Erhöhung nicht umgesetzt', { exact: true }).first().click({ force: true });
      await h.p.getByText('Gewünschte Menge', { exact: true }).first().waitFor({ timeout: 60_000 }); await h.p.waitForTimeout(5000);
      const v = await leaves(h.p);
      const vos = v.filter((l) => /^\[\d+-\d+\]$/.test(l.t)).map((l) => l.t.slice(1, -1));
      const gx = v.find((l) => l.t === 'Gewünschte Menge')!.x;
      const desired = vos.map((n) => { const r = v.find((l) => l.t === `[${n}]`)!; return `${n}:${v.find((l) => Math.abs(l.x - gx) < 15 && Math.abs(l.y - r.y) < 10 && /^\d+$/.test(l.t))?.t ?? '-'}`; }).sort();
      console.log(`  painted: ${desired.join(', ')}\n  API:     ${viewApi.join(', ')}`);
      expect(desired, '#4046 AC3: the same VOs with their desired count').toEqual(viewApi);
      expect(v.some((l) => l.t === 'Beh. Status'), 'the count shows in "Beh. Status"').toBe(true);
      await tick(h.p, vos[0]);
      await expect(h.p.getByText('Generate Follow-up Order Form', { exact: true }).first(), 'with a VO ticked, the reminder action').toBeVisible({ timeout: 15_000 });
      expect(h.writes).toEqual([]);
    } finally { await h.close(); }
  });

  test('#4045 AC3 — CRM tab "Entlassmanagement": "Erhöhung" after "Folge-VO Status"', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(400_000);
    const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 2200, height: 1200 } });
    const p = await ctx.newPage();
    await new SaveRefreshPage(request, p).seedSession();
    try {
      await p.goto('/crm', { waitUntil: 'commit', timeout: 120_000 });
      await p.getByText(/Heute bestellen/).first().waitFor({ timeout: 240_000 }); await p.waitForTimeout(6000);
      await p.getByText(/^Entlassmanagement( \(\d+\))?$/).first().click({ force: true });
      await p.getByText('Folge-VO Status', { exact: true }).first().waitFor({ timeout: 120_000 }); await p.waitForTimeout(5000);
      const ls = await leaves(p); const y = ls.find((l) => l.t === 'Folge-VO Status')!.y;
      const hs = ls.filter((l) => Math.abs(l.y - y) < 6).sort((a, b) => a.x - b.x).map((l) => l.t);
      console.log(`  Entlassmanagement headers: ${hs.join(' | ')}`);
      expect(hs[hs.indexOf('Folge-VO Status') + 1]).toBe('Erhöhung');
    } finally { await p.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('#4046 AC6 — a practice that coordinates its own follow-up VOs: the page view request returns nothing for it', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@ReadOnly'],
  }, async ({ browser, request }) => {
    test.setTimeout(500_000);
    const api = new OrderApi(request);
    // Capture the view requests the practice page itself sends (on 1715), then replay them for practice 1717.
    const reqs: string[] = [];
    const h = await openPractice(browser, request);
    h.p.on('request', (r) => { if (/increaseNotImplemented/.test(r.url())) reqs.push(r.url().split('therapios.de')[1]); });
    try {
      await h.p.getByText('Nachverfolgung', { exact: true }).first().click({ force: true });
      await h.p.getByText('Erhöhung nicht umgesetzt', { exact: true }).first().waitFor({ timeout: 120_000 }); await h.p.waitForTimeout(4000);
      await h.p.getByText('Erhöhung nicht umgesetzt', { exact: true }).first().click({ force: true });
      await h.p.getByText('Gewünschte Menge', { exact: true }).first().waitFor({ timeout: 60_000 }); await h.p.waitForTimeout(3000);
    } finally { await h.close(); }
    console.log(`  the page's view requests:\n    ${[...new Set(reqs.map((r) => decodeURIComponent(r)))].join('\n    ')}`);
    expect(reqs.length, 'the page asks the server for the view').toBeGreaterThan(0);
    const out: string[] = [];
    for (const r of [...new Set(reqs)]) {
      const replay = r.replace(/practice(%5B%5D|\[\])?=1715/g, 'practice$1=1717').replace(/practice\.id=1715/g, 'practice.id=1717');
      const accept = /^\/v2\//.test(replay) ? 'application/json' : 'application/ld+json';
      const body = await api.get(replay, accept);
      const n = Array.isArray(body) ? body.length : body.totalItems;
      out.push(`${decodeURIComponent(replay).slice(0, 160)} → ${n}`);
      expect(n, `AC6: ${decodeURIComponent(replay)}`).toBe(0);
    }
    const bare = (await api.get('/prescriptions?practice=1717&increaseNotImplemented=true&itemsPerPage=1', 'application/ld+json')).totalItems;
    console.log(`  replayed for practice 1717 (ZZ FT4018P17 V1, coordinates its FVOs):\n    ${out.join('\n    ')}\n  the bare filter without the page's parameters: ${bare}`);
  });
});
