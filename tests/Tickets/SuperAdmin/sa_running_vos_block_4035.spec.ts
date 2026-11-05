import { test, expect, type Page, type APIRequestContext } from '../../fixtures/session';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';
import { RunningVosBlock, BLOCK_FILL, BLOCK_EDGE, expectedDiag, normDash, type PaintedRow } from '../../../Pages/therapist/therapist.running-vos-block.page';

/**
 * RC 3.16 #4035 (PR #4052) — a patient's running VOs show as one block on the T Board v2.
 *
 * READ-ONLY: the board is opened as Super Admin on another therapist's board ("Therapeut:in wählen"), searched,
 * sorted, ticked and read; nothing is saved. Fixtures are the PM's (Karsten Jahns' board, Andreas Rosky's
 * "Geteilte VOs"). The tablet app (AC4's tablet half) runs the same board code but cannot be driven from a
 * browser — the web board is tested at the tablet's portrait width (800 px) instead.
 */
const KARSTEN = 'Karsten Jahns';
const SEMIBOLD = /SemiBold/;
const GREY = 'rgb(93, 93, 93)';

async function board(browser: any, api: APIRequestContext, therapist: string, width = 1280) {
  const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width, height: 900 } });
  const page: Page = await ctx.newPage();
  await new SaveRefreshPage(api, page).seedSession();
  const writes: string[] = [];
  page.on('request', (r) => { if (/api\.staging/.test(r.url()) && !['GET', 'OPTIONS'].includes(r.method()) && !/\/auth$|token\/refresh/.test(r.url())) writes.push(`${r.method()} ${r.url()}`); });
  const b = new RunningVosBlock(page);
  await b.open(therapist, width);
  return { page, b, writes, close: () => ctx.close() };
}

/** AC1's rules on one block (the rows of one patient, in screen order). */
function assertBlock(rows: PaintedRow[], running: any[], label: string) {
  const n = rows.length;
  expect(n, `${label}: one row per running VO`).toBe(running.length);
  for (let i = 1; i < n; i++) expect(Math.abs(rows[i].y - (rows[i - 1].y + rows[i - 1].h)), `${label}: rows adjacent (nothing inside the block)`).toBeLessThanOrEqual(2);
  expect(rows[0].chip, `${label}: chip on the first row`).toBe(`${n} laufende VOs`);
  for (const r of rows.slice(1)) expect(r.chip, `${label}: no chip on ${r.vo}`).toBeNull();
  expect(rows[0].nameFont, `${label}: bold name on the first row`).toMatch(SEMIBOLD);
  for (const r of rows.slice(1)) { expect(r.nameFont, `${label}: ${r.vo} name not bold`).not.toMatch(SEMIBOLD); expect(r.nameColor, `${label}: ${r.vo} name grey`).toBe(GREY); }
  const byNo = new Map(running.map((v) => [v.prescriptionId, v]));
  for (const r of rows) {
    expect(byNo.has(r.vo), `${label}: ${r.vo} is one of the patient's running VOs`).toBe(true);
    expect(normDash(r.diag), `${label}: ${r.vo} "ICD · Heilmittel"`).toBe(normDash(expectedDiag(byNo.get(r.vo))));
    expect(r.fill, `${label}: ${r.vo} block fill`).toBe(BLOCK_FILL);
    expect(r.edgeW, `${label}: ${r.vo} has a left edge`).toBe('3px');
  }
  expect(new Set(rows.map((r) => r.h)).size, `${label}: every row the same height`).toBe(1);
}

