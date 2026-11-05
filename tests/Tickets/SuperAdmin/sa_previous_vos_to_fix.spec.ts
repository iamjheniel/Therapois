import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';

/**
 * RC 3.16 #3901 (commit `7261f90372c` on `release/3.16.0`, "Ref #3901") — the VO form's "Vorherige VOs" card
 * marks a previous VO that is "Zur Korrektur" in creation or billing validation and not yet billed, and a
 * warning line above the list links each one into a new tab.
 *
 * The API half is one new field: `/v2/prescriptions` items carry `billed` (status Abgerechnet, in a SENT
 * billing run, or a PKV invoice that is not cancelled). It is re-derived here for EVERY VO that is
 * "Zur Korrektur" in either validation, from the three facts AC2 names.
 *
 * READ-ONLY. The VO forms are opened and read; the one save attempted (AC9) is intercepted in the browser
 * so it never reaches the server, and the typed change of AC5 is never saved.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const M_CREATION = 'Zur Korrektur (Erstellung)';
const M_BILLING = 'Zur Korrektur (Abrechnung)';

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' };
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: H, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const rows = (b: any): any[] => (Array.isArray(b) ? b : b.member ?? []);
  const vo = async (n: string) => rows(await get(`/prescriptions?itemsPerPage=1&prescriptionId[]=${encodeURIComponent(n)}`))[0];
  return { get, rows, vo };
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);

/** Opens a VO's edit form and waits for the Vorherige-VOs card to have loaded. */
async function openEdit(page: Page, id: number) {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`/vo-management/${id}/edit`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('vo-save').first().waitFor({ timeout: 120_000 });
  await expect(page.getByTestId('vo-context-previous-vos')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => page.getByTestId('vo-context-previous-vos').innerText(), { timeout: 60_000 }).toMatch(/\d{2}\.\d{2}\.\d{4}|keine/i);
}
/** The card's short list: one entry per VO number, with the pills that follow it. */
async function cardRows(page: Page): Promise<Record<string, string[]>> {
  const text = await page.getByTestId('vo-context-previous-vos').innerText();
  const out: Record<string, string[]> = {};
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  let current: string | null = null;
  for (const l of lines) {
    if (/^\d+-\d+$/.test(l)) { current = l; out[l] = []; continue; }
    if (current && !/^\d{2}\.\d{2}\.\d{4}$/.test(l)) out[current].push(l);
    if (/^\d{2}\.\d{2}\.\d{4}$/.test(l)) current = null;
  }
  return out;
}
const warningLine = async (page: Page) =>
  (await page.getByTestId('vo-previous-vos-to-fix').count()) ? (await page.getByTestId('vo-previous-vos-to-fix').innerText()).replace(/\s+/g, ' ').replace(/^[^A-Za-zÄÖÜ]+/, '').trim() : null; // drops the warning icon

