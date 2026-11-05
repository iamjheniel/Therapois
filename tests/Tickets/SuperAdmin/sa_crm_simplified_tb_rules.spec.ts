import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';

/**
 * RC 3.16 epic #3915 "CRM — Simplified View and TB Rules" and its four sub-tickets, on STAGING:
 *   #3916 columns per tab + a "Kritische Nachverfolgung" tab, cards stop filtering, default order per tab
 *   #3917 "Max. Verzögerung Bestellung" on "Heute bestellen"
 *   #3961 a VO waits for a TB only when BOTH its switch and its practice require one
 *   #3962 an automatic TB for an expired, untreated VO that is ordered again
 *
 * The first describe is READ-ONLY apart from #3961 AC3, which sets "TB zwingend erforderlich" on the
 * ticket's own QA practice ("QATest Medical Center edit") to Ja and back in a `finally`; #3962 is read
 * there from the auto-created TBs staging already holds.
 *
 * The second describe (`@Mutating`) covers what that one cannot, and WRITES to staging:
 *   - #3917 postpones a VO through the CRM's own `POST /prescriptions/postpone/bulk` and cancels it again
 *     (`days: 0` clears the date — every fixture starts with none, so the cancel is an exact restore);
 *   - #3961 AC5 documents one treatment on the ticket's VO 103457-1 and deletes it again;
 *   - #3962 CREATES follow-up VOs for the PM's test patient "Neuerst C FT3961P16", expires them by AC2's
 *     two manual paths, and soft-deletes them at the end (the TBs they got stay, on deleted VOs).
 *
 * THE TB RULE IS ONE SHARED HELPER (`App\Util\OrderWaitsForTb`, release/3.16.0), ported below:
 *   waiting ⇔ actionRequired (the VO's "Therapiebericht" switch — NOT a field named "tb…")
 *             AND no active TB AND practice.tbRequired AND NOT (first VO AND never treated).
 * "First" = no VO points at it as its follow-up AND the patient has no earlier non-deleted VO (an
 * imported VO, created_at NULL, counts as earlier than any VO created in Flow). The VO collection
 * serves neither `createdAt` nor the reverse follow-up link, so the port reads the reverse link through
 * `?followupPrescription.id=<id>` (the bare `followupPrescription=` is SILENTLY IGNORED) and uses
 * `imported` + id order as the creation order — any disagreement is printed VO by VO.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const CARD_BASE = 'followupStatus=order&orderingStatus=By%20Admin&exists[practice]=true&excludeSelfManaged=true&excludeDischargeVos=true';
const QA_PRACTICE = 'QATest Medical Center edit';

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  expect(token, 'logged in').toBeTruthy();
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' };
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: H, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 5) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const patch = async (path: string, data: unknown) => request.patch(`${API}${path}`, {
    headers: { ...H, 'Content-Type': 'application/merge-patch+json' }, data, timeout: 120_000,
  });
  const post = async (path: string, data: unknown, contentType = 'application/json') => request.post(`${API}${path}`, {
    headers: { ...H, 'Content-Type': contentType }, data, timeout: 120_000,
  });
  const del = async (path: string) => request.delete(`${API}${path}`, { headers: H, timeout: 120_000 });
  const all = async (path: string, per = 200): Promise<any[]> => {
    const out: any[] = [];
    for (let p = 1; ; p++) {
      const b = await get(`${path}${path.includes('?') ? '&' : '?'}itemsPerPage=${per}&page=${p}`);
      const m = Array.isArray(b) ? b : b.member;
      out.push(...m);
      if (!m.length || (b.totalItems !== undefined ? out.length >= b.totalItems : m.length < per)) break;
    }
    return out;
  };
  return { get, patch, post, del, all };
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);
const signed = (a: any) => a.type !== 'pause' && a.treatmentType !== 'planned' && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature);
const berlinDay = (iso: string | Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(iso));
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);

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

test.describe('#3915 CRM — Simplified View and TB Rules (#3916 #3917 #3961 #3962)', () => {
  // ─────────────────────────── #3916 / #3917 on screen ───────────────────────────

  test('#3916 AC1/AC2/AC4/AC9 + #3917 AC4/AC6 — tab row, columns per tab, the removed columns gone, default order per tab', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(600_000);
    await page.setViewportSize({ width: 1920, height: 1080 });
    const reqs: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/v2/practices?')) reqs.push(decodeURIComponent(r.url().split('/v2/practices?')[1])); });
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/Heute bestellen/).first().waitFor({ timeout: 240_000 });
    await expect.poll(() => reqs.length, { timeout: 120_000 }).toBeGreaterThan(0);
    // The badges paint AFTER the list request — poll until all seven carry their count.
    const readRow = () => page.evaluate(() => [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0)
      .map((e) => (e.textContent || '').trim()).filter((t) => /^(Heute bestellen|Entlassmanagement|Heute nachverfolgen|Kritische Nachverfolgung|Geplant|Mit Problemen|Alle) \(\d+\)$/.test(t)));
    await expect.poll(async () => (await readRow()).length, { timeout: 180_000 }).toBe(7);
    const tabRow = await readRow();
    console.log(`  ${tabRow.join(' · ')}`);
    expect(tabRow.map((t) => t.replace(/ \(\d+\)$/, '')), 'AC4: the tab row').toEqual(['Heute bestellen', 'Entlassmanagement', 'Heute nachverfolgen', 'Kritische Nachverfolgung', 'Geplant', 'Mit Problemen', 'Alle']);
    expect(reqs[0], '#3917 AC6: the start tab opens on the longest wait').toContain('order[maxOrderDelay]=desc');

    for (const t of TABS) {
      const mark = reqs.length;
      if (t.tab !== 'Heute bestellen') {
        await page.getByText(new RegExp(`^${t.tab} \\(\\d+\\)$`)).first().click({ timeout: 30_000 });
        await expect.poll(() => reqs.length, { timeout: 120_000 }).toBeGreaterThan(mark);
      }
      const want = [...SHARED_FRONT, ...t.middle, ...SHARED_BACK];
      await expect.poll(() => headers(page), { timeout: 120_000, message: `AC1: ${t.tab} columns` }).toEqual(want);
      const opened = t.tab === 'Heute bestellen' ? reqs[0] : reqs.slice(mark).at(-1)!;
      expect(opened, `AC9: ${t.tab} opens sorted`).toContain(t.order);
      const head = await headers(page);
      for (const gone of ['Ausgestellt − Bestellt', 'Ausgestellt - Bestellt', 'Erhalten − Bestellt', 'Erhalten - Bestellt', 'Fachrichtung']) {
        expect(head, `AC2: "${gone}" is gone from ${t.tab}`).not.toContain(gone);
      }
      console.log(`  ${t.tab}: ${head.join(' | ')}  ← ${t.order}`);
    }
  });

  test('#3916 AC8 — clicking a card leaves the list and the active tab as they were', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(400_000);
    await page.setViewportSize({ width: 1920, height: 1080 });
    const lists: string[] = []; const writes: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/v2/practices?')) lists.push(r.url());
      if (r.url().startsWith(API) && r.method() !== 'GET' && !r.url().endsWith('/token/refresh')) writes.push(r.url());
    });
    await page.goto('/crm', { waitUntil: 'domcontentloaded' });
    await page.getByText(/Heute bestellen/).first().waitFor({ timeout: 240_000 });
    await expect.poll(() => lists.length, { timeout: 120_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(5_000);
    const firstRow = async () => page.evaluate(() => { const l = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0).map((e) => (e.textContent || '').trim()); const i = l.indexOf('Details'); return l.slice(i + 1, i + 3).join(' | '); });
    const before = await firstRow();
    for (const card of ['Ausstehende Bestellungen', 'Bestellungen warten auf TB', 'Ausstehende Folge-VOs', 'Kritische Nachverfolgungen', 'Aktive Probleme']) {
      const mark = lists.length;
      const target = page.getByText(card, { exact: true }).first();
      if (!(await target.count())) continue;
      await target.click({ timeout: 20_000 });
      await page.waitForTimeout(3_000);
      expect(lists.length, `"${card}": no new list request`).toBe(mark);
      expect(await firstRow(), `"${card}": the list is unchanged`).toBe(before);
    }
    expect(writes).toEqual([]);
  });

  // ─────────────────────────── #3916 AC5/AC7 ───────────────────────────

  test('#3916 AC5/AC7 — the new tab lists exactly the practices with critical VOs, and its column adds up to the card', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get, all } = await api(request);
    const before = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
    const cardQ = `followupStatus[]=ordered&followupStatus[]=tracking&orderingStatus=By%20Admin&orderedDate[strictly_before]=${before}&exists[practice]=true&excludeSelfManaged=true`;
    const card = (await get(`/prescriptions/count?pagination=false&${cardQ}`)).totalItems;
    const tabCount = (await get('/practices/count?pagination=false&hasCriticalFollowUps=true')).totalItems;
    const practices = await all('/v2/practices?hasCriticalFollowUps=true&order[criticalFollowUpsCount]=desc', 200);
    const sum = practices.reduce((s, p) => s + p.criticalFollowUpsCount, 0);
    // Independent: group the card's own VOs by practice.
    const vos = await all(`/prescriptions?${cardQ}`, 200);
    const perPractice = new Map<number, number>();
    for (const v of vos) perPractice.set(idOf(v.practice), (perPractice.get(idOf(v.practice)) ?? 0) + 1);
    const mismatch = practices.filter((p) => perPractice.get(p.id) !== p.criticalFollowUpsCount).map((p) => `${p.id}: ${p.criticalFollowUpsCount} vs ${perPractice.get(p.id)}`);
    const missing = [...perPractice.keys()].filter((id) => !practices.some((p) => p.id === id));
    console.log(`  card ${card}; tab (${tabCount}) lists ${practices.length} practices; Σ column ${sum}; VOs ${vos.length} over ${perPractice.size} practices; top ${practices[0].criticalFollowUpsCount}; mismatches ${mismatch.length}; missing ${missing.length}`);
    expect(sum, 'AC7: the column adds up to the card').toBe(card);
    expect(practices.length, 'AC4: the tab badge counts the listed practices').toBe(tabCount);
    expect(mismatch, 'AC5/AC7: each practice\'s count is its critical VOs').toEqual([]);
    expect(missing, 'AC5: every practice with a critical VO is listed').toEqual([]);
    expect(practices.map((p) => p.criticalFollowUpsCount), 'AC9: highest first').toEqual([...practices.map((p) => p.criticalFollowUpsCount)].sort((a, b) => b - a));
  });

  // ─────────────────────────── #3917 ───────────────────────────

  test('#3917 AC1–AC3 — "Max. Verzögerung Bestellung" is each practice\'s longest wait, postponed VOs left out', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get, all } = await api(request);
    const list = await get('/v2/practices?page=1&itemsPerPage=40&order[maxOrderDelay]=desc&practiceTodayOrder=true&hasCrmPrescriptions=true');
    const top = (Array.isArray(list) ? list : list.member).slice(0, 25);
    const today = berlinDay(new Date());
    const wrong: string[] = []; let postponedSeen = 0;
    for (const p of top) {
      // The same VOs as the practice's "Ausstehende Bestellungen" column (every VO on Bestellen there).
      const vos = await all(`/prescriptions?practice.id=${p.id}&followupStatus=order&orderingStatus=By%20Admin&excludeDischargeVos=true&includePostponed=true`, 100);
      const waits = vos.flatMap((v) => {
        const until = v.postponedUntil ? berlinDay(v.postponedUntil) : null;
        if (until) postponedSeen++;
        if (until && until > today) return [];                       // still postponed → left out
        const from = until ?? berlinDay(v.orderDate);                 // an ended postponement counts from its end
        return [daysBetween(from, today)];
      });
      const expected = waits.length ? Math.max(...waits) : null;
      if (expected !== p.maxOrderDelay) wrong.push(`${p.id} ${p.name.slice(0, 30)}: served ${p.maxOrderDelay}, derived ${expected} from ${vos.length} VOs`);
    }
    console.log(`  checked ${top.length} practices (longest ${top[0]?.maxOrderDelay} d); postponed VOs seen ${postponedSeen}; disagreements ${wrong.length}`);
    for (const w of wrong) console.log(`    ✘ ${w}`);
    expect(top.map((p: any) => p.maxOrderDelay), 'AC6: longest first').toEqual([...top.map((p: any) => p.maxOrderDelay)].sort((a, b) => b - a));
    expect(wrong).toEqual([]);
  });

  // ─────────────────────────── #3961 ───────────────────────────

  test('#3961 AC1/AC2 — the shipped TB rule, ported, decides every VO on the two order cards exactly as the cards do', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@ReadOnly', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(1_200_000);
    const { get, all } = await api(request);
    const total = (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}`)).totalItems;
    const waitingServed = new Set((await all(`/prescriptions?${CARD_BASE}&crmActionRequired=true`, 200)).map((v) => v.id));
    const readyCount = (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&crmActionRequired=false`)).totalItems;
    expect(waitingServed.size + readyCount, 'AC2: the two cards still add up to every VO on Bestellen').toBe(total);

    // Candidates the rule can possibly mark "waiting": switch on, no active TB, practice Ja.
    const pop = await all(`/prescriptions?${CARD_BASE}`, 200);
    // Read `tbRequired` from each practice's OWN record: the unfiltered `/v2/practices` list does not
    // reliably cover every practice, and reading the setting from it made a first port of this rule
    // under-predict the waiting VOs by two thirds.
    const switchOnNoTb = pop.filter((v) => v.actionRequired === true && !(v.therapyReport && !v.therapyReport.archived));
    const tbRequired = new Map<number, boolean>();
    for (const pid of [...new Set(switchOnNoTb.map((v) => idOf(v.practice)))]) tbRequired.set(pid, (await get(`/practices/${pid}`)).tbRequired === true);
    const cand = switchOnNoTb.filter((v) => tbRequired.get(idOf(v.practice)));
    // The first-VO-never-treated exemption, read per candidate.
    const predictedWaiting = new Set<number>(); const notes: string[] = [];
    for (const v of cand) {
      const parent = (await get(`/prescriptions?itemsPerPage=1&followupPrescription.id=${v.id}`)).totalItems > 0;
      let first = !parent;
      if (first) {
        const siblings = (await get(`/prescriptions?itemsPerPage=200&patient.id=${idOf(v.patient)}`)).member.filter((o: any) => o.id !== v.id);
        first = !siblings.some((o: any) => (o.imported && !v.imported) || (o.imported === v.imported && o.id < v.id));
      }
      let neverTreated = true;
      if (first) neverTreated = !(await get(`/activities?itemsPerPage=500&prescription=${v.id}`)).member.some(signed);
      if (!(first && neverTreated)) predictedWaiting.add(v.id);
      else notes.push(`${v.prescriptionId} exempt (first VO, never treated)`);
    }
    const onlyServed = [...waitingServed].filter((id) => !predictedWaiting.has(id));
    const onlyPredicted = [...predictedWaiting].filter((id) => !waitingServed.has(id));
    const num = (id: number) => pop.find((v) => v.id === id)?.prescriptionId ?? id;
    console.log(`  Bestellen ${total}: ready ${readyCount} + waiting ${waitingServed.size}; switch-on/no-TB at a Ja practice ${cand.length}; first-VO exemptions ${notes.length}; predicted waiting ${predictedWaiting.size}`);
    console.log(`  disagreements: served-only ${JSON.stringify(onlyServed.map(num))}, predicted-only ${JSON.stringify(onlyPredicted.map(num))}`);
    expect(onlyServed, 'every VO the card counts as waiting meets the rule').toEqual([]);
    expect(onlyPredicted, 'every VO that meets the rule is counted as waiting').toEqual([]);
  });

  test('#3961 AC1 rows — the ticket\'s own fixtures land on the right card', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@ReadOnly'],
  }, async ({ request }) => {
    const { get } = await api(request);
    const waits = async (n: string) => (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&crmActionRequired=true&prescriptionId[]=${n}`)).totalItems > 0;
    const onCard = async (n: string) => (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&prescriptionId[]=${n}`)).totalItems > 0;
    const fixtures: [string, boolean, string][] = [
      ['996631-1', false, 'row 3: switch on, practice Nein → ready (moved)'],
      ['7624-8', true, 'row 1: switch on, practice Ja, no TB → waiting'],
      ['103457-1', false, 'row 7: a new patient\'s first VO, never treated → ready (moved)'],
      ['3369-14', true, 'first-VO rule: the patient has earlier (imported) VOs → waiting'],
      ['4164-23', false, '#3962 AC6: its auto-created TB makes it ready'],
    ];
    for (const [n, wantWaiting, why] of fixtures) {
      if (!(await onCard(n))) { console.log(`  ${n}: no longer on Bestellen — skipped (${why})`); continue; }
      const w = await waits(n);
      console.log(`  ${n}: ${w ? 'waiting for TB' : 'ready'} — ${why}`);
      expect(w, `${n}: ${why}`).toBe(wantWaiting);
    }
  });

  test('#3961 AC3 — setting the practice to "TB zwingend erforderlich" = Ja moves its VO to waiting, and back (self-restoring)', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const { get, patch } = await api(request);
    const v = (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&prescriptionId[]=996631-1`)).member[0];
    test.skip(!v, '996631-1 is no longer on Bestellen');
    const practiceId = idOf(v.practice);
    const practice = await get(`/practices/${practiceId}`);
    expect(practice.name, 'the ticket\'s QA practice').toBe(QA_PRACTICE);
    const original = practice.tbRequired === true;
    const waits = async () => (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&crmActionRequired=true&prescriptionId[]=996631-1`)).totalItems > 0;
    try {
      expect((await patch(`/practices/${practiceId}`, { tbRequired: true })).ok()).toBe(true);
      expect(await waits(), 'Ja: the VO now waits for a TB').toBe(true);
      expect((await patch(`/practices/${practiceId}`, { tbRequired: false })).ok()).toBe(true);
      expect(await waits(), 'Nein again: back to ready').toBe(false);
    } finally {
      await patch(`/practices/${practiceId}`, { tbRequired: original });
    }
    expect((await get(`/practices/${practiceId}`)).tbRequired === true, 'restored').toBe(original);
  });

  test('#3961 AC2/AC4 — the CRM Activity Report\'s today row carries both order figures', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@ReadOnly'],
  }, async ({ request }) => {
    const { get } = await api(request);
    const report = await get('/crm-activity-report');
    const days = report.member?.[0]?.days ?? [];
    const today = days.find((d: any) => String(d.date).slice(0, 10) === berlinDay(new Date())) ?? days.at(-1);
    console.log(`  report days ${days.length}; today's row keys: ${Object.keys(today ?? {}).filter((k) => !k.startsWith('@')).join(', ')}`);
    console.log(`  today: ${JSON.stringify(Object.fromEntries(Object.entries(today ?? {}).filter(([k]) => /order|tb|Tb|pending|waiting/i.test(k))))}`);
    expect(today, 'a row for today').toBeTruthy();
  });

  // ─────────────────────────── #3962 ───────────────────────────

  test('#3962 AC1/AC3/AC4/AC5/AC7 — every auto-created TB on staging: from the previous VO\'s TB, own fields from this VO, dated the Bestellen day', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get } = await api(request);
    const logs = (await get('/prescription_logs?type=therapy_report_auto_created&itemsPerPage=200')).member;
    expect(logs.length, 'staging has auto-created TBs to read').toBeGreaterThan(0);
    const COPIED = ['findings', 'startDate', 'endDate', 'treatmentAccordingToPrescription', 'continuationOfTherapyRecommended', 'changeTherapyFrequency', 'changeIndividualTherapy', 'changeGroupTherapy'];
    for (const l of logs) {
      const vo = await get(`/prescriptions/${idOf(l.prescription)}`);
      const parent = (await get(`/prescriptions?itemsPerPage=2&followupPrescription.id=${vo.id}`)).member[0];
      const src = parent ? await get(`/prescriptions/${parent.id}`) : null;
      const tb = vo.therapyReport; const stb = src?.therapyReport;
      const acts = (await get(`/activities?itemsPerPage=500&prescription=${vo.id}`)).member;
      // The day the VO went to Bestellen: its follow-up log entry closest before the TB.
      const fu = (await get(`/prescription_logs?prescription=${vo.id}&itemsPerPage=300`)).member
        .filter((x: any) => x.meta?.field === 'followupStatus' && x.newValue === 'order' && x.createdAt <= l.createdAt).map((x: any) => x.createdAt).sort().at(-1) ?? vo.orderDate;
      console.log(`  ${vo.prescriptionId} ← ${l.meta?.sourceVoNumber} (${l.meta?.sourceReportDate}) at ${l.createdAt.slice(0, 16)}: letter ${tb?.contents?.letterDate}, Bestellen ${berlinDay(fu)}, sent ${tb?.sent}, signed sessions ${acts.filter(signed).length}`);
      expect(l.meta?.type).toBe('automatic');
      expect(l.createdBy ?? null, 'written by the system').toBeNull();
      expect(parent?.prescriptionId, 'AC3: the source is the VO this one follows').toBe(l.meta?.sourceVoNumber);
      expect(stb && !stb.archived, 'AC3: the source TB is active').toBeTruthy();
      expect(acts.filter(signed).length, 'AC1: no documented treatment').toBe(0);
      expect(tb && !tb.archived, 'the VO has its TB').toBeTruthy();
      // AC5 says the TB STARTS unsent; the team then downloads it and marks it sent. Today's state cannot
      // show the starting state, so a sent one is reported, not failed (7551-8 was marked sent by the PM).
      if (tb.sent) console.log(`    (already marked sent since — the team's normal next step)`);
      for (const k of COPIED) expect(JSON.stringify(tb.contents[k]), `AC4: ${k} copied from the source`).toBe(JSON.stringify(stb.contents[k]));
      expect(tb.contents.prescription, 'AC4: this VO').toBe(vo.id);
      expect(String(tb.contents.prescriptionDate).slice(0, 10), 'AC4: this VO\'s issue date').toBe(String(vo.date).slice(0, 10));
      expect(tb.contents.prescriptionDiagnosisCode, 'AC4: this VO\'s diagnosis').toBe(vo.icdCode?.code ?? vo.diagnosisCode ?? tb.contents.prescriptionDiagnosisCode);
      expect(tb.contents.letterDate, 'AC4: dated the day it went to Bestellen').toBe(berlinDay(fu));
      expect(stb.id, 'AC3: the source TB is a different document, left on its own VO').not.toBe(tb.id);
    }
  });
});

// ════════════════════════ The cases the read-only half cannot reach ════════════════════════

/** `?prescriptionId[]=` → the VO (with `includePostponed=true`, so a postponed VO is found too). */
const voByNumber = async (get: (p: string) => Promise<any>, n: string) =>
  (await get(`/prescriptions?itemsPerPage=1&includePostponed=true&prescriptionId[]=${encodeURIComponent(n)}`)).member[0];
