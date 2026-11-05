import { test, expect, type Page, type BrowserContext, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';
import { SaveRefreshPage } from '../../../Pages/superadmin/sa.save-refresh.page';

/**
 * RC 3.16 #3976 (fix 056bd1215 / PR #4005, "wait for the persisted cache restore") — reopening a scan fills
 * the VO form every time: first opening, reload, leaving and coming back, a new tab.
 *
 * READ-ONLY: the forms are opened and read, never saved — the seven scans are the ticket's test material
 * and must stay unlinked. One browser context per scan keeps the browser's saved data between openings,
 * which is the whole point (the bug was a persisted-cache hit on the second opening); the session is
 * seeded reload-safe (#3761).
 *
 * The form is read as a SNAPSHOT: every field button's accessible name ("Versicherungsart: GKV", "Patient:
 * …") plus every input's value keyed by its placeholder, after the form has stopped changing.
 */
const API = 'https://api.staging.therapios.de';
const ADMIN = STAGING_CREDENTIALS.admin;

/** [upload id, scan id, how the scan found its patient] — AC3's table. */
const SCANS: [string, number, string, string][] = [
  ['ADM-1388', 17139, 'by insurance number', ''],
  ['ADM-1385', 17136, 'by insurance number', ''],
  ['ADM-1382', 17133, 'by name and birth date', ''],
  ['ADM-1379', 17125, 'patient found when the form opens', ''],
  ['ADM-1391', 17142, 'no patient found', ''],
  ['ADM-1389', 17140, 'by insurance number', '/v1'],
];

type Snap = Record<string, string>;

async function snapshot(page: Page): Promise<Snap> {
  return page.evaluate(() => {
    // The v1 form names no field: read every visible text in the form column (left of the scan pane),
    // keyed by the label painted above it, plus every input's value.
    if (location.pathname.startsWith('/v1/')) {
      const out: Record<string, string> = {};
      const leaves = [...document.querySelectorAll('#root *')].filter((e) => e.childElementCount === 0 && (e as HTMLElement).getClientRects().length > 0 && e.getBoundingClientRect().left < 700 && e.getBoundingClientRect().top > 300)
        .map((e) => ({ t: (e.textContent || '').trim(), x: Math.round(e.getBoundingClientRect().left / 20), y: Math.round(e.getBoundingClientRect().top) })).filter((x) => x.t);
      leaves.forEach((l, i) => { out[`text@${l.x}:${i}`] = l.t; });
      document.querySelectorAll('input, textarea').forEach((el, i) => {
        const e = el as HTMLInputElement;
        if (e.getClientRects().length && e.value && e.getBoundingClientRect().left < 700 && e.type !== 'checkbox') out[`[${e.placeholder || `input#${i}`}]`] = e.value;
      });
      return out;
    }
    const out: Record<string, string> = {};
    for (const b of document.querySelectorAll('[aria-label]')) {
      const l = b.getAttribute('aria-label') || '';
      const m = l.match(/^([A-ZÄÖÜa-zäöü][\wÄÖÜäöüß \-/().]{1,40}): (.*)$/s);
      if (m && (b as HTMLElement).getClientRects().length) out[m[1]] = m[2].trim();
    }
    document.querySelectorAll('input, textarea').forEach((el, i) => {
      const e = el as HTMLInputElement;
      if (!e.getClientRects().length || e.type === 'checkbox' || e.type === 'radio') return;
      const key = e.getAttribute('aria-label') || e.placeholder || e.name || `input#${i}`;
      if (e.value) out[`[${key}]`] = e.value;
    });
    return out;
  });
}

/** Reads the form once it has stopped changing (two equal snapshots 2 s apart, after the patient settles). */
async function settledSnapshot(page: Page): Promise<Snap> {
  await page.getByText('Speichern', { exact: true }).first().waitFor({ timeout: 180_000 });
  let last = '', snap: Snap = {};
  await expect.poll(async () => {
    snap = await snapshot(page);
    const key = JSON.stringify(snap);
    const ok = key === last && Object.keys(snap).length > 5; last = key; return ok;
  }, { timeout: 90_000, intervals: [2_000, 3_000] }).toBe(true);
  return snap;
}

/** v1: compare the ORDERED visible texts, ignoring the front upload field's own text (the known gap). */
function diffValues(a: Snap, b: Snap): string[] {
  // Icon glyphs (private-use characters) and blanks come and go with the upload field's own content, so
  // only texts carrying a letter or digit are compared.
  const vals = (x: Snap) => Object.values(x).filter((t) => /[\p{L}\p{N}]/u.test(t) && !/^(ADM-\d+|Vorderseiten-Upload)/.test(t));
  const A = vals(a), B = vals(b);
  const d: string[] = [];
  for (let i = 0; i < Math.max(A.length, B.length); i++) if (A[i] !== B[i]) d.push(`#${i}: "${A[i] ?? '—'}" → "${B[i] ?? '—'}"`);
  const up = (x: Snap) => Object.values(x).find((t) => /^(ADM-\d+|Vorderseiten-Upload)/.test(t));
  if (up(a) !== up(b)) d.push(`Vorderseite Upload-ID: "${up(a)}" → "${up(b)}"`);
  return d;
}

function diff(a: Snap, b: Snap): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]).map((k) => `${k}: "${a[k] ?? '—'}" → "${b[k] ?? '—'}"`);
}