test.describe('#3901 — "Vorherige VOs" marks VOs still "Zur Korrektur" and not billed', () => {
  test('AC1/AC2 (API) — `billed` agrees with Abgerechnet / sent billing run / live PKV invoice for every VO "Zur Korrektur"', {
    tag: ['@SuperAdmin', '@PreviousVosToFix', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(1_200_000);
    const a = await api(request);
    const all: any[] = [];
    for (const q of ['creationValidationStatus=for_fixing', 'validationStatus=for_fixing']) {
      for (let p = 1; ; p++) { const m = a.rows(await a.get(`/prescriptions?itemsPerPage=200&page=${p}&${q}`)); all.push(...m); if (m.length < 200) break; }
    }
    const byId = new Map(all.map((v) => [v.id, v]));
    const served = new Map<number, any>();
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += 40) {
      for (const v of a.rows(await a.get(`/v2/prescriptions?pagination=false&${ids.slice(i, i + 40).map((x) => `id[]=${x}`).join('&')}`))) served.set(v.id, v);
    }
    const sent = new Map(a.rows(await a.get('/billing_batches?itemsPerPage=500')).map((b: any) => [b['@id'], !!b.sentDate]));
    const wrong: string[] = []; const reasons = { abgerechnet: 0, sentRun: 0, livePkv: 0, archivedInSentRun: 0, copaymentOnly: 0, notSentPkvDraft: 0 };
    let marked = 0; let both = 0;
    for (const id of ids) {
      const v = byId.get(id);
      const inSent = a.rows(await a.get(`/prescription_billing_batches?itemsPerPage=50&prescription.id=${id}`)).some((l: any) => sent.get(l.billingBatch?.['@id'] ?? l.billingBatch));
      // `invoiceType` is only serialized in the invoice-list group (#3604).
      const inv = a.rows(await a.get(`/invoices?itemsPerPage=50&prescription=${id}&groups[]=invoice-list:read`));
      const livePkv = inv.some((x: any) => x.invoiceType === 'pkv' && x.status !== 'cancelled');
      const billed = v.treatmentStatus === 'Abgerechnet' || inSent || livePkv;
      if (v.treatmentStatus === 'Abgerechnet') reasons.abgerechnet++;
      if (inSent) reasons.sentRun++;
      if (inSent && v.treatmentStatus === 'Archiviert') reasons.archivedInSentRun++;
      if (livePkv) reasons.livePkv++;
      if (livePkv && inv.some((x: any) => x.invoiceType === 'pkv' && x.status === 'not_sent')) reasons.notSentPkvDraft++;
      if (!billed && inv.some((x: any) => x.invoiceType === 'copayment' && x.status !== 'cancelled')) reasons.copaymentOnly++;
      if (!billed) marked++;
      if (!billed && v.creationValidationStatus === 'for_fixing' && v.validationStatus === 'for_fixing') both++;
      if (served.get(id)?.billed !== billed) wrong.push(`${v.prescriptionId}: served billed=${served.get(id)?.billed}, derived ${billed} (status ${v.treatmentStatus}, sent run ${inSent}, live PKV ${livePkv})`);
    }
    console.log(`  ${ids.length} VOs "Zur Korrektur" (creation ${all.filter((v) => v.creationValidationStatus === 'for_fixing').length}, billing ${all.filter((v) => v.validationStatus === 'for_fixing').length}); billed ${ids.length - marked} → ${marked} marked (${both} with both markers)`);
    console.log(`  billed because: Abgerechnet ${reasons.abgerechnet}, sent billing run ${reasons.sentRun} (${reasons.archivedInSentRun} of them Archiviert), live PKV invoice ${reasons.livePkv} (${reasons.notSentPkvDraft} a not-sent draft); marked although they hold a live copayment invoice: ${reasons.copaymentOnly}`);
    for (const w of wrong) console.log(`    ✘ ${w}`);
    expect(reasons.archivedInSentRun, 'AC2 bullet 2 is exercised (archived VO in a sent run)').toBeGreaterThan(0);
    expect(reasons.livePkv, 'AC2 bullet 3 is exercised').toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });

  test('AC1/AC3/AC6/AC7 (edit) — Edit 7121-6: 7121-4 and 7121-5 marked "Zur Korrektur (Erstellung)", 7121-3 not, the line names both, "Alle N anzeigen" shows the markers too', {
    tag: ['@SuperAdmin', '@PreviousVosToFix', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const six = await a.vo('7121-6');
    await openEdit(page, six.id);
    const rows = await cardRows(page);
    const line = await warningLine(page);
    console.log(`  card: ${JSON.stringify(rows)}`);
    console.log(`  warning line: "${line}"`);
    expect(line).toBe('Vorherige VOs zur Korrektur: 7121-4, 7121-5');
    expect(rows['7121-4']).toContain(M_CREATION);
    expect(rows['7121-5']).toContain(M_CREATION);
    expect(rows['7121-3'] ?? [], '7121-3 (validated) carries no marker').not.toContain(M_CREATION);
    expect(Object.keys(rows), 'AC7: the VO being edited is not listed').not.toContain('7121-6');
    // AC8: 7121-6 has a scan, so the form shows it on the right and the card (with its line and markers)
    // moves under the section list on the left (#3896).
    const scan = await page.getByText(/^Verordnungsbild - /).first().boundingBox();
    const card = (await page.getByTestId('vo-context-previous-vos').boundingBox())!;
    const sections = (await page.getByText('ABSCHNITTE', { exact: true }).or(page.getByText('Abschnitte', { exact: true })).first().boundingBox())!;
    console.log(`  AC8: scan shown at x ${Math.round(scan?.x ?? -1)}; card at x ${Math.round(card.x)}, y ${Math.round(card.y)}; section list at x ${Math.round(sections.x)}`);
    expect(scan, 'the scan is shown').not.toBeNull();
    expect(Math.abs(card.x - sections.x), 'AC8: the card sits in the section-list column').toBeLessThan(40);
    expect(card.x, 'AC8: …left of the scan').toBeLessThan(scan!.x);
    // AC6: the full table.
    await page.getByTestId('vo-previous-vos-show-all').click({ timeout: 15_000 });
    const dialog = page.locator('[role="dialog"]').last();
    await expect(dialog).toContainText('7121-1', { timeout: 30_000 });
    const table = (await dialog.innerText()).replace(/\s+/g, ' ');
    console.log(`  "Alle anzeigen": ${table.slice(0, 600)}`);
    expect((table.match(new RegExp(M_CREATION.replace(/[()]/g, '\\$&'), 'g')) ?? []).length, 'two markers in the table').toBe(2);
    expect(table).not.toContain('7121-6');
  });

  test('AC4/AC5 — a VO number in the line opens that VO in a NEW tab; the form typed into stays as it was', {
    tag: ['@SuperAdmin', '@PreviousVosToFix', '@ReadOnly'],
  }, async ({ page, context, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const six = await a.vo('7121-6'); const four = await a.vo('7121-4');
    await openEdit(page, six.id);
    // Type into a free-text field without saving (the form is never saved).
    const box = page.locator('textarea:visible, input[type="text"]:visible:not([readonly])').filter({ hasNot: page.locator('[disabled]') }).first();
    const before = await box.inputValue();
    await box.click();
    await box.press('End');
    await box.type(' QA3901', { delay: 20 });
    const typed = await box.inputValue();
    const urlBefore = page.url();
    const [tab] = await Promise.all([
      context.waitForEvent('page', { timeout: 30_000 }),
      page.getByTestId(`vo-previous-vos-to-fix-link-${four.id}`).click(),
    ]);
    await tab.waitForLoadState('domcontentloaded');
    console.log(`  clicked 7121-4 → new tab ${tab.url()}; original tab ${page.url()}, field "${before}" → "${await box.inputValue()}"`);
    expect(tab.url(), 'AC4: the new tab is 7121-4\'s edit page').toContain(`/vo-management/${four.id}/edit`);
    expect(page.url(), 'AC5: the form stays where it was').toBe(urlBefore);
    expect(await box.inputValue(), 'AC5: what was typed is still there').toBe(typed);
    await tab.close();
  });

  test('AC7 (create) — "VO erstellen" for patient 7121: after "Weiter" the card lists 7121-4, -5, -6, all marked', {
    tag: ['@SuperAdmin', '@PreviousVosToFix', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/vo-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vo-patient-select').click({ timeout: 120_000 });
    const search = page.locator('input:visible').last();
    await search.fill('Jakob Wagner');
    await page.getByText(/ID:? ?7121\b/).first().click({ timeout: 60_000 });
    await page.getByTestId('vo-step-continue').click({ timeout: 30_000 });
    await expect(page.getByTestId('vo-context-previous-vos')).toBeVisible({ timeout: 120_000 });
    await expect.poll(() => warningLine(page), { timeout: 60_000 }).not.toBeNull();
    const rows = await cardRows(page);
    const line = await warningLine(page);
    console.log(`  create, patient 7121: card ${JSON.stringify(rows)}; line "${line}"`);
    expect(line).toBe('Vorherige VOs zur Korrektur: 7121-4, 7121-5, 7121-6');
    for (const n of ['7121-4', '7121-5', '7121-6']) expect(rows[n] ?? [], `${n} marked`).toContain(M_CREATION);
  });

  test('AC1 rows 2–4 — billing marker (8033-2 → 8033-1), both markers (4823-6 → 4823-5), billed VO unmarked (9246-2 → 9246-1)', {
    tag: ['@SuperAdmin', '@PreviousVosToFix', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    const cases: { open: string; prev: string; want: string[]; why: string }[] = [
      { open: '8033-2', prev: '8033-1', want: [M_BILLING], why: 'billing "Zur Korrektur", not billed' },
      { open: '4823-6', prev: '4823-5', want: [M_CREATION, M_BILLING], why: 'both "Zur Korrektur", not billed' },
      { open: '9246-2', prev: '9246-1', want: [], why: 'creation "Zur Korrektur" but billed (archived in a sent billing run)' },
    ];
    for (const c of cases) {
      const prev = await a.vo(c.prev); const open = await a.vo(c.open);
      const served = a.rows(await a.get(`/v2/prescriptions?pagination=false&id[]=${prev.id}`))[0];
      console.log(`  ${c.prev}: creation ${prev.creationValidationStatus}, billing ${prev.validationStatus}, status ${prev.treatmentStatus}, billed ${served?.billed} — ${c.why}`);
      if (!open) { console.log(`    ${c.open} does not exist — skipped`); continue; }
      await openEdit(page, open.id);
      const rows = await cardRows(page);
      const pills = (rows[c.prev] ?? []).filter((p) => p.startsWith('Zur Korrektur'));
      const line = await warningLine(page);
      console.log(`    edit ${c.open}: ${c.prev} → ${JSON.stringify(rows[c.prev])}; line "${line}"`);
      expect(rows[c.prev], `${c.prev} is listed`).toBeTruthy();
      expect(pills.sort(), `${c.prev}: markers`).toEqual([...c.want].sort());
      if (c.want.length) expect(line ?? '', 'the line names it').toContain(c.prev);
      else expect(line ?? '', 'a billed VO is not in the line').not.toContain(c.prev);
    }
  });

  test('AC9 — the markers only inform: Save on a VO whose previous VOs are marked still sends the save (intercepted, nothing written)', {
    tag: ['@SuperAdmin', '@PreviousVosToFix', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const three = await a.vo('7121-3'); // validated itself; its previous VOs 7121-4/-5/-6 are marked
    const saves: string[] = [];
    await page.route(new RegExp(`/prescriptions/${three.id}$`), async (route) => {
      if (route.request().method() === 'PATCH' || route.request().method() === 'PUT') { saves.push(route.request().method()); return route.abort(); }
      return route.continue();
    });
    await openEdit(page, three.id);
    const line = await warningLine(page);
    console.log(`  7121-3: line "${line}", footer "${(await page.evaluate(() => document.body.innerText.match(/Bereit zum Speichern|\d+ Prüfungen? offen[^\n]*/)?.[0] ?? '')) }"`);
    expect(line ?? '').toContain('7121-4');
    await page.getByTestId('vo-save').click({ timeout: 15_000 });
    await expect.poll(() => saves.length, { timeout: 60_000, message: 'the form sent its save' }).toBeGreaterThan(0);
    console.log(`  Save sent ${saves.join(', ')} (aborted in the browser)`);
  });
});