test.describe('#4035 a patient\'s running VOs show as one block', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  test.beforeAll(async ({ playwright }) => { api = await playwright.request.newContext(); });
  test.afterAll(async () => { await api?.dispose(); });

  test('AC1 — every patient with 2+ running VOs on Karsten\'s board is one block: chip, bold/grey name, "ICD · Heilmittel", one fill and edge, band below; AC6 counts unchanged', {
    tag: ['@SuperAdmin', '@RunningVosBlock4035', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(900_000);
    const { b, writes, close } = await board(browser, api, KARSTEN);
    try {
      const groups = b.groups();
      const blocks = groups.filter((g) => g.running.length >= 2);
      const vos = groups.reduce((s, g) => s + g.running.length, 0);
      const counts = await b.counts();
      console.log(`[#4035] Karsten: ${groups.length} active patients, ${vos} running VOs, ${blocks.length} with 2+ (sizes ${blocks.map((g) => g.running.length).join(',')}); painted header ${counts.activePatients}, tab ${counts.tab}, summary ${JSON.stringify(counts.summary)}`);
      // AC6: the header counts patients, the tab and the summary count VOs.
      expect(counts.activePatients, 'AC6: "Aktive Patienten" counts patients').toBe(groups.length);
      expect(counts.tab, 'AC6: "Meine VOs" counts VOs').toBe(vos);
      expect(counts.summary?.[1], 'AC6: summary "· N aktiv" counts VOs').toBe(vos);
      expect(blocks.length).toBeGreaterThan(5);

      // A one-VO patient (99641-1) for the plain-row baseline: no chip, no line, no block fill/edge, same height.
      await b.search('99641-1');
      const plain = (await b.rows()).find((r) => r.vo === '99641-1')!;
      console.log(`[#4035] plain row 99641-1: chip ${plain.chip}, line ${plain.diag}, fill ${plain.fill}, edge ${plain.edgeW} ${plain.edgeColor}, h ${plain.h}`);
      expect(plain.chip).toBeNull(); expect(plain.diag).toBeNull(); expect(plain.fill).not.toBe(BLOCK_FILL);

      for (const g of blocks) {
        await b.search(g.name);
        const rows = (await b.rows()).filter((r) => r.name === g.name);
        const bands = await b.bands();
        const last = rows[rows.length - 1];
        console.log(`[#4035] ${g.name}: ${rows.map((r) => `${r.vo} [${r.diag}]${r.chip ? ` chip "${r.chip}"` : ''} ${r.nameFont.includes('SemiBold') ? 'bold' : 'grey'} edge ${r.edgeColor}`).join(' | ')}; bands ${JSON.stringify(bands)}`);
        assertBlock(rows, g.running, g.name);
        expect(rows[0].h, `${g.name}: block rows as high as a plain row`).toBe(plain.h);
        // The band sits directly BELOW the last row, never between rows.
        for (const band of bands) expect(band.y, `${g.name}: band "${band.text}" below the block`).toBeGreaterThan(last.y + last.h - 2);
        if (bands.length) expect(bands[0].y - (last.y + last.h), `${g.name}: band directly below the last row`).toBeLessThan(40);
      }
      expect(writes, 'nothing saved').toEqual([]);
    } finally { await close(); }
  });

  test('AC1 "Each VO" — each row keeps its own checkbox and its own detail panel; the band opens and closes below the block', {
    tag: ['@SuperAdmin', '@RunningVosBlock4035', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { page, b, writes, close } = await board(browser, api, KARSTEN);
    try {
      await b.search('Konstantin Adam');
      const boxes = page.getByRole('checkbox', { name: 'Zeile auswählen' });
      await boxes.nth(0).click({ timeout: 15_000 });
      await expect(page.getByText(/^1 ausgewählt$/)).toBeVisible({ timeout: 15_000 });
      await boxes.nth(1).click({ timeout: 15_000 });
      await expect(page.getByText(/^2 ausgewählt$/)).toBeVisible({ timeout: 15_000 });
      console.log('[#4035] ticking the two block rows: "1 ausgewählt" then "2 ausgewählt"');
      await page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 10_000 });

      for (const [i, vo] of [[0, '1966-32'], [1, '1966-35']] as const) {
        await page.getByTestId('board-treatment-progress').nth(i).click({ timeout: 15_000 });
        await expect(page.getByText('Dokumentation (Behandlungsverlauf)', { exact: true })).toBeVisible({ timeout: 30_000 });
        // The window's header names the VO it belongs to ("VO NR." over the number).
        const other = vo === '1966-32' ? '1966-35' : '1966-32';
        await expect.poll(() => page.evaluate(([v, o]) => {
          const title = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === 'Dokumentation (Behandlungsverlauf)');
          let n = title as HTMLElement | null;
          while (n && n.getBoundingClientRect().height < 300) n = n.parentElement;
          const t = n?.textContent ?? '';
          return t.includes(v) && !t.includes(o) ? v : `${t.includes(v)}/${t.includes(o)}`;
        }, [vo, other]), { timeout: 30_000, message: `the window of row ${i + 1} names ${vo} and not ${other}` }).toBe(vo);
        console.log(`[#4035] row ${i + 1}: its own documentation window, "VO NR. ${vo}"`);
        await page.keyboard.press('Escape');
        await expect(page.getByText('Dokumentation (Behandlungsverlauf)', { exact: true })).toBeHidden({ timeout: 15_000 });
      }

      const band = page.getByText(/^2 vergangene VOs anzeigen$/);
      await band.click({ timeout: 15_000 });
      await expect(page.getByText(/^2 vergangene VOs ausblenden$/)).toBeVisible({ timeout: 15_000 });
      const rows = await b.rows();
      const open = (await b.bands())[0];
      const block = rows.filter((r) => ['1966-32', '1966-35'].includes(r.vo));
      const past = rows.filter((r) => ['1966-36', '1966-37'].includes(r.vo));
      console.log(`[#4035] band open: "${open.text}" at y ${open.y}; block ends ${block.at(-1)!.y + block.at(-1)!.h}; past rows ${past.map((r) => `${r.vo}@${r.y}`).join(', ')}`);
      expect(open.y).toBeGreaterThan(block.at(-1)!.y);
      for (const r of past) expect(r.y, `${r.vo} opens below the band`).toBeGreaterThan(open.y);
      await page.getByText(/^2 vergangene VOs ausblenden$/).click({ timeout: 15_000 });
      await expect(page.getByText(/^2 vergangene VOs anzeigen$/)).toBeVisible({ timeout: 15_000 });
      expect(writes, 'nothing saved').toEqual([]);
    } finally { await close(); }
  });

  test('AC2 — what a search hides: 3 running → block of 3; 1 of 3 hidden → block of 2; 1 of 2 hidden → plain row (band below when a past VO is on screen); both hidden → as today', {
    tag: ['@SuperAdmin', '@RunningVosBlock4035', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { b, close } = await board(browser, api, KARSTEN);
    try {
      const g = (name: RegExp) => b.groups().find((x) => name.test(x.name))!;
      // Row 1 is test 1 (Konstantin Adam). Row 2: 3 running, nothing hidden.
      await b.search('119600');
      let rows = (await b.rows()).filter((r) => /Langname/.test(r.name));
      console.log(`[#4035] "119600": ${rows.map((r) => `${r.vo}${r.chip ? ` [${r.chip}]` : ''}`).join(', ')}`);
      assertBlock(rows, g(/Langname/).running, 'row 2 (119600)');
      // Row 3: 3 running, one hidden by the search → block of 2.
      await b.search('119600-1');
      rows = (await b.rows()).filter((r) => /Langname/.test(r.name));
      console.log(`[#4035] "119600-1": ${rows.map((r) => `${r.vo}${r.chip ? ` [${r.chip}]` : ''}`).join(', ')}`);
      expect(rows.map((r) => r.vo).sort()).toEqual(['119600-1', '119600-10']);
      assertBlock(rows, g(/Langname/).running.filter((v: any) => v.prescriptionId !== '119600-2'), 'row 3 (119600-1)');
      // Row 4: 2 running, one hidden → plain row, no chip, no line, no block.
      await b.search('1966-32');
      rows = await b.rows();
      const one = rows.find((r) => r.vo === '1966-32')!;
      console.log(`[#4035] "1966-32": ${rows.map((r) => r.vo).join(', ')}; chip ${one.chip}, line ${one.diag}, fill ${one.fill}, edge ${one.edgeW} ${one.edgeColor}; bands ${JSON.stringify(await b.bands())}`);
      expect(rows.map((r) => r.vo)).toEqual(['1966-32']);
      expect(one.chip).toBeNull(); expect(one.diag).toBeNull(); expect(one.fill).not.toBe(BLOCK_FILL);
      // Row 4 with a past VO on screen: the band sits below the plain row.
      await b.search('119601-2');
      rows = await b.rows();
      const bands = await b.bands();
      const r2 = rows.find((r) => r.vo === '119601-2')!;
      console.log(`[#4035] "119601-2": ${rows.map((r) => r.vo).join(', ')}; chip ${r2.chip}; bands ${JSON.stringify(bands)}`);
      expect(r2.chip).toBeNull(); expect(r2.diag).toBeNull();
      expect(bands.map((x) => x.text)).toEqual(['1 vergangene VO anzeigen']);
      expect(bands[0].y).toBeGreaterThan(r2.y + r2.h - 2);
      // Row 5: both running hidden — the finished VO shows as today, no chip.
      await b.search('1966-36');
      rows = await b.rows();
      console.log(`[#4035] "1966-36": ${rows.map((r) => `${r.vo} chip ${r.chip}`).join(', ')}; header ${(await b.counts()).activePatients}`);
      expect(rows.every((r) => r.chip === null && r.diag === null)).toBe(true);
    } finally { await close(); }
  });

  test('AC3 — sorting never splits a block; the bold name and the chip move to the row that is first on screen', {
    tag: ['@SuperAdmin', '@RunningVosBlock4035', '@ReadOnly'],
  }, async ({ page: _p, browser }) => {
    test.setTimeout(400_000);
    const { page, b, close } = await board(browser, api, KARSTEN);
    try {
      for (const [q, name] of [['Kusz', 'Marcin Jacek Kusz'], ['Tablet FT3642', 'Tablet FT3642']] as const) {
        await b.search(q);
        const firsts: string[] = [];
        for (let click = 0; click < 2; click++) {
          await page.getByTestId('v2-header-prescriptionId').click({ timeout: 15_000 });
          await page.waitForTimeout(2500);
          await b.waitStable();
          const rows = (await b.rows()).filter((r) => r.name === name);
          const g = b.groups().find((x) => x.name === name)!;
          console.log(`[#4035] ${name}, VO-Nr. sort press ${click + 1}: ${rows.map((r) => `${r.vo}${r.chip ? ` [${r.chip}]` : ''}`).join(', ')}`);
          assertBlock(rows, g.running, `${name} sort ${click + 1}`);
          firsts.push(rows[0].vo);
        }
        expect(firsts[0], `${name}: the two directions put a different row first`).not.toBe(firsts[1]);
      }
    } finally { await close(); }
  });

  test('AC4 — narrow name column: the name is cut with an ellipsis, the chip stays whole (800 px = tablet portrait, and 1280 px)', {
    tag: ['@SuperAdmin', '@RunningVosBlock4035', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    for (const w of [800, 1280]) {
      const { b, close } = await board(browser, api, KARSTEN, w);
      try {
        for (const q of ['Langname', 'Kusz']) {
          await b.search(q);
          const first = (await b.rows()).find((r) => r.chip)!;
          console.log(`[#4035] ${w}px "${q}": "${first.name}" clipped ${first.nameClipped}; chip "${first.chip}" clipped ${first.chipClipped}`);
          expect(first.chipClipped, `${w}px ${q}: the chip stays complete`).toBe(false);
          if (q === 'Langname') expect(first.nameClipped, `${w}px: the long name is shortened`).toBe(true);
        }
      } finally { await close(); }
    }
  });

  test('AC5 — rows keep their own signals inside a block (amber + "TB fällig", green) and the block edge is drawn on the others; the block shows on "Geteilte VOs"', {
    tag: ['@SuperAdmin', '@RunningVosBlock4035', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    {
      const { b, close } = await board(browser, api, KARSTEN);
      try {
        await b.search('Sven Boehm');
        const rows = (await b.rows()).filter((r) => r.name === 'Sven Boehm');
        console.log(`[#4035] Sven Boehm: ${rows.map((r) => `${r.vo} edge ${r.edgeColor}${r.tbDue ? ' TB fällig' : ''} fill ${r.fill}`).join(' | ')}`);
        for (const r of rows) {
          expect(r.fill).toBe(BLOCK_FILL);
          if (r.tbDue) expect(r.edgeColor, `${r.vo}: its own amber edge`).not.toBe(BLOCK_EDGE); else expect(r.edgeColor, `${r.vo}: the block edge`).toBe(BLOCK_EDGE);
        }
        expect(rows.some((r) => r.tbDue) && rows.some((r) => !r.tbDue), 'the block mixes a due row and a plain one').toBe(true);
        const today = b.groups().flatMap((g) => g.running.length >= 2 ? g.running : []).filter((v: any) => v.hasActivityDatedToday);
        console.log(`[#4035] block rows treated today on Karsten's board: ${today.map((v: any) => v.prescriptionId).join(', ') || 'none today'}`);
      } finally { await close(); }
    }
    {
      const { page, b, close } = await board(browser, api, 'Andreas Rosky');
      try {
        await page.getByRole('tab', { name: /Geteilte VOs/ }).click({ timeout: 15_000 });
        await expect.poll(() => (b.shared ? 1 : 0), { timeout: 120_000 }).toBe(1);
        await page.waitForTimeout(4000);
        await b.search('Zia');
        const rows = (await b.rows()).filter((r) => /Zia/.test(r.name));
        const g = b.groups(b.shared).find((x) => /Zia/.test(x.name))!;
        console.log(`[#4035] Rosky "Geteilte VOs" ${g.name}: ${rows.map((r) => `${r.vo}${r.chip ? ` [${r.chip}]` : ''} edge ${r.edgeColor}${r.tbDue ? ' TB fällig' : ''}`).join(' | ')}`);
        expect(rows[0].chip).toBe(`${g.running.length} laufende VOs`);
        expect(rows.length).toBe(g.running.length);
        for (const r of rows) expect(r.fill).toBe(BLOCK_FILL);
        const own = rows.filter((r) => r.edgeColor !== BLOCK_EDGE);
        console.log(`[#4035]   rows with their own edge colour: ${own.map((r) => `${r.vo} ${r.edgeColor}`).join(', ') || 'none'}`);
      } finally { await close(); }
    }
  });
});
