import { test, expect, type Page, type BrowserContext } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, signedInReadOnly } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { RunningVosBlock } from '../../../Pages/therapist/therapist.running-vos-block.page';
import { DokuModalPage } from '../../../Pages/therapist/therapist.doku-modal.page';

/**
 * PRODUCTION — RC 3.17 #4267 (the "Zuletzt" hint and "Übernehmen" of an Ergo Blanko VO follow the latest session of
 * the last treatment day; PT Blanko keeps naming the whole day) and #4266 (an Ergo Blanko entry cannot repeat a
 * Heilmittel already documented on the VO that day). READ-ONLY.
 *
 * Production state (4 Nov 2026): of 564 Aktiv Ergo Blanko VOs (4,121 sessions) NONE holds two sessions on its last
 * treatment day and NONE uses Heilmittel 2 — so #4267's changed rows (3, 4) have no live fixture; row 1 and AC3 are
 * driven on screen (the window opened, "Übernehmen" pressed, nothing saved — the 418 guard records any write; leak
 * guard on the fixtures). #4266's refusal is server-side (the save answers 422) and cannot be provoked without a
 * write, so its rule is checked on the RECORD: since 3.17.0 went live no Ergo Blanko VO carries one Heilmittel twice
 * on one day among its delivered sessions; doubles saved before stay as they were (AC4); PT Blanko may (AC5).
 */
const RELEASE = '2026-11-02T23:40:00Z';
const pace = () => new Promise((z) => setTimeout(z, 13_000));
const idOf = (x: any) => Number(x?.id ?? String(x?.['@id'] ?? x).split('/').pop());
const day = (d: string) => String(d).slice(0, 10);
const de = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const treatCodes = (a: any) => (a.activityTreatments ?? []).filter((r: any) => r.treatment?.kind === 'treatment').sort((x: any, y: any) => x.id - y.id).map((r: any) => r.treatment.code);
const delivered = (a: any) => a.treatmentType !== 'planned' && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature) && a.visitKind !== 'l_ed';

let rq: APIRequestContext; let tok = '';
const g = (p: string) => prodGet(rq, tok, p, 'application/json');
const actsOf = async (ids: number[]) => { const out: any[] = []; for (let i = 0; i < ids.length; i += 30) out.push(...await g(`/activities?${ids.slice(i, i + 30).map((x) => `prescription[]=${x}`).join('&')}&itemsPerPage=5000`)); return out; };

