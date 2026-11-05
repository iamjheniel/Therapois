import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';
import { mintUiSession, STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3923 (commit 82833efd88, PR #3983) — billing validation warns when a patient's home visit (HB
 * fee) is billed on two VOs of the same Gesellschaft and discipline on the same day.
 *
 * The new check is validation id 56 `house_visit_across_vos` (billing, plausibility, severity WARNING);
 * today's same-VO check id 45 `house_visit_plausibility` stays an error.
 *
 * The ORACLE is independent of the check: each VO's sessions (`/activities?prescription[]=`, which embed
 * their Heilmittel with code + kind) give the days carrying an HB FEE position on a carried-out session;
 * the patient's other non-deleted VOs with the same Gesellschaft and Fachbereich give the clashes; and
 * "bereits abgerechnet" is rebuilt from AC4's three conditions (Abgerechnet / a SENT billing run / a PKV
 * invoice in any status but Nicht gesendet and Storniert, never a Storno).
 *
 * WRITES, narrowly: opening a VO's validation page re-runs its billing checks (that is what the page does
 * on every load) — this refreshes check RESULTS only. The file opens 8967-1/-2 (the ticket's own example)
 * and two of the PM's test VOs. Nothing is validated, no Heilmittel is removed, nothing is saved.
 */

const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;

/** The PM's fixtures (patients 116009 … 116027, all "FT3923P16" test data) and the ticket's own pair. */
const FIXTURES = ['116009-1', '116009-2', '116009-3', '116009-4', '116009-5', '116009-7', '116010-1', '116011-1', '116012-1', '116013-1', '116014-1', '116015-1', '116027-1'];
const TICKET_PAIR = ['8967-1', '8967-2'];

const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);
const de = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const isHbFee = (t: any) => t?.kind === 'per_treatment_fee' && /HB/.test(t?.code ?? '');

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password }, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const vo = async (n: string) => (await get(`/prescriptions?exact[prescriptionId]=${n}&itemsPerPage=1`)).member[0];

  /** Days (YYYY-MM-DD) on which a VO carries an HB fee on a carried-out (not planned) session. */
  const hbDays = async (voId: number) => {
    const acts = (await get(`/activities?prescription[]=${voId}&itemsPerPage=500`)).member ?? [];
    return new Set<string>(acts.filter((a: any) => a.treatmentType !== 'planned' && (a.activityTreatments ?? []).some((x: any) => isHbFee(x.treatment)))
      .map((a: any) => String(a.date).slice(0, 10)));
  };
  /** Billing-run status by id, read once from the collection (`GET /billing_batches/{id}` answers 422, #3288). */
  let batchStatus: Map<number, string> | null = null;
  const statusOfBatch = async (id: number) => {
    if (!batchStatus) {
      batchStatus = new Map();
      // The collection caps a page at 50 whatever itemsPerPage asks for — read until a page comes back empty.
      for (let p = 1; ; p++) {
        const b = await get(`/billing_batches?itemsPerPage=50&page=${p}`);
        for (const x of b.member ?? []) batchStatus.set(Number(x.id), x.status);
        if (!(b.member ?? []).length || (b.totalItems !== undefined && batchStatus.size >= b.totalItems)) break;
      }
    }
    return batchStatus.get(id);
  };
  /** AC4's three conditions. */
  const billed = async (o: any) => {
    if (o.treatmentStatus === 'Abgerechnet') return true;
    const links = (await get(`/prescription_billing_batches?prescription.id=${o.id}&itemsPerPage=50`)).member ?? [];
    for (const l of links) {
      // The link renders as "/billing_batches/{id}/optica-export", so the id is NOT the trailing number (#3821).
      const id = Number(String(l.billingBatch?.['@id'] ?? l.billingBatch).match(/billing_batches\/(\d+)/)?.[1]);
      if ((await statusOfBatch(id)) === 'complete_and_sent') return true;
    }
    const inv = (await get(`/invoices?prescription=${o.id}&groups[]=invoice-list:read&itemsPerPage=50`)).member ?? [];
    return inv.some((i: any) => i.invoiceType === 'pkv' && !['not_sent', 'cancelled'].includes(i.status));
  };
  /** The warning lines the check must produce for one VO, rebuilt from the sessions. */
  const expectedLines = async (v: any): Promise<string[]> => {
    const mine = await hbDays(v.id);
    if (!mine.size) return [];
    const siblings = ((await get(`/prescriptions?patient.id=${idOf(v.patient)}&itemsPerPage=100`)).member ?? [])
      .filter((o: any) => o.id !== v.id && idOf(o.entity) === idOf(v.entity) && o.therapyType === v.therapyType && !o.deletedAt);
    const lines: string[] = [];
    for (const o of siblings) {
      const theirs = await hbDays(o.id);
      const both = [...mine].filter((d) => theirs.has(d));
      if (!both.length) continue;
      const state = (await billed(o)) ? 'bereits abgerechnet' : 'noch nicht abgerechnet';
      for (const d of both) lines.push(`Hausbesuch am ${de(d)} auch auf VO ${o.prescriptionId} (${state})`);
    }
    return lines.sort();
  };
  /** The stored verdict of a check on a VO: {passed, lines}. */
  const verdict = async (voId: number, checkId: number) => {
    const rows = (await get(`/prescription_validations?prescription=${voId}&itemsPerPage=200`)).member ?? [];
    const r = rows.find((x: any) => idOf(x.validation) === checkId);
    return r ? { passed: r.passed as boolean, lines: String(r.autoNote ?? '').split('\n').map((l) => l.trim()).filter(Boolean).sort() } : null;
  };
  return { get, vo, expectedLines, verdict, hbDays };
}

