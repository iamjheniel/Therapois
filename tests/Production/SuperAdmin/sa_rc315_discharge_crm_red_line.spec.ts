import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { pdfPages, pdfDocText, pdfPageCount } from '../../../Pages/util/pdf-layout';

/**
 * RC 3.15 on PRODUCTION — #3885 (discharge VOs leave "Heute bestellen" and the automatic ordering
 * rule) and #3886 (the Vorabinformation's red "Dies ist keine Rechnung" line). Both verified on
 * staging first.
 *
 * STRICTLY READ-ONLY. GETs plus the `/auth` login; the CRM start page is loaded and read, and a request
 * listener fails that test on any write. #3886's staging test GENERATED fresh letters — a write — so
 * here the letters real users generated are read from the archive instead. That is also stronger
 * evidence for AC4 ("only letters generated after this ticket ships"): the archive shows the cutover.
 *
 * DEPLOY: the archive dates it to the hour — notice 12198 (2026-10-09 08:37 UTC) is the last with the
 * old line, 12199 (09:31) the first with the new. That agrees with #3722's first Verloren sweep.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const CUTOVER = '2026-10-09T09:31';
const NEW_LINE = 'Dies ist keine Rechnung - bitte noch kein Geld überweisen';
const OLD_LINE = '- Keine Rechnung -';
const GREY_BOX = 'Bitte überweisen Sie noch kein Geld';
const TITLE = 'Vorabinformation über beginnende Heilmittelbehandlung';

/** Red as a predicate: the template says #c00000, the renderer emits #c50000 (#3886 staging). */
const isRed = (c?: number[]) => !!c && c[0] > 0.5 && c[1] < 0.2 && c[2] < 0.2;
const hex = (c?: number[]) => (c ? '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('') : 'none');

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 4 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token;
    else await new Promise((z) => setTimeout(z, 6_000));
  }
  expect(token, 'logged in').toBeTruthy();
  return async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 3) { await new Promise((z) => setTimeout(z, 3_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
}

async function readLetter(request: APIRequestContext, url: string) {
  const res = await request.get(url, { timeout: 120_000 });
  expect(res.ok(), 'the stored PDF downloads').toBe(true);
  const buf = Buffer.from(await res.body());
  const runs: any[] = pdfPages(buf)[0]?.runs ?? [];
  const title = runs.find((r) => r.text.includes(TITLE));
  // The line UNDER the title, found by position — never by searching for the expected text.
  const line = runs.filter((r) => title && r.y < title.y && r.text.trim()).sort((a, b) => b.y - a.y)[0];
  return { pages: pdfPageCount(buf), text: pdfDocText(buf).replace(/\s+/g, ' '), title, line, runs };
}

test.describe('RC 3.15 #3885 + #3886 — production, read-only', () => {
  // ─────────────────────────── #3886 ───────────────────────────

  test('#3886 AC1/AC3 — every Vorabinformation generated since the deploy carries the red line, the title stays black, one page', {
    tag: ['@SuperAdmin', '@ProdRc315RedLine', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const get = await api(request);
    const rows = (await get('/pre_treatment_notices?itemsPerPage=60&order%5BcreatedAt%5D=desc')).member.filter((r: any) => r.signedFileUrl);
    const after = rows.filter((r: any) => r.createdAt >= CUTOVER);
    expect(after.length, 'letters generated since the deploy exist to read').toBeGreaterThan(0);
    let blanko = 0; let standard = 0;
    for (const r of after) {
      const l = await readLetter(request, r.signedFileUrl);
      const kind = l.text.includes(GREY_BOX) ? 'standard' : 'blanko';
      kind === 'standard' ? standard++ : blanko++;
      console.log(`  notice ${r.id} ${r.createdAt.slice(0, 16)} ${kind}: "${l.line?.text}" ${hex(l.line?.color)} ${l.line?.size}pt ${String(l.line?.font).split('+').pop()} | title ${hex(l.title?.color)} ${l.title?.size}pt | gap ${(l.title.y - l.line.y).toFixed(2)} | ${l.pages}p`);
      expect(l.line?.text.trim(), `AC1: notice ${r.id} — the new line directly under the title`).toBe(NEW_LINE);
      expect(isRed(l.line?.color), 'AC1: red').toBe(true);
      expect(isRed(l.title?.color), 'and the title is NOT red, which is what makes "red" a measurement').toBe(false);
      expect(l.line.size, 'AC1: same size as the title').toBe(l.title.size);
      expect(String(l.line.font), 'AC1: bold').toMatch(/Bold/);
      expect(l.text, 'the old line is gone').not.toContain(OLD_LINE);
      expect(l.pages, 'AC3: still one page').toBe(1);
      // No other run on the page is red — the change is that one line.
      expect(l.runs.filter((x: any) => isRed(x.color)).map((x: any) => x.text.trim()).filter(Boolean)).toEqual([NEW_LINE]);
    }
    console.log(`  ${after.length} letters since the deploy: ${standard} standard (grey-box sentence intact), ${blanko} Blanko`);
    expect(standard, 'AC2: the standard letter is covered').toBeGreaterThan(0);
  });

  test('#3886 AC4 — the archive cutover: letters before the deploy keep the old black line, unchanged', {
    tag: ['@SuperAdmin', '@ProdRc315RedLine', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const get = await api(request);
    const rows = (await get('/pre_treatment_notices?itemsPerPage=60&order%5BcreatedAt%5D=desc')).member.filter((r: any) => r.signedFileUrl);
    const before = rows.filter((r: any) => r.createdAt < CUTOVER).slice(0, 8);
    for (const r of before) {
      const l = await readLetter(request, r.signedFileUrl);
      expect(l.line?.text.trim(), `notice ${r.id} (${r.createdAt.slice(0, 16)}) still carries the old line`).toBe(OLD_LINE);
      expect(isRed(l.line?.color), 'in black').toBe(false);
    }
    console.log(`  newest pre-deploy notice ${before[0].id} (${before[0].createdAt.slice(0, 16)}); ${before.length} read, all old and black`);
  });

  test('#3886 AC2 — the Honorarvereinbarung keeps "- Keine Rechnung -" (no post-deploy one exists yet: ARMED)', {
    tag: ['@SuperAdmin', '@ProdRc315RedLine', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const get = await api(request);
    const docs = (await get('/document_center/documents?type=hv&itemsPerPage=30')).member
      .filter((d: any) => d.contentUrl).sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const after = docs.filter((d: any) => String(d.createdAt) >= CUTOVER);
    console.log(`  newest fee agreement ${docs[0]?.documentId} at ${String(docs[0]?.createdAt).slice(0, 16)}; created since the deploy: ${after.length}`);
    for (const d of after) {
      const res = await request.get(d.contentUrl, { timeout: 120_000 });
      const text = pdfDocText(Buffer.from(await res.body())).replace(/\s+/g, ' ');
      expect(text.includes(NEW_LINE), `fee agreement ${d.documentId} did NOT take the new line`).toBe(false);
    }
    // Until a post-deploy one exists, the template on the release is the evidence (read from the repo).
  });

  // ─────────────────────────── #3885 ───────────────────────────

  test('#3885 AC1/AC3 — the opt-in filters partition Bestellen exactly; the tab holds what the exclusion removes', {
    tag: ['@SuperAdmin', '@ProdRc315DischargeCrm', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const get = await api(request);
    const total = async (q: string) => (await get(`/prescriptions?itemsPerPage=1&${q}`)).totalItems as number;
    const book = await total('');
    expect(await total('zzzNotAFilter=1'), 'control: an unknown key is ignored').toBe(book);
    const order = await total('followupStatus=order');
    const orderExcl = await total('followupStatus=order&excludeDischargeVos=true');
    const tab = (await get('/prescriptions?itemsPerPage=100&dischargeOrdering=true')).member;
    const tabOrder = tab.filter((v: any) => v.followupStatus === 'order');
    console.log(`  Bestellen ${order}, without discharge VOs ${orderExcl}; Entlassmanagement tab ${tab.length}: ${tab.map((v: any) => `${v.prescriptionId}:${v.followupStatus ?? '-'}`).join(' ')}`);
    expect(orderExcl, 'the exclusion narrows').toBeLessThan(order);
    expect(order - orderExcl, 'and removes exactly the discharge VOs the tab lists in Bestellen').toBe(tabOrder.length);
    expect(tab.every((v: any) => v.isDischargeManagement === true)).toBe(true);
  });

  test('#3885 AC1/AC2/AC7 — the CRM start page: order cards exclude discharge VOs, follow-up cards do not; discharge-only practices are off "Heute bestellen"', {
    tag: ['@SuperAdmin', '@ProdRc315DischargeCrm', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(400_000);
    const get = await api(request);
    const reqs: string[] = []; const writes: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(API)) return;
      if (r.method() !== 'GET' && !r.url().endsWith('/token/refresh')) writes.push(`${r.method()} ${r.url()}`);
      reqs.push(decodeURIComponent(r.url().slice(API.length)).replace(/\+/g, ' '));
    });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/Heute bestellen/).first().waitFor({ timeout: 240_000 });
    await expect.poll(() => reqs.filter((u) => u.startsWith('/prescriptions/count')).length, { timeout: 120_000 }).toBeGreaterThanOrEqual(5);
    const counts = reqs.filter((u) => u.startsWith('/prescriptions/count'));
    const orderCards = counts.filter((u) => u.includes('followupStatus=order&'));
    const followCards = counts.filter((u) => /pendingFollowUp=true|followupStatus\[\]=ordered/.test(u));
    console.log(`  order cards: ${orderCards.length}, follow-up cards: ${followCards.length}`);
    expect(orderCards.length, 'both order cards').toBe(2);
    expect(orderCards.every((u) => u.includes('excludeDischargeVos=true')), 'AC1: the order cards leave discharge VOs out').toBe(true);
    expect(followCards.length).toBe(2);
    expect(followCards.some((u) => u.includes('excludeDischargeVos')), 'AC7: the follow-up cards keep counting them').toBe(false);
    expect(counts.some((u) => u.includes('dischargeOrdering=true')), '#3884\'s tab count').toBe(true);

    // AC1/AC2 on the list itself: a practice whose only Bestellen VOs are discharge VOs is not listed;
    // one with other admin-ordered VOs stays. Fixtures are re-derived, never assumed.
    const list = await get('/v2/practices?page=1&itemsPerPage=500&practiceTodayOrder=true&hasCrmPrescriptions=true');
    const listed = new Set((Array.isArray(list) ? list : list.member).map((p: any) => p.id));
    const tab = (await get('/prescriptions?itemsPerPage=100&dischargeOrdering=true')).member.filter((v: any) => v.followupStatus === 'order');
    const practiceOf = (v: any) => Number(String(v.practice?.['@id'] ?? v.practice?.id ?? v.practice).match(/(\d+)$/)?.[1]);
    let dischargeOnly = 0; let mixed = 0;
    for (const pid of [...new Set(tab.map(practiceOf))]) {
      const vos = (await get(`/prescriptions?practice.id=${pid}&followupStatus=order&itemsPerPage=100`)).member;
      const otherAdmin = vos.filter((v: any) => v.isDischargeManagement !== true && v.orderingStatus === 'By Admin');
      console.log(`  practice ${pid}: ${vos.length - otherAdmin.length} discharge/self-ordered + ${otherAdmin.length} other admin-ordered in Bestellen → listed ${listed.has(pid)}`);
      if (!otherAdmin.length) { dischargeOnly++; expect(listed.has(pid), `AC2: practice ${pid} is due only through discharge VOs and must not be on "Heute bestellen"`).toBe(false); }
      else { mixed++; }
    }
    expect(dischargeOnly, 'at least one discharge-only practice exercised').toBeGreaterThan(0);
    expect(writes, 'the CRM page only read').toEqual([]);
  });

  test('#3885 AC4 — the automatic ordering rule has set no discharge VO to Bestellen since the deploy (data-gated)', {
    tag: ['@SuperAdmin', '@ProdRc315DischargeCrm', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const get = await api(request);
    // The rule only fires on a discharge VO whose Folge-VO status is EMPTY. Production has none open
    // today (the tab lists only "order"), so this is an armed guard rather than a demonstration.
    const tab = (await get('/prescriptions?itemsPerPage=100&dischargeOrdering=true')).member;
    let automatic = 0;
    for (const v of tab) {
      const logs = (await get(`/prescription_logs?prescription=${v.id}&itemsPerPage=300`)).member;
      automatic += logs.filter((l: any) => l.createdAt >= CUTOVER && l.meta?.field === 'followupStatus' && l.newValue === 'order' && l.meta?.type === 'automatic' && !String(l.reason ?? l.meta?.reason ?? '').startsWith('Entlassmanagement-VO')).length;
    }
    const empty = tab.filter((v: any) => !v.followupStatus).length;
    console.log(`  open discharge VOs ${tab.length}, with an empty status ${empty}; automatic frequency-rule "order" since the deploy: ${automatic}`);
    expect(automatic).toBe(0);
  });
});
