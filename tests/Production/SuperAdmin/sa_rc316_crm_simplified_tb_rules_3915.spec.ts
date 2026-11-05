import { test, expect, type Browser, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.16 on PRODUCTION — epic #3915 "CRM — Simplified View and TB Rules" and its four sub-tickets:
 *   #3916 columns per tab + a "Kritische Nachverfolgung" tab, cards stop filtering, default order per tab
 *   #3917 "Max. Verzögerung Bestellung" on "Heute bestellen"
 *   #3961 a VO waits for a TB only when BOTH its switch and its practice require one
 *   #3962 an automatic TB for an expired, untreated VO that is ordered again
 * Verified on staging first (`tests/Staging/SuperAdmin/sa_crm_simplified_tb_rules.spec.ts`).
 *
 * STRICTLY READ-ONLY. API calls are GETs plus the `/auth` login and the app's own `/token/refresh`. The
 * browser context answers ANY other request to the API itself (418, never reaching production) and each UI
 * test fails if one was attempted. Tabs and cards are clicked; nothing is saved, postponed or toggled.
 *
 * NOT checkable without writing, and therefore left to staging: #3961 AC3 (toggling "TB zwingend
 * erforderlich"), #3961 AC5 (documenting a treatment), #3917's live postponement, and #3962's expiry paths.
 */

const API = 'https://api.app.therapios.de';
const APP = 'https://app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const ALLOWED = /\/(auth|token\/refresh)$/;
const CARD_BASE = 'followupStatus=order&orderingStatus=By%20Admin&exists[practice]=true&excludeSelfManaged=true&excludeDischargeVos=true';
/** The first CRM Activity Report day computed under #3961's rule (the report moves from 162 to 64 waiting overnight). */
const RULE_DAY = '2026-10-20';

let token = '';
async function login() {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${API}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(SA) }).catch(() => null);
    if (!r || r.status === 429) { await new Promise((z) => setTimeout(z, 15_000)); continue; }
    expect(r.status, 'signs in').toBe(200);
    return (await r.json()) as { token: string; refresh_token: string };
  }
  throw new Error('no login');
}
async function get(path: string): Promise<any> {
  if (!token) token = (await login()).token;
  for (let i = 0; ; i++) {
    const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } }).catch(() => null);
    if ((!r || r.status >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
    if (r!.status === 401 && i < 5) { token = (await login()).token; continue; }
    expect(r!.status, `GET ${path}`).toBe(200);
    return r!.json();
  }
}
async function all(path: string, per = 200): Promise<any[]> {
  const out: any[] = [];
  for (let p = 1; ; p++) {
    const b = await get(`${path}${path.includes('?') ? '&' : '?'}itemsPerPage=${per}&page=${p}`);
    const m = Array.isArray(b) ? b : b.member;
    out.push(...m);
    if (!m.length || (b.totalItems !== undefined ? out.length >= b.totalItems : m.length < per)) break;
  }
  return out;
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);
const signed = (a: any) => a.type !== 'pause' && a.treatmentType !== 'planned' && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature);
const berlinDay = (iso: string | Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(iso));
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
const criticalCardQ = () => {
  const before = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  return `followupStatus[]=ordered&followupStatus[]=tracking&orderingStatus=By%20Admin&orderedDate[strictly_before]=${before}&exists[practice]=true&excludeSelfManaged=true`;
};

/** A fresh browser signed in as the Super Admin on /crm; every API write is answered in the browser and recorded. */
async function crm(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, baseURL: APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${API}/**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'OPTIONS' || ALLOWED.test(new URL(r.url()).pathname)) return route.continue();
    blocked.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  const page = await ctx.newPage();
  const lists: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/v2/practices?')) lists.push(decodeURIComponent(r.url().split('/v2/practices?')[1])); });
  await seedRefreshToken(page, (await login()).refresh_token, { once: true });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Flow', { exact: true }).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  lists.length = 0;
  await page.goto('/crm', { waitUntil: 'domcontentloaded' });
  await page.getByText(/Heute bestellen/).first().waitFor({ timeout: 240_000 });
  await expect.poll(() => lists.length, { timeout: 120_000 }).toBeGreaterThan(0);
  return { ctx, page, blocked, lists };
}

/** Painted header leaves between "Name der Praxis" and "Details" on the visible tab. */
async function headers(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const l = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).offsetParent)
      .map((e) => (e.textContent || '').trim()).filter(Boolean);
    const i = l.indexOf('Name der Praxis'); const j = l.indexOf('Details', i);
    return l.slice(i, j + 1).filter((t) => /[A-Za-zÄÖÜäöü]/.test(t));
  });
}

