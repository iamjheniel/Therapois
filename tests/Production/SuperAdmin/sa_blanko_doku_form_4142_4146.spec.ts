import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, PROD_APP, prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';
import { openOptions, codesIn } from '../../../Pages/superadmin/sa.blanko-heilmittel.page';

/**
 * PRODUCTION — RC 3.17 #4142 (the documentation form of an Ergo Blanko VO offers exactly the VO's own Blanko Heilmittel)
 * and #4146 (a PT Blanko entry gets an optional third field "Ergänzendes Heilmittel": WPN-BV, HL-BV, KÄL-BV, HR-BV,
 * minus a code Heilmittel 1/2 already holds). Staging: sa_blanko_heilmittel_forms_4142_4146_4147.spec.ts.
 *
 * READ-ONLY. Driven on the WEB T Board as the Super Admin on each fixture's own therapist's board; every write is
 * answered in the browser (the 418 guard; #4146's save is a fake 201 whose BODY is the evidence). Leak guard: the
 * fixtures' sessions + `updatedAt`. The billing validation page's "Behandlung hinzufügen" is NOT used on production —
 * opening that page re-runs the checks, which writes verdict rows.
 *
 * Fixtures are picked LIVE from production's Aktiv Blanko VOs and must be a running ROW on their therapist's board
 * (a waiting follow-up, #4009, is no row). The expectation is computed from the catalogue: the VO's lines of kind
 * `treatment`, `bv: true`, not archived. No patient name is logged.
 */
const SUPPLEMENTARY = ['HL-BV', 'HR-BV', 'KÄL-BV', 'WPN-BV'];
const CORS = { 'access-control-allow-origin': PROD_APP, 'access-control-allow-credentials': 'true' };
const sorted = (a: readonly string[]) => [...a].sort();
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const pace = () => new Promise((z) => setTimeout(z, 13_000));

type Fx = { vo: string; id: number; therapist: string; therapistId: number; codes: string[]; offered: string[]; label: string };
type Harness = { ctx: BrowserContext; page: Page; b: RunningVosBlock; doku: DokuModalPage; bodies: any[]; unexpected: () => string[]; close: () => Promise<void> };

let rq: APIRequestContext; let tok = '';
const g = (p: string) => prodGet(rq, tok, p, 'application/json');

async function harness(browser: any, therapist: string, fakeSave = false): Promise<Harness> {
  const bodies: any[] = [];
  const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000, allow: /^POST \/activities\/check-overlap$/ });
  await page.route(`${PROD_API}/**`, async (r) => {
    const q = r.request();
    if (q.method() === 'POST' && /activities\/bulk/.test(q.url())) {
      const sent = JSON.parse(q.postData() || '[]'); bodies.push(sent);
      if (fakeSave) return r.fulfill({ status: 201, headers: CORS, contentType: 'application/json', body: JSON.stringify((Array.isArray(sent) ? sent : []).map((a: any, i: number) => ({ '@id': `/activities/99999${i}`, id: 999990 + i, ...a }))) });
      return r.fulfill({ status: 422, headers: CORS, contentType: 'application/ld+json', body: '{"violations":[]}' });
    }
    if (fakeSave && q.method() === 'POST' && /organizer\/bulk/.test(q.url())) return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: '{"count":0}' });
    return r.fallback();
  });
  const b = new RunningVosBlock(page);
  await b.open(therapist, 1440, 1000);
  return { ctx, page, b, doku: new DokuModalPage(page), bodies, unexpected,
    close: async () => { await page.goto('about:blank').catch(() => {}); await page.waitForTimeout(1500); await ctx.close(); } };
}
async function openDoku(h: Harness, vo: string) {
  await h.page.getByText('Auswahl aufheben', { exact: true }).click({ timeout: 3_000 }).catch(() => {});
  await h.b.search(vo);
  const i = (await h.b.rows()).findIndex((r) => r.vo === vo);
  expect(i, `${vo} is a row on the board`).toBeGreaterThanOrEqual(0);
  await h.page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
  await h.doku.open();
  await h.doku.noteField().waitFor({ timeout: 20_000 });
  await h.page.waitForTimeout(3000);
}
async function closeDoku(h: Harness) {
  await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
  if (await h.doku.modal().isVisible().catch(() => false)) await h.page.keyboard.press('Escape');
  await h.page.waitForTimeout(800);
  const v = h.page.getByText('Verwerfen', { exact: true }).filter({ visible: true });
  if (await v.count()) await v.click();
  await expect(h.doku.modal()).toBeHidden({ timeout: 10_000 });
}
async function fieldOptions(h: Harness, n = 0): Promise<string[]> {
  const opts = await openOptions(h.page, () => h.doku.modal().getByText('Heilmittel suchen', { exact: true }).nth(n).click({ timeout: 10_000 }));
  await h.page.keyboard.press('Escape'); await h.page.waitForTimeout(800);
  return codesIn(opts);
}