test.describe('PRODUCTION #4267 / #4266 Ergo Blanko documentation: last-session hint, no repeated Heilmittel (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  const vos: any[] = []; const byVo = new Map<number, any[]>();
  test.beforeAll(async () => {
    test.setTimeout(900_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    const tot = (await prodGet(rq, tok, '/prescriptions?treatmentStatus=Aktiv&itemsPerPage=1')).totalItems;
    for (let pg = 1; pg <= Math.ceil(tot / 200); pg++) for (const v of await g(`/prescriptions?treatmentStatus=Aktiv&itemsPerPage=200&page=${pg}`)) if (v.blankoVO && ['ergotherapy', 'physiotherapy'].includes(v.therapyType)) vos.push(v);
    for (const a of await actsOf(vos.map((v) => v.id))) { const k = idOf(a.prescription); (byVo.get(k) ?? byVo.set(k, []).get(k)!).push(a); }
    console.log(`  Aktiv Blanko VOs: Ergo ${vos.filter((v) => v.therapyType === 'ergotherapy').length}, PT ${vos.filter((v) => v.therapyType === 'physiotherapy').length}; sessions ${[...byVo.values()].flat().length}`);
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('#4266 AC1/AC4/AC5 on the RECORD — no Ergo Blanko VO repeats a Heilmittel on one day since the release; PT Blanko may', {
    tag: ['@SuperAdmin', '@ErgoBlankoNoRepeat4266', '@ReadOnly'],
  }, async () => {
    const repeats = (v: any) => {
      const out: { day: string; code: string; newer: boolean }[] = [];
      const as = (byVo.get(v.id) ?? []).filter(delivered);
      for (const d of new Set(as.map((a) => day(a.date)))) {
        const onDay = as.filter((a) => day(a.date) === d);
        const seen = new Map<string, any[]>();
        for (const a of onDay) for (const c of new Set(treatCodes(a))) (seen.get(c) ?? seen.set(c, []).get(c)!).push(a);
        for (const [c, list] of seen) if (list.length > 1) out.push({ day: d, code: c, newer: list.some((a) => a.createdAt >= RELEASE) });
      }
      return out;
    };
    const ergo = vos.filter((v) => v.therapyType === 'ergotherapy'); const pt = vos.filter((v) => v.therapyType === 'physiotherapy');
    const ergoNew = ergo.flatMap((v) => repeats(v).filter((r) => r.newer).map((r) => `${v.prescriptionId} ${r.day} ${r.code}`));
    const ergoOld = ergo.flatMap((v) => repeats(v).filter((r) => !r.newer).map((r) => `${v.prescriptionId} ${r.day} ${r.code}`));
    const ptRep = pt.flatMap((v) => repeats(v).map((r) => `${v.prescriptionId} ${r.day} ${r.code}`));
    const sinceRelease = [...byVo.entries()].filter(([k]) => ergo.some((v) => v.id === k)).flatMap(([, a]) => a).filter((a) => a.createdAt >= RELEASE).length;
    console.log(`  Ergo Blanko sessions saved since the release ${sinceRelease}; days repeating a Heilmittel: since the release ${ergoNew.length}, before it ${ergoOld.length} (AC4, left as they were: ${ergoOld.slice(0, 5).join(' · ')}); PT Blanko repeats ${ptRep.length} (AC5 allows)`);
    expect(ergoNew, 'AC1: no repeated Heilmittel on one day saved since the release').toEqual([]);
  });

  test('#4267 AC1 row 1 + AC3 — the hint names the last session\'s Heilmittel and date; "Übernehmen" fills Heilmittel 1 only, never the minutes', {
    tag: ['@SuperAdmin', '@ErgoBlankoHint4267', '@ReadOnly'],
  }, async ({ browser }) => {
    test.setTimeout(1_500_000);
    // Fixtures: Ergo Blanko rows (one session on the last day, one code) and a PT Blanko row, each on its therapist's board, no session today.
    const today = new Date().toISOString().slice(0, 10);
    const pick = async (therapy: string, want: (as: any[]) => boolean, n: number) => {
      const out: any[] = [];
      for (const v of vos.filter((x) => x.therapyType === therapy)) {
        if (out.length >= n) break;
        const as = (byVo.get(v.id) ?? []).filter((a) => a.visitKind !== 'l_ed');
        if (!as.length || as.some((a) => day(a.date) === today) || !want(as)) continue;
        const b = await g(`/therapist-prescription-groups?therapist=${idOf(v.therapist)}`);
        if (!((b.member ?? b)?.[0]?.active ?? []).some((grp: any) => (grp.prescriptions ?? []).some((p: any) => p.prescriptionId === v.prescriptionId))) continue;
        out.push({ v, as, therapist: (await g(`/users/${idOf(v.therapist)}`)).fullName });
      }
      return out;
    };
    const lastDay = (as: any[]) => as.map((a) => day(a.date)).sort().pop()!;
    const archived = new Set<string>();
    for (let p = 1; p < 10; p++) { const x = await g(`/treatments?itemsPerPage=100&page=${p}`); for (const t of x) if (t.archivedAt) archived.add(t.code); if (x.length < 100) break; }
    const lastCode = (as: any[]) => { const d = lastDay(as); const s = as.filter((a) => day(a.date) === d); return s.length === 1 && treatCodes(s[0]).length === 1 ? treatCodes(s[0])[0] : null; };
    // Two with an ACTIVE code (row 1 as written) and one whose last session carries a RETIRED code (#4033 AC4: not taken over).
    const ergo = [...await pick('ergotherapy', (as) => { const c = lastCode(as); return !!c && !archived.has(c); }, 2), ...await pick('ergotherapy', (as) => { const c = lastCode(as); return !!c && archived.has(c); }, 1)];
    const pt = await pick('physiotherapy', (as) => { const d = lastDay(as); return new Set(as.filter((a) => day(a.date) === d).flatMap(treatCodes)).size >= 2; }, 1);
    const fx = [...ergo.map((f) => ({ ...f, kind: 'Ergo row 1' })), ...pt.map((f) => ({ ...f, kind: 'PT AC3' }))];
    expect(ergo.filter((f) => !archived.has(lastCode(f.as)!)).length, 'Ergo Blanko fixtures with an active code').toBeGreaterThan(0);
    const before = new Map(fx.map((f) => [f.v.id, (byVo.get(f.v.id) ?? []).length]));
    for (const f of fx) {
      const d = lastDay(f.as);
      const want = [...new Set(f.as.filter((a: any) => day(a.date) === d).sort((x: any, y: any) => x.id - y.id).flatMap(treatCodes))];
      await pace();
      const { ctx, page, unexpected } = await signedInReadOnly(browser, rq, { width: 1440, height: 1000 });
      try {
        const b = new RunningVosBlock(page); const doku = new DokuModalPage(page);
        await b.open(f.therapist, 1440, 1000);
        await b.search(f.v.prescriptionId);
        const i = (await b.rows()).findIndex((r) => r.vo === f.v.prescriptionId);
        expect(i, `${f.v.prescriptionId} is a row`).toBeGreaterThanOrEqual(0);
        await page.getByRole('checkbox', { name: 'Zeile auswählen' }).nth(i).click({ timeout: 15_000 });
        await doku.open(); await doku.noteField().waitFor({ timeout: 20_000 }); await page.waitForTimeout(3000);
        const text = await doku.modal().innerText();
        const m = text.match(/Zuletzt: ([^(\n]+?) \((\d\d\.\d\d\.\d{4})\)/);
        const hint = { codes: (m?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean), date: m?.[2] ?? '' };
        console.log(`  ${f.kind} ${f.v.prescriptionId}: last day ${de(d)} codes ${want.join(', ')} → hint "${m?.[0] ?? '(none)'}"`);
        expect(hint.date, 'the hint names the last treatment day').toBe(de(d));
        if (f.kind === 'PT AC3') expect(hint.codes.sort(), 'AC3: PT names the whole day').toEqual([...want].sort());
        else expect(hint.codes, 'AC1 row 1: the session\'s Heilmittel').toEqual(want);
        await doku.modal().getByText('Übernehmen', { exact: true }).first().click({ timeout: 10_000 });
        await page.waitForTimeout(1500);
        const after = (await doku.modal().innerText()).replace(/Zuletzt:[^\n]*\n?/, '').replace(/Übernehmen\n?/, '');
        const seg = (from: string, to: string) => { const a = after.indexOf(from); const b2 = after.indexOf(to, a + from.length); return a < 0 ? '' : after.slice(a + from.length, b2 < 0 ? undefined : b2); };
        const h1 = seg('Heilmittel 1', 'Dauer'); const h2 = seg('Heilmittel 2', 'Dauer');
        const minutesFilled = /Dauer \(Minuten\)[^\n]*\n\s*\d+/.test(after);
        console.log(`    after "Übernehmen": Heilmittel 1 "${h1.replace(/\s+/g, ' ').trim()}", Heilmittel 2 "${h2.replace(/\s+/g, ' ').trim()}", minutes filled ${minutesFilled}`);
        if (archived.has(want[0])) expect(h1.replace(/\s+/g, ' '), `#4033 AC4: the retired ${want[0]} is not taken over`).toMatch(/Heilmittel suchen/);
        else expect(h1, 'Heilmittel 1 takes the first code').toContain(want[0]);
        if (f.kind !== 'PT AC3') expect(h2.replace(/\s+/g, ' '), 'row 1: Heilmittel 2 stays empty').toMatch(/Heilmittel suchen/);
        expect(minutesFilled, '"Übernehmen" never fills the minutes').toBe(false);
        expect(unexpected(), 'nothing saved').toEqual([]);
      } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
    }
    const now = await actsOf(fx.map((f) => f.v.id));
    for (const f of fx) expect(now.filter((a) => idOf(a.prescription) === f.v.id).length, `${f.v.prescriptionId}: no session written`).toBe(before.get(f.v.id));
  });
});