const SHARED_FRONT = ['Name der Praxis', 'Telefon', 'Region', 'Arzt'];
const SHARED_BACK = ['Letzte Aktivität', 'Nächste Aktivität', 'Details'];
const TABS: { tab: string; middle: string[]; order: string }[] = [
  { tab: 'Heute bestellen', middle: ['Ausstehende Bestellungen', 'Max. Verzögerung Bestellung', 'Gesamt VOs', 'Tage seit letzter Bestellung', 'Vorlaufzeit'], order: 'order[maxOrderDelay]=desc' },
  { tab: 'Heute nachverfolgen', middle: ['Sprechzeiten heute', 'Ausstehende Folge-VOs', 'Zur Korrektur', 'Gesamt VOs'], order: 'order[pendingFollowUps]=desc' },
  { tab: 'Kritische Nachverfolgung', middle: ['Kritische Nachverfolgungen', 'Gesamt VOs'], order: 'order[criticalFollowUpsCount]=desc' },
  { tab: 'Geplant', middle: ['Gesamt VOs'], order: 'order[nextActivityDate]=asc' },
  { tab: 'Mit Problemen', middle: ['Gesamt VOs', 'Probleme'], order: 'order[activeIssuesCount]=desc' },
  { tab: 'Alle', middle: ['Gesamt VOs'], order: 'order[name]=asc' },
];