test.describe('#3976 reopening a scan fills the VO form every time', () => {
  test.describe.configure({ mode: 'serial' });
  let api: APIRequestContext;
  test.beforeAll(async ({ playwright }) => { api = await playwright.request.newContext(); });
  test.afterAll(async () => { await api?.dispose(); });

  for (const [upload, imageId, how, form] of SCANS) {
    test(`AC1/AC2/AC3 — ${form ? 'v1 form, ' : ''}${upload} (${how}): first opening, reload, leave and return, new tab, third reload — all the same`, {
      tag: ['@SuperAdmin', '@ScanReopen3976', '@ReadOnly'],
    }, async ({ browser }) => {
      test.setTimeout(600_000);
      const ctx: BrowserContext = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 1000 } });
      const page = await ctx.newPage();
      await new SaveRefreshPage(api, page).seedSession(ADMIN);
      const writes: string[] = [];
      ctx.on('request', (r) => { if (r.url().startsWith(API) && !['GET', 'OPTIONS'].includes(r.method()) && !/token\/refresh|\/auth$|lookup|detect-lhb|preview-creation|duplicate-check|check-creation/.test(r.url())) writes.push(`${r.method()} ${r.url().replace(API, '')}`); });
      const url = `${form}/vo-management/add?imageId=${imageId}`;

      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const s1 = await settledSnapshot(page);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const s2 = await settledSnapshot(page);
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4_000);
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const s3 = await settledSnapshot(page);
      const tab = await ctx.newPage();
      await tab.goto(url, { waitUntil: 'domcontentloaded' });
      const s4 = await settledSnapshot(tab);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const s5 = await settledSnapshot(page);

      const pick = (s: Snap) => Object.fromEntries(Object.entries(s).filter(([k]) => /Patient|Fachbereich|Versicherungsart|Versichertenstatus|Versicherung|Vorderseite|Ausstellungsdatum|VO-Nummer|ICD|Diagnose/i.test(k)));
      console.log(`[#3976] ${form ? 'v1 ' : ''}${upload} (${how}) opening 1: ${JSON.stringify(pick(s1))}`);
      const all: [string, Snap][] = [['reload', s2], ['leave and return', s3], ['new tab', s4], ['third reload', s5]];
      const upFieldDiffs: string[] = [];
      for (const [label, s] of all) {
        const d = form ? diffValues(s1, s) : diff(s1, s);
        const other = d.filter((x) => !/Vorderseite|Vorderseiten-Upload/.test(x));
        upFieldDiffs.push(...d.filter((x) => /Vorderseite|Vorderseiten-Upload/.test(x)).map((x) => `${label}: ${x}`));
        console.log(`[#3976]   ${label}: ${other.length ? `DIFFERS ${JSON.stringify(other)}` : 'every value the same as opening 1'}${d.length > other.length ? ` (Vorderseite Upload-ID: ${d.filter((x) => /Vorderseite/.test(x)).join('; ')})` : ''}`);
        expect(other, `${upload}, ${label}: AC2 — same values as the first opening`).toEqual([]);
      }
      if (upFieldDiffs.length) console.log(`[#3976]   KNOWN GAP ${upload}: ${upFieldDiffs[0]} (and ${upFieldDiffs.length - 1} more) — the PM's follow-up ticket`);
      console.log(`[#3976]   writes sent: ${JSON.stringify(writes)}`);
      expect(writes, 'nothing saved').toEqual([]);
      if (how !== 'no patient found') expect(Object.entries(s1).some(([k, v]) => (/^Patient/.test(k) && v) || /Theresia Helly/.test(v)), `${upload}: the patient is filled`).toBe(true);
      if (form) console.log(`[#3976]   v1 opening 1 visible: ${JSON.stringify(Object.values(s1).filter((t) => /Helly|GKV|Ergotherapie|AOK|R26|Z89|EN2|50001|27\.08|ADM-/.test(t)))}`);
      await ctx.close();
    });
  }
});