test.describe('PRODUCTION #4142 / #4146 the documentation form on Blanko VOs (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  const ergo: Fx[] = []; const pt: Fx[] = [];
  const before: Record<number, string> = {};
  const footprint = async (id: number) => JSON.stringify([(await prodGet(rq, tok, `/activities?prescription=${id}&itemsPerPage=1`)).totalItems, (await g(`/prescriptions/${id}`)).updatedAt]);

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const cat = new Map<string, any>();
    for (let p = 1; p < 10; p++) { const x = await g(`/treatments?itemsPerPage=100&page=${p}`); for (const t of x) cat.set(t.code, t); if (x.length < 100) break; }
    const usable = (c: string) => { const t = cat.get(c); return !!t && t.kind === 'treatment' && t.bv === true && !t.archivedAt; };
    // Every Aktiv Blanko VO, classified.
    const tot = (await prodGet(rq, tok, '/prescriptions?treatmentStatus=Aktiv&itemsPerPage=1')).totalItems;
    const cands: Fx[] = [];
    for (let pg = Math.ceil(tot / 200); pg >= 1; pg--) for (const v of await g(`/prescriptions?treatmentStatus=Aktiv&itemsPerPage=200&page=${pg}`)) {
      if (!v.blankoVO || !['ergotherapy', 'physiotherapy'].includes(v.therapyType)) continue;
      const codes = (v.prescribedTreatments ?? []).map((l: any) => l.treatment?.code).filter(Boolean);
      cands.push({ vo: v.prescriptionId, id: v.id, therapist: '', therapistId: idOf(v.therapist), codes, offered: codes.filter(usable), label: v.therapyType });
    }
    // Ergo classes of #4142 AC1 (first that is a row on its board): two Blanko codes; one Blanko code + fee/flat lines;
    // a code the catalogue rule drops (group / two-person code kept, retired or non-Blanko dropped); AC4 none.
    const classes: [string, (f: Fx) => boolean][] = [
      ['two Blanko codes (NOB-BV + PFB-BV)', (f) => sorted(f.offered).join() === 'NOB-BV,PFB-BV'],
      ['one Blanko code + fee/flat lines', (f) => f.offered.length === 1 && f.codes.length > 1],
      ['a two-person / group code', (f) => f.offered.some((c) => /-(2|G)-H-BV$/.test(c))],
      ['a code that is dropped (retired or non-Blanko)', (f) => f.offered.length >= 1 && f.codes.some((c) => cat.get(c)?.kind === 'treatment' && !usable(c))],
      ['AC4 — no Blanko Heilmittel', (f) => f.offered.length === 0],
    ];
    const boards = new Map<number, Set<string>>();
    const onBoard = async (f: Fx) => {
      if (!boards.has(f.therapistId)) {
        const b = await g(`/therapist-prescription-groups?therapist=${f.therapistId}`);
        const rows = new Set<string>(); for (const grp of ((b.member ?? b)?.[0]?.active ?? [])) for (const p of grp.prescriptions ?? []) rows.add(p.prescriptionId);
        boards.set(f.therapistId, rows);
      }
      return boards.get(f.therapistId)!.has(f.vo);
    };
    for (const [label, test1] of classes) {
      for (const f of cands.filter((c) => c.label === 'ergotherapy' && test1(c)).slice(0, 12)) if (await onBoard(f)) { ergo.push({ ...f, label }); break; }
    }
    for (const f of cands.filter((c) => c.label === 'physiotherapy' && c.offered.length).slice(0, 15)) if (await onBoard(f)) { pt.push({ ...f, label: 'PT Blanko' }); break; }
    for (const f of [...ergo, ...pt]) { f.therapist = (await g(`/users/${f.therapistId}`)).fullName; before[f.id] = await footprint(f.id); }
    console.log(`  ${cands.length} Aktiv Blanko VOs (Ergo ${cands.filter((c) => c.label === 'ergotherapy').length}, PT ${cands.filter((c) => c.label === 'physiotherapy').length})`);
    for (const f of [...ergo, ...pt]) console.log(`  fixture ${f.label}: ${f.vo} lists ${f.codes.join('+')} → expected ${f.offered.join(', ') || '(none)'}`);
  });
  test.afterAll(async () => {
    for (const f of [...ergo, ...pt]) expect(await footprint(f.id), `nothing written to ${f.vo}`).toBe(before[f.id]);
    console.log(`  leak guard: ${ergo.length + pt.length} VOs unchanged`);
    await rq?.dispose();
  });

  test('#4142 AC1/AC4 — an Ergo Blanko VO offers exactly its own Blanko Heilmittel (or nothing, with the note); typing narrows', {
    tag: ['@SuperAdmin', '@ErgoBlanko4142', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(1_500_000);
    expect(ergo.length, 'at least the two common classes are on production').toBeGreaterThanOrEqual(2);
    for (const f of ergo) {
      await pace();
      const h = await harness(browser, f.therapist);
      try {
        await openDoku(h, f.vo);
        const text = await h.doku.modal().innerText();
        if (f.offered.length) {
          const got = await fieldOptions(h);
          console.log(`  ${f.label} — ${f.vo}: offers ${got.join(', ')}`);
          expect(sorted(got), `${f.vo}: exactly the VO's own Blanko Heilmittel`).toEqual(sorted(f.offered));
          // Production has #4145's Heilmittel 2 switched on: that field offers the same (VO-own) list.
          if (/Heilmittel 2/.test(text)) {
            const h2 = await fieldOptions(h, 1);
            console.log(`    Heilmittel 2 offers ${h2.join(', ')}`);
            expect(sorted(h2), `${f.vo}: Heilmittel 2 offers the same list`).toEqual(sorted(f.offered));
          }
          if (f.offered.length > 1) {
            const first = f.offered[0];
            const narrowed = await openOptions(h.page, async () => {
              await h.doku.modal().getByText('Heilmittel suchen', { exact: true }).first().click({ timeout: 10_000 });
              await h.page.getByPlaceholder('Heilmittel suchen', { exact: true }).last().fill(first.slice(0, 2));
            });
            console.log(`    typing "${first.slice(0, 2)}" → ${codesIn(narrowed).join(', ')}`);
            expect(codesIn(narrowed), 'typing narrows').toEqual(f.offered.filter((c) => c.startsWith(first.slice(0, 2))));
            await h.page.keyboard.press('Escape');
          }
        } else {
          console.log(`  ${f.label} — ${f.vo}: note shown ${/Auf dieser VO ist noch kein Heilmittel eingetragen/.test(text)}`);
          expect(text.includes('Auf dieser VO ist noch kein Heilmittel eingetragen. Bitte zuerst in der VO ergänzen.'), 'AC4: the note').toBe(true);
          await h.doku.noteField().fill('qa4142 read-only');
          expect(await h.doku.modal().getByRole('button', { name: 'Speichern', exact: true }).isDisabled().catch(() => true), 'AC4: Speichern disabled').toBe(true);
        }
        await closeDoku(h);
        expect(h.bodies, 'nothing was sent').toEqual([]);
        expect(h.unexpected(), 'no write tried').toEqual([]);
      } finally { await h.close(); }
    }
  });

  test('#4146 AC1-AC3 — PT Blanko: H1/H2 keep their list, "Ergänzendes Heilmittel" offers the four minus what H1 holds; it is sent with the entry', {
    tag: ['@SuperAdmin', '@PtSupplementary4146', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(600_000);
    expect(pt.length, 'a PT Blanko VO that is a row on its board').toBe(1);
    const f = pt[0];
    await pace();
    const h = await harness(browser, f.therapist, true);
    try {
      await openDoku(h, f.vo);
      const text = await h.doku.modal().innerText();
      expect(/Heilmittel 1 \*/.test(text), 'Heilmittel 1 *').toBe(true);
      expect(/Heilmittel 2(?! \*)/.test(text), 'Heilmittel 2 (optional)').toBe(true);
      expect(/Heilmittel 2[\s\S]*Ergänzendes Heilmittel/.test(text), 'AC1: the new field, after Heilmittel 2').toBe(true);
      expect(/Ergänzendes Heilmittel \*/.test(text), 'AC1: optional — no required mark').toBe(false);
      const h1 = await fieldOptions(h, 0); const h2 = await fieldOptions(h, 1); const sup = await fieldOptions(h, 2);
      console.log(`  ${f.vo}: H1 ${h1.join(', ')} | H2 ${h2.join(', ')} | Ergänzendes Heilmittel ${sup.join(', ')}`);
      expect(sorted(sup), 'AC2: exactly the four supplementary codes').toEqual(SUPPLEMENTARY);
      expect(h1, 'AC4: H1 keeps HR-BV').toContain('HR-BV');
      expect(h2).toEqual(h1);
      // AC2: once H1 holds HR-BV, the supplementary no longer offers it.
      await h.doku.modal().getByText('Heilmittel suchen', { exact: true }).nth(0).click();
      await h.page.getByText('HR-BV', { exact: true }).last().click({ timeout: 10_000 });
      await h.page.waitForTimeout(800);
      const sup2 = codesIn(await openOptions(h.page, () => h.doku.modal().getByText('Heilmittel suchen', { exact: true }).last().click({ timeout: 10_000 })));
      console.log(`  with H1 = HR-BV the supplementary offers ${sup2.join(', ')}`);
      expect(sorted(sup2), 'AC2: HR-BV is not offered once H1 holds it').toEqual(SUPPLEMENTARY.filter((c) => c !== 'HR-BV'));
      await h.page.getByText('WPN-BV', { exact: true }).last().click({ timeout: 10_000 });
      await h.page.waitForTimeout(800);
      await h.doku.noteField().fill('qa4146 production read-only', { timeout: 10_000 });
      const sb = h.doku.modal().getByText('Dauer (Minuten)').first();
      if (await sb.count()) { const i = h.doku.modal().locator('input:visible'); for (let k = 0; k < await i.count(); k++) { const ph = await i.nth(k).getAttribute('placeholder'); if (/Minuten|Dauer/i.test(ph ?? '')) await i.nth(k).fill('20'); } }
      await h.doku.modal().getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
      for (let i = 0; i < 40 && !h.bodies.length; i++) {
        const again = h.page.getByText(/^(Trotzdem speichern|Bestätigen)$/).filter({ visible: true });
        if (await again.count()) await again.first().click({ timeout: 5_000 }).catch(() => {});
        await h.page.waitForTimeout(250);
      }
      expect(h.bodies.length, 'the save went out (answered in the browser)').toBeGreaterThan(0);
      const entry = h.bodies[0][0];
      const tid = async (code: string) => (await g(`/treatments?code=${encodeURIComponent(code)}`)).find((t: any) => t.code === code)?.id;
      console.log(`  body: treatment ${entry.treatment}, supplementaryTreatment ${entry.supplementaryTreatment}`);
      expect(entry.treatment, 'H1 = HR-BV').toBe(`/treatments/${await tid('HR-BV')}`);
      expect(entry.supplementaryTreatment, 'AC3: the supplementary Heilmittel is sent with the entry').toBe(`/treatments/${await tid('WPN-BV')}`);
      expect(h.unexpected(), 'no other write tried').toEqual([]);
    } finally { await h.close(); }
  });
});