test.describe('RC 3.16 on production — #3915 CRM simplified view and TB rules (read-only)', () => {
  test.describe.configure({ mode: 'serial' });

  test('deployment — production serves 3.16.0 and the bundle carries the new tab and column', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async () => {
    const status = await (await fetch(`${API}/status`)).json();
    console.log(`  /status ${JSON.stringify(status)}`);
    expect(status.version).toBe('3.16.0');
    const html = await (await fetch(`${APP}/`)).text();
    const entry = html.match(/\/_expo\/static\/js\/web\/entry-[a-f0-9]+\.js/)![0];
    const js = await (await fetch(`${APP}${entry}`)).text();
    const esc = (s: string) => s.replace(/[^\x00-\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16)}`);
    for (const s of ['Kritische Nachverfolgung', 'Max. Verzögerung Bestellung', 'Bestellungen warten auf TB'])
      expect(js.includes(s) || js.includes(esc(s)), `bundle ${entry} carries "${s}"`).toBe(true);
  });

  // ─────────────────────────── #3916 / #3917 on screen ───────────────────────────

  test('#3916 AC1/AC2/AC4/AC9 + #3917 AC4/AC6 — tab row, columns per tab, removed columns gone, default order per tab', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    const { ctx, page, blocked, lists } = await crm(browser);
    const readRow = () => page.evaluate(() => [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0)
      .map((e) => (e.textContent || '').trim()).filter((t) => /^(Heute bestellen|Entlassmanagement|Heute nachverfolgen|Kritische Nachverfolgung|Geplant|Mit Problemen|Alle) \(\d+\)$/.test(t)));
    await expect.poll(async () => (await readRow()).length, { timeout: 180_000 }).toBe(7);
    const tabRow = await readRow();
    console.log(`  ${tabRow.join(' · ')}`);
    expect(tabRow.map((t) => t.replace(/ \(\d+\)$/, '')), 'AC4: the tab row').toEqual(['Heute bestellen', 'Entlassmanagement', 'Heute nachverfolgen', 'Kritische Nachverfolgung', 'Geplant', 'Mit Problemen', 'Alle']);
    expect(lists[0], '#3917 AC6: the start tab opens on the longest wait').toContain('order[maxOrderDelay]=desc');
    const critBadge = Number(tabRow.find((t) => t.startsWith('Kritische'))!.match(/\((\d+)\)/)![1]);
    expect(critBadge, 'AC4: the new tab badge = the practices with a critical VO').toBe((await get('/practices/count?pagination=false&hasCriticalFollowUps=true')).totalItems);

    for (const t of TABS) {
      const mark = lists.length;
      if (t.tab !== 'Heute bestellen') {
        await page.getByText(new RegExp(`^${t.tab} \\(\\d+\\)$`)).first().click({ timeout: 30_000 });
        await expect.poll(() => lists.length, { timeout: 120_000 }).toBeGreaterThan(mark);
      }
      const want = [...SHARED_FRONT, ...t.middle, ...SHARED_BACK];
      await expect.poll(() => headers(page), { timeout: 120_000, message: `AC1: ${t.tab} columns` }).toEqual(want);
      const opened = t.tab === 'Heute bestellen' ? lists[0] : lists.slice(mark).at(-1)!;
      expect(opened, `AC9: ${t.tab} opens sorted`).toContain(t.order);
      const head = await headers(page);
      for (const gone of ['Ausgestellt − Bestellt', 'Ausgestellt - Bestellt', 'Erhalten − Bestellt', 'Erhalten - Bestellt', 'Fachrichtung']) {
        expect(head, `AC2: "${gone}" is gone from ${t.tab}`).not.toContain(gone);
      }
      console.log(`  ${t.tab}: ${head.join(' | ')}  ← ${t.order}`);
    }
    await page.screenshot({ path: test.info().outputPath('crm-alle.png') });
    expect(blocked, 'no write was attempted').toEqual([]);
    await ctx.close();
  });

  test('#3916 AC8 — clicking a card leaves the list and the active tab as they were', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const { ctx, page, blocked, lists } = await crm(browser);
    await page.waitForTimeout(5_000);
    const firstRow = async () => page.evaluate(() => { const l = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0).map((e) => (e.textContent || '').trim()); const i = l.indexOf('Details'); return l.slice(i + 1, i + 3).join(' | '); });
    const before = await firstRow();
    let clicked = 0;
    for (const card of ['Ausstehende Bestellungen', 'Bestellungen warten auf TB', 'Ausstehende Folge-VOs', 'Kritische Nachverfolgungen', 'Aktive Probleme']) {
      const mark = lists.length;
      const target = page.getByText(card, { exact: true }).first();
      if (!(await target.count())) continue;
      await target.click({ timeout: 20_000 });
      clicked++;
      await page.waitForTimeout(3_000);
      expect(lists.length, `"${card}": no new list request`).toBe(mark);
      expect(await firstRow(), `"${card}": the list is unchanged`).toBe(before);
      console.log(`  "${card}" clicked — list unchanged (${before})`);
    }
    expect(clicked).toBeGreaterThanOrEqual(4);
    expect(blocked, 'no write was attempted').toEqual([]);
    await ctx.close();
  });

  // ─────────────────────────── #3916 AC5/AC6/AC7 ───────────────────────────

  test('#3916 AC5/AC7 — the new tab lists exactly the practices with critical VOs, and its column adds up to the card', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const cardQ = criticalCardQ();
    const card = (await get(`/prescriptions/count?pagination=false&${cardQ}`)).totalItems;
    const tabCount = (await get('/practices/count?pagination=false&hasCriticalFollowUps=true')).totalItems;
    const practices = await all('/v2/practices?hasCriticalFollowUps=true&order[criticalFollowUpsCount]=desc', 200);
    const sum = practices.reduce((s, p) => s + p.criticalFollowUpsCount, 0);
    const vos = await all(`/prescriptions?${cardQ}`, 200);
    const perPractice = new Map<number, number>();
    for (const v of vos) perPractice.set(idOf(v.practice), (perPractice.get(idOf(v.practice)) ?? 0) + 1);
    const mismatch = practices.filter((p) => perPractice.get(p.id) !== p.criticalFollowUpsCount).map((p) => `${p.id}: ${p.criticalFollowUpsCount} vs ${perPractice.get(p.id)}`);
    const missing = [...perPractice.keys()].filter((id) => !practices.some((p) => p.id === id));
    console.log(`  card ${card}; tab (${tabCount}) lists ${practices.length} practices; Σ column ${sum}; VOs ${vos.length} over ${perPractice.size} practices; top ${practices[0]?.criticalFollowUpsCount}; mismatches ${mismatch.length}; missing ${missing.length}`);
    expect(card, 'there are critical follow-ups to check').toBeGreaterThan(0);
    expect(sum, 'AC7: the column adds up to the card').toBe(card);
    expect(practices.length, 'AC4: the tab badge counts the listed practices').toBe(tabCount);
    expect(mismatch, 'AC5/AC7: each practice\'s count is its critical VOs').toEqual([]);
    expect(missing, 'AC5: every practice with a critical VO is listed').toEqual([]);
    expect(practices.map((p) => p.criticalFollowUpsCount), 'AC9: highest first').toEqual([...practices.map((p) => p.criticalFollowUpsCount)].sort((a, b) => b - a));
  });

  test('#3916 AC6 — "Kritische Nachverfolgung" follows the Region, Einrichtung and Therapist filters: badge, list and card move together', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async () => {
    test.setTimeout(600_000);
    const cardQ = criticalCardQ();
    const unfilteredCard = (await get(`/prescriptions/count?pagination=false&${cardQ}`)).totalItems;
    const vos = await all(`/prescriptions?${cardQ}`, 200);
    const top = (key: (v: any) => number | null) => {
      const m = new Map<number, number>();
      for (const v of vos) { const k = key(v); if (k) m.set(k, (m.get(k) ?? 0) + 1); }
      return [...m].sort((a, b) => b[1] - a[1])[0]?.[0];
    };
    const er = top((v) => (v.elderlyCareHome ? idOf(v.elderlyCareHome) : null));
    const therapist = top((v) => (v.therapist ? idOf(v.therapist) : null));
    const regions = (await get('/regions?itemsPerPage=50')).member as any[];
    const cases: [string, string, string][] = [
      ...regions.slice(0, 2).map((r): [string, string, string] => [`Region ${r.name}`, `hasCriticalFollowUps=true&region.id=${r.id}`, `practice.region.id=${r.id}`]),
      ...(er ? [[`Einrichtung ${er}`, `hasCriticalFollowUps[elderlyCareHomeId]=${er}`, `elderlyCareHome=${er}`] as [string, string, string]] : []),
      ...(therapist ? [[`Therapeut:in ${therapist}`, `hasCriticalFollowUps[therapistId][]=${therapist}`, `therapist[]=${therapist}`] as [string, string, string]] : []),
    ];
    for (const [label, tabF, cardF] of cases) {
      const card = (await get(`/prescriptions/count?pagination=false&${cardQ}&${cardF}`)).totalItems;
      const badge = (await get(`/practices/count?pagination=false&${tabF}`)).totalItems;
      const list = await all(`/v2/practices?${tabF}&order[criticalFollowUpsCount]=desc`, 200);
      const sum = list.reduce((s, p) => s + p.criticalFollowUpsCount, 0);
      console.log(`  ${label}: badge ${badge}, list ${list.length}, Σ column ${sum}, card ${card} (unfiltered card ${unfilteredCard})`);
      expect(card, `${label}: the filter narrows`).toBeLessThan(unfilteredCard);
      expect(list.length, `${label}: the badge counts the listed practices`).toBe(badge);
      expect(sum, `${label}: AC7 — the column adds up to the card under the same filter`).toBe(card);
      expect(list.filter((p) => !p.criticalFollowUpsCount), `${label}: no practice without a critical VO`).toEqual([]);
    }
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  // ─────────────────────────── #3917 ───────────────────────────

  test('#3917 AC1–AC3/AC6 — "Max. Verzögerung Bestellung" is each practice\'s longest wait, postponed VOs left out, longest first', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    const list = await get('/v2/practices?page=1&itemsPerPage=40&order[maxOrderDelay]=desc&practiceTodayOrder=true&hasCrmPrescriptions=true');
    const rows = (Array.isArray(list) ? list : list.member) as any[];
    const top = rows.slice(0, 25);
    const today = berlinDay(new Date());
    const derive = (vos: any[]) => {
      const waits = vos.flatMap((v) => {
        const until = v.postponedUntil ? berlinDay(v.postponedUntil) : null;
        if (until && until > today) return [];                 // still postponed → left out
        return [daysBetween(until ?? berlinDay(v.orderDate), today)]; // an ended postponement counts from its end
      });
      return waits.length ? Math.max(...waits) : null;
    };
    const wrong: string[] = [];
    for (const p of top) {
      const vos = await all(`/prescriptions?practice.id=${p.id}&${CARD_BASE}&includePostponed=true`, 100);
      const expected = derive(vos);
      if (expected !== p.maxOrderDelay) wrong.push(`${p.id} ${p.name.slice(0, 30)}: served ${p.maxOrderDelay}, derived ${expected} from ${vos.length} VOs`);
    }
    console.log(`  top ${top.length} practices on "Heute bestellen" (longest ${top[0]?.maxOrderDelay} d); disagreements ${wrong.length}`);
    for (const w of wrong) console.log(`    ✘ ${w}`);
    expect(top.length).toBeGreaterThan(0);
    expect(rows.map((p) => p.maxOrderDelay), 'AC6: longest first').toEqual([...rows.map((p) => p.maxOrderDelay)].sort((a, b) => (b ?? -1) - (a ?? -1)));
    expect(wrong).toEqual([]);

    // AC2/AC3 over every practice holding a postponed VO on Bestellen.
    const pop = await all(`/prescriptions?${CARD_BASE}&includePostponed=true`, 200);
    const byPractice = new Map<number, any[]>();
    for (const v of pop) byPractice.set(idOf(v.practice), [...(byPractice.get(idOf(v.practice)) ?? []), v]);
    const withPostponed = [...byPractice].filter(([, vs]) => vs.some((v) => v.postponedUntil));
    const kinds = { still: 0, endsToday: 0, ended: 0 };
    for (const [, vs] of withPostponed) for (const v of vs) {
      if (!v.postponedUntil) continue;
      const u = berlinDay(v.postponedUntil);
      if (u > today) kinds.still++; else if (u === today) kinds.endsToday++; else kinds.ended++;
    }
    console.log(`  ${pop.length} VOs on Bestellen; ${withPostponed.length} practices hold a postponed VO — still postponed ${kinds.still}, ends today ${kinds.endsToday}, ended ${kinds.ended}`);
    const wrong2: string[] = [];
    for (const [pid, vs] of withPostponed) {
      const want = derive(vs);
      const all1 = (await get(`/v2/practices?itemsPerPage=5&id[]=${pid}`));
      const served = ((Array.isArray(all1) ? all1 : all1.member) as any[])[0];
      const onTabB = await get(`/v2/practices?itemsPerPage=5&practiceTodayOrder=true&hasCrmPrescriptions=true&id[]=${pid}`);
      const onTab = ((Array.isArray(onTabB) ? onTabB : onTabB.member) as any[]).length > 0;
      const line = `${pid} ${String(served?.name).slice(0, 30)}: ${vs.length} VOs (${vs.filter((v) => v.postponedUntil).length} postponed) | served ${served?.maxOrderDelay}, derived ${want}, on tab ${onTab}`;
      console.log(`    ${line}`);
      if (want === null) { if (onTab) wrong2.push(`${line} — only postponed VOs, still on the tab`); }
      else if (served?.maxOrderDelay !== want) wrong2.push(line);
    }
    expect(wrong2).toEqual([]);
  });

  // ─────────────────────────── #3961 ───────────────────────────

  test('#3961 AC1/AC2 — the shipped TB rule, ported, decides every VO on the two order cards exactly as the cards do', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(1_800_000);
    const total = (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}`)).totalItems;
    const waitingServed = new Set((await all(`/prescriptions?${CARD_BASE}&crmActionRequired=true`, 200)).map((v) => v.id));
    const readyCount = (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&crmActionRequired=false`)).totalItems;
    expect(waitingServed.size + readyCount, 'AC2: the two cards still add up to every VO on Bestellen').toBe(total);

    const pop = await all(`/prescriptions?${CARD_BASE}`, 200);
    const switchOnNoTb = pop.filter((v) => v.actionRequired === true && !(v.therapyReport && !v.therapyReport.archived));
    const tbRequired = new Map<number, boolean>();
    for (const pid of [...new Set(switchOnNoTb.map((v) => idOf(v.practice)))]) tbRequired.set(pid, (await get(`/practices/${pid}`)).tbRequired === true);
    const cand = switchOnNoTb.filter((v) => tbRequired.get(idOf(v.practice)));
    const switchOnPracticeNein = switchOnNoTb.length - cand.length;
    const predictedWaiting = new Set<number>(); let exempt = 0;
    for (const v of cand) {
      const parent = (await get(`/prescriptions?itemsPerPage=1&followupPrescription.id=${v.id}`)).totalItems > 0;
      let first = !parent;
      if (first) {
        const siblings = (await get(`/prescriptions?itemsPerPage=200&patient.id=${idOf(v.patient)}`)).member.filter((o: any) => o.id !== v.id);
        first = !siblings.some((o: any) => (o.imported && !v.imported) || (o.imported === v.imported && o.id < v.id));
      }
      let neverTreated = true;
      if (first) neverTreated = !(await get(`/activities?itemsPerPage=500&prescription=${v.id}`)).member.some(signed);
      if (!(first && neverTreated)) predictedWaiting.add(v.id); else exempt++;
    }
    const onlyServed = [...waitingServed].filter((id) => !predictedWaiting.has(id));
    const onlyPredicted = [...predictedWaiting].filter((id) => !waitingServed.has(id));
    const num = (id: number) => pop.find((v) => v.id === id)?.prescriptionId ?? id;
    console.log(`  Bestellen ${total}: ready ${readyCount} + waiting ${waitingServed.size}; switch on + no TB ${switchOnNoTb.length} (practice Nein ${switchOnPracticeNein}, Ja ${cand.length}); first-VO exemptions ${exempt}; predicted waiting ${predictedWaiting.size}`);
    console.log(`  disagreements: served-only ${JSON.stringify(onlyServed.map(num))}, predicted-only ${JSON.stringify(onlyPredicted.map(num))}`);
    expect(onlyServed, 'every VO the card counts as waiting meets the rule').toEqual([]);
    expect(onlyPredicted, 'every VO that meets the rule is counted as waiting').toEqual([]);
  });

  test('#3961 AC2/AC4 + deploy day — the CRM Activity Report carries both order figures; on the rule\'s first day VOs moved from waiting to ready', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async () => {
    const days = ((await get('/crm-activity-report')).member?.[0]?.days ?? []) as any[];
    const row = (d: string) => days.find((x) => String(x.date).slice(0, 10) === d);
    const filled = days.filter((d) => d.pendingOrders !== null);
    for (const d of filled.slice(-5)) console.log(`  ${String(d.date).slice(0, 10)}: ready ${d.pendingOrders}, waiting ${d.ordersWaitingForTb}, total ${d.totalOpenOrders}`);
    const today = row(berlinDay(new Date()));
    expect(today?.pendingOrders, 'today\'s row: ready').not.toBeNull();
    expect(today?.ordersWaitingForTb, 'today\'s row: waiting').not.toBeNull();
    for (const d of filled) expect(d.pendingOrders + d.ordersWaitingForTb, `${d.date}: ready + waiting = total`).toBe(d.totalOpenOrders);
    // The overnight step to the new rule: the same open orders, fewer waiting.
    const ruleDay = row(RULE_DAY); const prev = row(berlinDay(new Date(Date.parse(`${RULE_DAY}T12:00:00Z`) - 864e5)));
    console.log(`  ${prev?.date?.slice(0, 10)} → ${RULE_DAY}: waiting ${prev?.ordersWaitingForTb} → ${ruleDay?.ordersWaitingForTb}, total ${prev?.totalOpenOrders} → ${ruleDay?.totalOpenOrders}, moved ${prev?.ordersWaitingForTb - ruleDay?.ordersWaitingForTb}`);
    expect(ruleDay.ordersWaitingForTb, 'the rule moved VOs from waiting to ready').toBeLessThan(prev.ordersWaitingForTb);
    // Out of Scope: days before the deploy keep their numbers — they are all still there.
    expect(days.filter((d) => String(d.date).slice(0, 10) < RULE_DAY && d.pendingOrders === null).map((d) => d.date), 'earlier days keep their figures').toEqual([]);
  });

  // ─────────────────────────── #3962 ───────────────────────────

  test('#3962 — every auto-created TB checks out, and no waiting VO ordered since the rule went live should have got one (armed)', {
    tag: ['@SuperAdmin', '@ProdCrm3915', '@ReadOnly'],
  }, async () => {
    test.setTimeout(900_000);
    const COPIED = ['findings', 'startDate', 'endDate', 'treatmentAccordingToPrescription', 'continuationOfTherapyRecommended', 'changeTherapyFrequency', 'changeIndividualTherapy', 'changeGroupTherapy'];
    const logs = (await get('/prescription_logs?type=therapy_report_auto_created&itemsPerPage=200')).member as any[];
    console.log(`  auto-created TBs on production: ${logs.length}`);
    for (const l of logs) {
      const vo = await get(`/prescriptions/${idOf(l.prescription)}`);
      const parent = (await get(`/prescriptions?itemsPerPage=2&followupPrescription.id=${vo.id}`)).member[0];
      const src = parent ? await get(`/prescriptions/${parent.id}`) : null;
      const tb = vo.therapyReport; const stb = src?.therapyReport;
      const acts = (await get(`/activities?itemsPerPage=500&prescription=${vo.id}`)).member;
      console.log(`  ${vo.prescriptionId} ← ${l.meta?.sourceVoNumber} at ${l.createdAt.slice(0, 16)}: letter ${tb?.contents?.letterDate}, sent ${tb?.sent}, signed sessions ${acts.filter(signed).length}`);
      expect(l.meta?.type).toBe('automatic');
      expect(parent?.prescriptionId, 'AC3: the source is the VO this one follows').toBe(l.meta?.sourceVoNumber);
      expect(stb && !stb.archived, 'AC3: the source TB is active').toBeTruthy();
      expect(acts.filter(signed).length, 'AC1: no documented treatment').toBe(0);
      expect(tb && !tb.archived, 'the VO has its TB').toBeTruthy();
      for (const k of COPIED) expect(JSON.stringify(tb.contents[k]), `AC4: ${k} copied from the source`).toBe(JSON.stringify(stb.contents[k]));
      expect(tb.contents.prescription, 'AC4: this VO').toBe(vo.id);
      expect(String(tb.contents.prescriptionDate).slice(0, 10), 'AC4: this VO\'s issue date').toBe(String(vo.date).slice(0, 10));
      expect(stb.id, 'the source TB stays on its own VO').not.toBe(tb.id);
    }

    // Armed: a VO still waiting for a TB that expired untreated, went to Bestellen on/after the rule's day,
    // and follows a VO with an active TB is exactly the case #3962 should have resolved.
    const waiting = await all(`/prescriptions?${CARD_BASE}&crmActionRequired=true`, 200);
    const shouldHave: string[] = []; let expiredUntreated = 0;
    for (const v of waiting) {
      if (v.treatmentStatus !== 'Abgelaufen') continue;
      if ((await get(`/activities?itemsPerPage=500&prescription=${v.id}`)).member.some(signed)) continue;
      expiredUntreated++;
      const parent = (await get(`/prescriptions?itemsPerPage=2&followupPrescription.id=${v.id}`)).member[0];
      const ptb = parent ? (await get(`/prescriptions/${parent.id}`)).therapyReport : null;
      const day = v.orderDate ? berlinDay(v.orderDate) : null;
      console.log(`    waiting ${v.prescriptionId}: expired untreated, ordered ${day}, previous VO ${parent?.prescriptionId ?? '—'} ${ptb && !ptb.archived ? 'has a TB' : 'no TB'}`);
      if (ptb && !ptb.archived && day && day >= RULE_DAY) shouldHave.push(`${v.prescriptionId} (ordered ${day}, previous ${parent.prescriptionId})`);
    }
    console.log(`  ${waiting.length} VOs waiting for a TB; ${expiredUntreated} expired untreated; ${shouldHave.length} should have an automatic TB`);
    expect(shouldHave, 'AC1: no expired, untreated VO ordered since the rule went live is left waiting with a TB available').toEqual([]);
  });
});