/** Opens a VO's billing validation page as a regular Admin; the page runs the checks on load. */
async function openValidation(page: Page, voId: number) {
  await mintUiSession(page, ADMIN);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const ran = page.waitForResponse((r) => r.url().includes(`/prescriptions/${voId}/check-billing-validation`), { timeout: 180_000 });
  await page.goto(`/billing/validate/${voId}`, { waitUntil: 'domcontentloaded' });
  await ran;
  await page.waitForTimeout(4_000);
  const all = page.getByText('Alle Prüfungen anzeigen', { exact: true }).filter({ visible: true }).first();
  if (await all.isVisible({ timeout: 10_000 }).catch(() => false)) { await all.click(); await page.waitForTimeout(1_500); }
}

/** Painted leaves of the page, plus the colour of every "Hausbesuch am …" note line. */
async function readChecks(page: Page) {
  return page.evaluate(() => {
    const leaves = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0);
    // The note's lines paint as ONE leaf joined by "\n", so split them.
    const texts = leaves.flatMap((e) => (e.textContent || '').split('\n')).map((t) => t.trim()).filter(Boolean);
    return { texts };
  });
}

test.describe('#3923 billing validation warns when a home visit is billed on two VOs the same day', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1/AC5/AC9 — the new check is registered as a WARNING beside today\'s same-VO check, which stays an error', {
    tag: ['@SuperAdmin', '@HomeVisitAcrossVos', '@ReadOnly'],
  }, async ({ request }) => {
    const a = await api(request);
    const v = (await a.get('/validations?itemsPerPage=200')).member;
    const across = v.find((x: any) => x.description === 'house_visit_across_vos');
    const within = v.find((x: any) => x.description === 'house_visit_plausibility');
    console.log(`[#3923] ${JSON.stringify({ id: across?.id, timing: across?.timing, category: across?.category, severity: across?.severity, scope: across?.scope })} | id ${within.id} ${within.description}: ${within.severity}`);
    expect(across).toMatchObject({ timing: 'billing', category: 'plausibility', severity: 'warning', isAutoCheck: true });
    expect(within).toMatchObject({ timing: 'billing', category: 'plausibility', severity: 'error' });
  });

  test('AC2/AC3/AC4 — every fixture\'s stored warning equals the clashes rebuilt from its sessions, with the billed state', {
    tag: ['@SuperAdmin', '@HomeVisitAcrossVos', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    let warned = 0, quiet = 0;
    const states = new Set<string>();
    for (const n of FIXTURES) {
      const v = await a.vo(n);
      const want = await a.expectedLines(v);
      const got = await a.verdict(v.id, 56);
      console.log(`[#3923] ${n} (${v.therapyType}, entity ${idOf(v.entity)}, ${v.treatmentStatus}${v.validationStatus ? `, ${v.validationStatus}` : ''}): expected ${JSON.stringify(want)} | stored ${got ? `${got.passed ? 'passed' : 'WARN'} ${JSON.stringify(got.lines)}` : 'none'}`);
      if (!got) continue; // a VO never checked since the deploy carries no verdict
      expect(got.lines, `${n}: the warning's lines`).toEqual(want);
      expect(got.passed, `${n}: passes exactly when there is no clash`).toBe(want.length === 0);
      want.length ? warned++ : quiet++;
      want.forEach((l) => states.add(l.match(/\((.*)\)$/)![1]));
    }
    console.log(`[#3923] ${warned} VOs warn, ${quiet} pass; billed states seen: ${[...states].join(', ')}`);
    expect(warned).toBeGreaterThan(0);
    expect(quiet).toBeGreaterThan(0);
    expect([...states].sort()).toEqual(['bereits abgerechnet', 'noch nicht abgerechnet']);
  });

  test('AC2 rows — the controls that must NOT warn each differ from a warning pair by exactly one condition', {
    tag: ['@SuperAdmin', '@HomeVisitAcrossVos', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const h1 = await a.vo('116009-1');
    const d1 = await a.hbDays(h1.id);
    const rows: [string, string][] = [
      ['116009-3', 'other discipline (Ergotherapie)'],
      ['116009-4', 'other Gesellschaft'],
    ];
    for (const [n, why] of rows) {
      const v = await a.vo(n);
      const shared = [...(await a.hbDays(v.id))].filter((d) => d1.has(d));
      const verdict = await a.verdict(v.id, 56);
      console.log(`[#3923] ${n} — ${why}: therapy ${v.therapyType}, entity ${idOf(v.entity)} vs 116009-1 ${h1.therapyType}/${idOf(h1.entity)}; HB days shared with 116009-1 ${JSON.stringify(shared)}; verdict ${verdict?.passed}`);
      expect(shared.length, `${n} has an HB on a day 116009-1 also has one — the condition is real`).toBeGreaterThan(0);
      expect(verdict?.passed, `${n}: no warning`).toBe(true);
    }
    // Same day, sessions but no HB: 116009-1 has HB on 05.10, 116009-2 a session that day without one.
    const h2 = await a.vo('116009-2');
    const acts2 = (await a.get(`/activities?prescription[]=${h2.id}&itemsPerPage=200`)).member;
    const noHb = acts2.filter((x: any) => !x.activityTreatments.some((t: any) => isHbFee(t.treatment))).map((x: any) => String(x.date).slice(0, 10)).filter((d: string) => d1.has(d));
    const v1 = await a.verdict(h1.id, 56);
    console.log(`[#3923] 116009-2 sessions WITHOUT an HB on 116009-1's HB days: ${JSON.stringify(noHb)}; 116009-1 lines naming 116009-2 ${JSON.stringify(v1?.lines.filter((l) => l.includes('116009-2')))}`);
    for (const d of noHb) expect(v1!.lines.some((l) => l.includes(de(d)) && l.includes('116009-2')), `no line for ${de(d)}`).toBe(false);
  });

  test('On screen — the ticket\'s own pair 8967-1/-2: each names the other in an amber "Hinweis", not a red failure', {
    tag: ['@SuperAdmin', '@HomeVisitAcrossVos'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    for (const n of TICKET_PAIR) {
      const v = await a.vo(n);
      const want = await a.expectedLines(v);
      const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de' });
      const page = await ctx.newPage();
      await openValidation(page, v.id);
      const { texts } = await readChecks(page);
      const painted = texts.filter((t) => /^Hausbesuch am /.test(t)).sort();
      const stored = await a.verdict(v.id, 56);
      // The colour of the group holding the lines: amber Hinweis, never the red "fehlgeschlagen".
      const group = await page.getByText(/^Hausbesuch am /).first().evaluate((e) => {
        let el: Element | null = e;
        for (let i = 0; el && i < 12; i++, el = el.parentElement) {
          const t = (el as HTMLElement).innerText || '';
          if (/Hinweise? \(\d+\)|fehlgeschlagen \(\d+\)/.test(t)) return t.match(/(Hinweise? \(\d+\)|\d+ fehlgeschlagen \(\d+\))/)![1];
        }
        return null;
      }).catch(() => null);
      console.log(`[#3923] ${n} (${v.prescriptionId}, patient ${idOf(v.patient)}): expected ${JSON.stringify(want)} | painted ${JSON.stringify(painted)} | group "${group}" | stored ${stored?.passed}`);
      await page.screenshot({ path: test.info().outputPath(`3923-${n}.png`), fullPage: false });
      expect(want.length, `${n}: the ticket's pair still clashes`).toBeGreaterThan(0);
      expect(painted).toEqual(want);
      expect(group, 'the lines sit in the amber "Hinweise" group').toMatch(/^Hinweise? \(/);
      expect(stored?.passed).toBe(false);
      await ctx.close();
    }
  });

  test('AC9 on screen — today\'s same-VO check still fails in red (116015-1: two HB positions in one VO)', {
    tag: ['@SuperAdmin', '@HomeVisitAcrossVos'],
  }, async ({ browser, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const v = await a.vo('116015-1');
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de' });
    const page = await ctx.newPage();
    await openValidation(page, v.id);
    const { texts } = await readChecks(page);
    const note = texts.find((t) => t.startsWith('Mehrere Hausbesuch-Positionen am selben Tag'));
    const failedGroup = texts.find((t) => /fehlgeschlagen \(\d+\)/.test(t));
    console.log(`[#3923] 116015-1: "${note}" | group "${failedGroup}" | across-VOs lines ${texts.filter((t) => /^Hausbesuch am /.test(t)).length}`);
    expect(note).toBe('Mehrere Hausbesuch-Positionen am selben Tag: 29.09.2026: 2 Hausbesuch-Positionen (HBH-PT, HB-PT).');
    expect(failedGroup).toBeTruthy();
    expect((await a.verdict(v.id, 45))?.passed).toBe(false);
    await ctx.close();
  });
});