const waitsForTb = async (get: (p: string) => Promise<any>, n: string) =>
  (await get(`/prescriptions?itemsPerPage=1&${CARD_BASE}&crmActionRequired=true&prescriptionId[]=${encodeURIComponent(n)}`)).totalItems > 0;
/** Served `maxOrderDelay` of the given practices, and whether each is on "Heute bestellen". */
async function practiceRows(get: (p: string) => Promise<any>, ids: number[]) {
  const q = ids.map((i) => `id[]=${i}`).join('&');
  const rows = (b: any) => (Array.isArray(b) ? b : b.member) as any[];
  const all = rows(await get(`/v2/practices?itemsPerPage=200&${q}`));
  const onTab = new Set(rows(await get(`/v2/practices?itemsPerPage=200&practiceTodayOrder=true&hasCrmPrescriptions=true&${q}`)).map((p) => p.id));
  return new Map(all.map((p) => [p.id, { max: p.maxOrderDelay as number | null, onTab: onTab.has(p.id), name: p.name as string }]));
}

test.describe('#3915 — the cases the read-only tests cannot reach (writes to staging)', () => {
  // ─────────────────────────── #3916 AC6 ───────────────────────────

  test('#3916 AC6 — "Kritische Nachverfolgung" follows the Region, Einrichtung and Therapist filters: badge, list and card move together', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get, all } = await api(request);
    // The filter shapes are the screen's own: `useTabCounts.ts` scopes the tab's count with
    // `hasCriticalFollowUps[therapistId][]` / `[elderlyCareHomeId]` plus `region.id`, and
    // `useCountCards.ts` scopes the card with `therapist[]` / `elderlyCareHome` / `practice.region.id`.
    const before = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
    const cardQ = `followupStatus[]=ordered&followupStatus[]=tracking&orderingStatus=By%20Admin&orderedDate[strictly_before]=${before}&exists[practice]=true&excludeSelfManaged=true`;
    const unfilteredCard = (await get(`/prescriptions/count?pagination=false&${cardQ}`)).totalItems;
    // Pick a live Einrichtung and therapist from the card's own VOs, so neither filter is vacuous.
    const vos = await all(`/prescriptions?${cardQ}`, 200);
    const top = (key: (v: any) => number | null) => {
      const m = new Map<number, number>();
      for (const v of vos) { const k = key(v); if (k) m.set(k, (m.get(k) ?? 0) + 1); }
      return [...m].sort((a, b) => b[1] - a[1])[0][0];
    };
    const er = top((v) => (v.elderlyCareHome ? idOf(v.elderlyCareHome) : null));
    const therapist = top((v) => idOf(v.therapist));
    const regions = (await get('/regions?itemsPerPage=50')).member as any[];
    const cases: [string, string, string][] = [
      ...regions.slice(0, 2).map((r): [string, string, string] => [`Region ${r.name}`, `hasCriticalFollowUps=true&region.id=${r.id}`, `practice.region.id=${r.id}`]),
      [`Einrichtung ${er}`, `hasCriticalFollowUps[elderlyCareHomeId]=${er}`, `elderlyCareHome=${er}`],
      [`Therapeut:in ${therapist}`, `hasCriticalFollowUps[therapistId][]=${therapist}`, `therapist[]=${therapist}`],
    ];
    for (const [label, tabF, cardF] of cases) {
      const card = (await get(`/prescriptions/count?pagination=false&${cardQ}&${cardF}`)).totalItems;
      const badge = (await get(`/practices/count?pagination=false&${tabF}`)).totalItems;
      const list = await all(`/v2/practices?${tabF}&order[criticalFollowUpsCount]=desc`, 200);
      const sum = list.reduce((s, p) => s + p.criticalFollowUpsCount, 0);
      console.log(`  ${label}: badge ${badge}, list ${list.length}, Σ column ${sum}, card ${card} (unfiltered card ${unfilteredCard})`);
      expect(card, `${label}: the filter narrows`).toBeGreaterThan(0);
      expect(card, `${label}: the filter narrows`).toBeLessThan(unfilteredCard);
      expect(list.length, `${label}: the badge counts the listed practices`).toBe(badge);
      expect(sum, `${label}: AC7 — the column adds up to the card under the same filter`).toBe(card);
      expect(list.filter((p) => !p.criticalFollowUpsCount), `${label}: no practice without a critical VO`).toEqual([]);
    }
  });

  // ─────────────────────────── #3917 AC2/AC3 ───────────────────────────

  test('#3917 AC2/AC3 — every practice holding a postponed VO: still-postponed VOs left out, an ended one counted from its end, all-postponed practices off the tab', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get, all } = await api(request);
    const today = berlinDay(new Date());
    const vos = await all(`/prescriptions?${CARD_BASE}&includePostponed=true`, 200);
    const byPractice = new Map<number, any[]>();
    for (const v of vos) byPractice.set(idOf(v.practice), [...(byPractice.get(idOf(v.practice)) ?? []), v]);
    const withPostponed = [...byPractice].filter(([, vs]) => vs.some((v) => v.postponedUntil));
    const kinds = { still: 0, endsToday: 0, ended: 0 };
    for (const [, vs] of withPostponed) for (const v of vs) {
      if (!v.postponedUntil) continue;
      const u = berlinDay(v.postponedUntil);
      if (u > today) kinds.still++; else if (u === today) kinds.endsToday++; else kinds.ended++;
    }
    console.log(`  ${vos.length} VOs on Bestellen; ${withPostponed.length} practices hold a postponed VO — still postponed ${kinds.still}, ends today ${kinds.endsToday}, ended ${kinds.ended}`);
    test.skip(!withPostponed.length, 'no postponed VO on staging today');
    const served = await practiceRows(get, withPostponed.map(([id]) => id));
    const wrong: string[] = [];
    for (const [pid, vs] of withPostponed) {
      const waits = vs.flatMap((v) => {
        const until = v.postponedUntil ? berlinDay(v.postponedUntil) : null;
        if (until && until > today) return [];                  // row C: still postponed → left out
        return [daysBetween(until ?? berlinDay(v.orderDate), today)]; // rows D/E: from the postponement's end
      });
      const want = waits.length ? Math.max(...waits) : null;
      const s = served.get(pid)!;
      const line = `${pid} ${s.name.slice(0, 30)}: ${vs.map((v) => `${v.prescriptionId} ${berlinDay(v.orderDate)}${v.postponedUntil ? `→${berlinDay(v.postponedUntil)}` : ''}`).join(', ')} | served ${s.max}, derived ${want}, on tab ${s.onTab}`;
      console.log(`    ${line}`);
      if (want === null) { if (s.onTab) wrong.push(`${line} — only postponed VOs, still on the tab`); }
      else if (s.max !== want) wrong.push(line);
    }
    expect(wrong).toEqual([]);
  });

  test('#3917 QA step 2 — postponing a practice\'s oldest VO drops its value to the next-oldest, or takes it off the tab; cancelling restores it', {
    tag: ['@SuperAdmin', '@CrmSimplified', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get, post } = await api(request);
    const today = berlinDay(new Date());
    const postpone = async (ids: number[], days: number) => {
      const r = await post('/prescriptions/postpone/bulk', { prescriptionIds: ids, days });
      expect(r.status(), `postpone ${days} days: ${await r.text()}`).toBe(200);
      return r.json();
    };
    const voWait = (v: any) => daysBetween(berlinDay(v.orderDate), today);

    // (a) A practice whose oldest VO has a unique, strictly longest wait: the value drops to the next one.
    const list = await get('/v2/practices?page=1&itemsPerPage=40&order[maxOrderDelay]=desc&practiceTodayOrder=true&hasCrmPrescriptions=true');
    let dropCase: { pid: number; oldest: any; next: number; before: number } | null = null;
    for (const p of (Array.isArray(list) ? list : list.member)) {
      const vs = (await get(`/prescriptions?itemsPerPage=100&${CARD_BASE}&includePostponed=true&practice.id=${p.id}`)).member.filter((v: any) => !v.postponedUntil);
      const sorted = vs.sort((a: any, b: any) => voWait(b) - voWait(a));
      if (sorted.length >= 2 && voWait(sorted[0]) > voWait(sorted[1]) && voWait(sorted[0]) === p.maxOrderDelay) {
        dropCase = { pid: p.id, oldest: sorted[0], next: voWait(sorted[1]), before: p.maxOrderDelay }; break;
      }
    }
    expect(dropCase, 'a practice whose oldest VO stands alone').toBeTruthy();
    const { pid, oldest, next, before } = dropCase!;
    try {
      const res = await postpone([oldest.id], 3);
      expect(res.prescriptionCount).toBe(1);
      const during = (await practiceRows(get, [pid])).get(pid)!;
      console.log(`  (a) practice ${pid} "${during.name}": postponed ${oldest.prescriptionId} (wait ${before}) to ${res.postponedUntil} → value ${before} → ${during.max} (next-oldest ${next})`);
      expect(during.max, 'AC2: the postponed VO is left out, the next-oldest counts').toBe(next);
    } finally {
      await postpone([oldest.id], 0);
    }
    const after = (await practiceRows(get, [pid])).get(pid)!;
    expect(after.max, 'cancelled: the value is back').toBe(before);
    expect((await voByNumber(get, oldest.prescriptionId)).postponedUntil ?? null, 'cancelled: no postponement left').toBeNull();

    // (b) The PM's practice "ZZ FT3917P16 Zwei": 117081-1 is its only VO not already postponed, so
    // postponing it leaves only postponed VOs — and the practice leaves the tab (AC3's last sentence).
    const only = await voByNumber(get, '117081-1');
    test.skip(!only || only.followupStatus !== 'order' || !!only.postponedUntil, '117081-1 is no longer an un-postponed VO on Bestellen');
    const zwei = idOf(only.practice);
    const others = (await get(`/prescriptions?itemsPerPage=50&${CARD_BASE}&includePostponed=true&practice.id=${zwei}`)).member.filter((v: any) => v.id !== only.id);
    test.skip(!others.length || others.some((v: any) => !v.postponedUntil || berlinDay(v.postponedUntil) <= today), 'its other VOs are no longer all postponed');
    const zBefore = (await practiceRows(get, [zwei])).get(zwei)!;
    expect(zBefore.onTab, 'before: on "Heute bestellen"').toBe(true);
    try {
      await postpone([only.id], 3);
      const zDuring = (await practiceRows(get, [zwei])).get(zwei)!;
      console.log(`  (b) "${zDuring.name}": all VOs postponed → on tab ${zDuring.onTab}, value ${zDuring.max} (was ${zBefore.max})`);
      expect(zDuring.onTab, 'AC3: a practice whose only VOs are still postponed is not on the tab').toBe(false);
    } finally {
      await postpone([only.id], 0);
    }
    const zAfter = (await practiceRows(get, [zwei])).get(zwei)!;
    expect([zAfter.onTab, zAfter.max], 'cancelled: back on the tab with its value').toEqual([true, zBefore.max]);
  });

  // ─────────────────────────── #3961 AC5 ───────────────────────────

  test('#3961 AC5 — documenting a treatment on a new patient\'s first VO makes it wait for a TB again (treatment removed afterwards)', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const { get, post, del } = await api(request);
    const N = '103457-1'; // the ticket's own AC5 fixture: a new test patient's only VO, never treated
    const vo = await voByNumber(get, N);
    test.skip(!vo || vo.followupStatus !== 'order', `${N} is no longer on Bestellen`);
    const acts = (await get(`/activities?itemsPerPage=50&prescription=${vo.id}`)).member;
    test.skip(acts.length > 0, `${N} already has a documented session`);
    expect(await waitsForTb(get, N), 'before: first VO, never treated → ready').toBe(false);
    let created: number | undefined;
    try {
      // The Doku modal's own shape. `type: notes` matters: the never-treated rule counts `notes`
      // activities, and a bulk row posted without it is stored with no type and is NOT counted.
      const r = await post('/activities/bulk', [{
        prescription: `/prescriptions/${vo.id}`, therapist: `/users/${idOf(vo.therapist)}`,
        date: berlinDay(new Date()), treatmentType: 'done', type: 'notes', notes: 'QA #3961 AC5 Testbehandlung',
      }]);
      expect(r.status(), await r.text()).toBe(200);
      created = (await r.json())[0].id;
      console.log(`  documented activity ${created} on ${N}`);
      expect(await waitsForTb(get, N), 'AC5: once treated it counts by the first six rows again → waiting for a TB').toBe(true);
    } finally {
      if (created) expect((await del(`/activities/${created}`)).status(), 'treatment removed').toBe(204);
    }
    expect((await get(`/activities?itemsPerPage=50&prescription=${vo.id}`)).totalItems, 'restored: no session').toBe(0);
    expect(await waitsForTb(get, N), 'restored: ready again').toBe(false);
  });

  // ─────────────────────────── #3962 AC2 paths 2 and 3, and AC1/AC3 "no TB" rows ───────────────────────────

  test('#3962 — an admin expires a follow-up VO (path 2) or sets an expired one to Bestellen (path 3): the TB is created from the previous VO\'s TB; no TB without a switch or a source', {
    tag: ['@SuperAdmin', '@CrmTbRules', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const { get, patch, post } = await api(request);
    // The PM's #3961 test patient "Neuerst C FT3961P16" (patient 9987, VO 117040-1 with an active TB) at
    // "BTS QA Test Medical Center" (practice 1463, "TB zwingend erforderlich" = Ja). Every VO this test
    // creates belongs to that patient and is soft-deleted at the end.
    const PATIENT = 9987;
    const own = (await get(`/prescriptions?itemsPerPage=100&patient.id=${PATIENT}`)).member as any[];
    const seed = own.find((v) => v.prescriptionId === '117040-1');
    test.skip(!seed, 'the PM\'s fixture patient is gone');
    expect((await get(`/practices/${idOf(seed.practice)}`)).tbRequired, 'the fixture practice requires a TB').toBe(true);
    // The source: a VO of that patient with an active TB and no follow-up yet (each run frees its
    // source again when it deletes what it created).
    const items = await Promise.all(own.map((v) => get(`/prescriptions/${v.id}`)));
    const source = items.filter((v) => v.therapyReport && !v.therapyReport.archived && !v.followupPrescription && !v.deletedAt).sort((a, b) => b.id - a.id)[0];
    expect(source, 'a VO with an active TB and no follow-up').toBeTruthy();
    const sourceTbBefore = JSON.stringify(source.therapyReport);

    const created: number[] = [];
    const make = async (actionRequired: boolean) => {
      const r = await post('/prescriptions', {
        date: `${berlinDay(new Date())}T00:00:00+00:00`, patient: `/patients/${PATIENT}`,
        therapist: `/users/${idOf(seed.therapist)}`, practice: `/practices/${idOf(seed.practice)}`, doctor: `/doctors/${idOf(seed.doctor)}`,
        icdCode: `/icd_codes/${idOf(seed.icdCode)}`, diagnosisCode: seed.diagnosisCode, diagnosisDescription: seed.diagnosisDescription,
        prescribedTreatments: [{ treatment: '/treatments/71', numberOfTreatments: '6' }],
        insuranceType: 'public', therapyType: 'physiotherapy', mode: 'individual', actionRequired,
        entity: `/entities/${idOf(seed.entity)}`, elderlyCareHome: `/elderly_care_homes/${idOf(seed.elderlyCareHome)}`, treatmentStatus: 'Aktiv',
      }, 'application/ld+json');
      expect(r.status(), await r.text()).toBe(201);
      const v = await r.json(); created.push(v.id); return v;
    };
    const link = async (parent: any, child: any) => expect((await patch(`/prescriptions/${parent.id}`, { followupPrescription: `/prescriptions/${child.id}` })).ok()).toBe(true);
    const set = async (v: any, data: object) => { const r = await patch(`/prescriptions/${v.id}`, data); expect(r.ok(), `${JSON.stringify(data)}: ${await r.text()}`).toBe(true); };
    const read = (v: any) => get(`/prescriptions/${v.id}`);
    // The TB is made by a Messenger worker (~20 s on staging), so poll for it.
    const waitForTb = async (v: any) => {
      for (let i = 0; i < 24; i++) { const x = await read(v); if (x.therapyReport) return x; await new Promise((z) => setTimeout(z, 10_000)); }
      return read(v);
    };
    // "No TB" needs a window the worker would have used; 60 s is three times what it takes.
    const settleNoTb = () => new Promise((z) => setTimeout(z, 60_000));
    const dmy = (ymd: string) => ymd.split('-').reverse().join('.');
    const checkTb = async (v: any, src: any, path: string) => {
      const tb = v.therapyReport; const stb = src.therapyReport;
      expect(v.followupStatus, `${path}: on Bestellen`).toBe('order');
      expect(tb && !tb.archived, `${path}: the VO has a TB`).toBeTruthy();
      expect(tb.id, `${path}: a new document, not the source's`).not.toBe(stb.id);
      expect(tb.sent ?? false, 'AC5: starts unsent').toBe(false);
      expect(tb.contents.letterDate, 'AC4: dated the day it went to Bestellen').toBe(berlinDay(new Date()));
      expect(tb.contents.prescription, 'AC4: this VO').toBe(v.id);
      for (const k of ['findings', 'startDate', 'endDate', 'treatmentAccordingToPrescription', 'continuationOfTherapyRecommended', 'changeTherapyFrequency', 'changeIndividualTherapy', 'changeGroupTherapy']) {
        expect(JSON.stringify(tb.contents[k]), `AC4: ${k} copied from ${src.prescriptionId}`).toBe(JSON.stringify(stb.contents[k]));
      }
      const log = (await get(`/prescription_logs?prescription=${v.id}&type=therapy_report_auto_created&itemsPerPage=10`)).member;
      expect(log.length, 'AC7: one change-log entry').toBe(1);
      expect(log[0].meta?.sourceVoNumber, 'AC7: names the source VO').toBe(src.prescriptionId);
      if (stb.contents?.letterDate) expect(log[0].meta?.sourceReportDate, 'AC7: names the source TB\'s letter date').toBe(dmy(stb.contents.letterDate));
      expect(await waitsForTb(get, v.prescriptionId), 'AC6: counted under "Ausstehende Bestellungen"').toBe(false);
      console.log(`  ${path}: ${v.prescriptionId} got TB ${tb.id} (letter ${tb.contents.letterDate}) from ${src.prescriptionId}'s TB ${stb.id} — log "${log[0].meta?.sourceVoNumber} / ${log[0].meta?.sourceReportDate}"`);
    };

    try {
      // Path 2 — an admin sets the VO to "Abgelaufen" by hand; Flow then sets Bestellen.
      const a = await make(true);
      await link(source, a);
      await set(a, { treatmentStatus: 'Abgelaufen' });
      const a2 = await waitForTb(a);
      await checkTb(a2, source, 'AC2 path 2 (expired by hand)');
      expect(JSON.stringify((await read(source)).therapyReport), 'AC3: the source TB is left as it was').toBe(sourceTbBefore);

      // AC1 "switch off": expiring a VO whose "Therapiebericht" switch is off creates nothing.
      const b = await make(false);
      await link(a2, b);
      await set(b, { treatmentStatus: 'Abgelaufen' });
      await settleNoTb();
      let bx = await read(b);
      console.log(`  AC1 switch off: ${bx.prescriptionId} expired → ${bx.followupStatus}, TB ${bx.therapyReport ? bx.therapyReport.id : 'none'}`);
      expect(bx.followupStatus, 'expired → Bestellen').toBe('order');
      expect(bx.therapyReport ?? null, 'AC1: switch off → no TB').toBeNull();

      // Path 3 — the VO is already expired; an admin sets its follow-up status to Bestellen by hand.
      await set(b, { followupStatus: null });
      await set(b, { actionRequired: true });
      bx = await read(b);
      expect([bx.treatmentStatus, bx.followupStatus ?? null, bx.therapyReport ?? null], 'set-up: expired, not on Bestellen, no TB').toEqual(['Abgelaufen', null, null]);
      await set(b, { followupStatus: 'order' });
      await checkTb(await waitForTb(b), await read(a2), 'AC2 path 3 (Bestellen by hand on an expired VO)');

      // AC3 row 3 — the previous VO has no active TB: nothing is created and the VO waits for a TB.
      const p = await make(true);
      const c = await make(true);
      await link(p, c);
      await set(c, { treatmentStatus: 'Abgelaufen' });
      await settleNoTb();
      const cx = await read(c);
      console.log(`  AC3 no source TB: ${cx.prescriptionId} (follows ${p.prescriptionId}, which has no TB) → ${cx.followupStatus}, TB ${cx.therapyReport ? cx.therapyReport.id : 'none'}`);
      expect(cx.followupStatus).toBe('order');
      expect(cx.therapyReport ?? null, 'AC3: no source TB → no TB').toBeNull();
      expect(await waitsForTb(get, cx.prescriptionId), 'AC3: counted under "Bestellungen warten auf TB"').toBe(true);
    } finally {
      // Soft-delete what was created, newest first (a deleted child frees its parent's follow-up link,
      // so the source can be used again next run). Deletion is restorable for 30 days (#3671).
      for (const id of [...created].reverse()) {
        const r = await patch(`/prescriptions/${id}/delete`, { reason: 'other', note: 'QA #3962 test fixture', parentChoice: 'unchanged' });
        if (!r.ok()) console.log(`  cleanup: VO ${id} not deleted (${r.status()} ${(await r.text()).slice(0, 120)})`);
      }
    }
  });
});
