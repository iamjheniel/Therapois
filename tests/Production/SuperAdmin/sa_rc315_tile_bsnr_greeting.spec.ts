import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { pdfDocText } from '../../../Pages/util/pdf-layout';

/**
 * RC 3.15 on PRODUCTION — #3873 ("VO läuft ab ≤ 7 T" lists not-started VOs by Startfrist), #3859
 * (a merged practice keeps a main BSNR row) and #3848 (letters greet a patient without Anrede by full
 * name). All three verified on staging first.
 *
 * STRICTLY READ-ONLY. GETs plus login. Letters are READ, never generated: the Vorabinformationen real
 * users produced since the 2026-10-09 deploy, the stored PDFs of invoices issued since then, and the
 * Zahlungserinnerung — which is rendered on demand and never stored (#3559), so downloading one writes
 * nothing. #3859's merge is a console command and is not run.
 *
 * PRIVACY: production letters carry real names. Greetings are compared against the patient record in
 * code and only their SHAPE is logged ("slash+FULL", "Frau", …) — never a name.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const CUTOVER = '2026-10-09T09:31'; // first post-deploy Vorabinformation (#3886's archive cutover)

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  expect(token, 'logged in').toBeTruthy();
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const pdf = async (url: string, auth = true): Promise<{ status: number; text: string }> => {
    for (let i = 0; ; i++) {
      const r = await request.get(url.startsWith('http') ? url : `${API}${url}`, { headers: auth && !url.startsWith('https://therapios') ? { Authorization: `Bearer ${token}` } : {}, timeout: 300_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 3) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
      return { status: r!.status(), text: r!.ok() ? pdfDocText(Buffer.from(await r!.body())).replace(/\s+/g, ' ') : '' };
    }
  };
  return { get, pdf };
}

/** The greeting's SHAPE against the patient record — the names never leave this function. */
function greetingShape(text: string, p: any): string {
  const greet = /Sehr geehrte[^,]{0,80},/.exec(text)?.[0] ?? '';
  if (greet === `Sehr geehrte/r ${p.firstName} ${p.lastName},`) return 'slash+FULL';
  if (greet === `Sehr geehrte/r ${p.lastName},`) return 'slash+LAST';
  if (greet === `Sehr geehrte Frau ${p.lastName},`) return 'Frau';
  if (greet === `Sehr geehrter Herr ${p.lastName},`) return 'Herr';
  return greet ? 'other' : 'none';
}
const hasAnrede = (p: any) => p.salutation === 'Frau' || p.salutation === 'Herr';
/** A person-type billing contact is greeted INSTEAD of the patient (AC3) — partition those out first. */
const greetsGuardian = (p: any) => (p.patientAddresses ?? []).some((a: any) => a.isBilling && a.type && a.type !== 'care_home' && a.personName);
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);

test.describe('RC 3.15 #3873 #3859 #3848 — production, read-only', () => {
  // ─────────────────────────── #3873 ───────────────────────────

  test('#3873 AC1/AC2 — every row on "VO läuft ab ≤ 7 T" is a not-started VO due by its OWN Startfrist, and no qualifying VO is missing', {
    tag: ['@SuperAdmin', '@ProdRc315Tile', '@ReadOnly', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const { get } = await api(request);
    const risks = await get('/kpis/orga/risks');
    const m = risks.member?.[0] ?? risks;
    const rows = m.rows.filter((r: any) => r.tile === 'laeuftAb');
    expect(m.tiles.laeuftAb, 'AC5-style: the tile count equals its rows').toBe(rows.length);
    // AC2: the row's date IS the VO's own serialized Startfrist, not a copy the tile computes.
    const vos = new Map<number, any>();
    for (let i = 0; i < rows.length; i += 40) {
      const q = rows.slice(i, i + 40).map((r: any) => `id[]=${r.prescriptionId}`).join('&');
      for (const v of (await get(`/prescriptions?itemsPerPage=40&${q}`)).member) vos.set(v.id, v);
    }
    for (const r of rows) {
      const v = vos.get(r.prescriptionId);
      expect(r.statusDate?.slice(0, 10), `${r.voNumber}: the tile's date is the VO's Startfrist`).toBe(v?.treatmentStartDeadline?.slice(0, 10));
      expect(r.activityCount, `${r.voNumber}: not started`).toBe(0);
      expect(r.daysUntil, `${r.voNumber}: within 7 days`).toBeGreaterThanOrEqual(0);
      expect(r.daysUntil).toBeLessThanOrEqual(7);
      expect(v.insuranceType, 'AC1: never PKV').not.toBe('private');
    }
    console.log(`  ${rows.length} rows: Startfrist matches the VO on all; days ${Math.min(...rows.map((r: any) => r.daysUntil))}–${Math.max(...rows.map((r: any) => r.daysUntil))}`);

    // Completeness: re-derive the rule over every VO issued in the last 28 days (the longest Startfrist).
    const today = new Date().toISOString().slice(0, 10);
    const in7 = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
    const since = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
    const walk: any[] = [];
    for (let p = 1; ; p++) {
      const b = await get(`/prescriptions?itemsPerPage=100&page=${p}&date[after]=${since}`);
      walk.push(...b.member);
      if (walk.length >= b.totalItems || !b.member.length) break;
    }
    const OPEN = ['Pending', 'Bereit', 'Aktiv', 'For Review', 'Sent Back to Therapist'];
    const testAccounts = new Set<number>();
    for (let p = 1; p < 10; p++) {
      const b = await get(`/users?itemsPerPage=100&page=${p}`);
      for (const u of b.member) if (u.isTestAccount) testAccounts.add(u.id);
      if (b.member.length < 100) break;
    }
    const candidates = walk.filter((v) => {
      const sd = v.treatmentStartDeadline?.slice(0, 10);
      return sd && sd >= today && sd <= in7 && OPEN.includes(v.treatmentStatus) && v.insuranceType !== 'private' && !testAccounts.has(v.therapist?.id);
    });
    // Not started: no SIGNED session (a planned one or a refusal without signature does not count).
    const started = new Set<number>();
    for (let i = 0; i < candidates.length; i += 30) {
      const q = candidates.slice(i, i + 30).map((v) => `prescription[]=${v.id}`).join('&');
      for (const a of (await get(`/activities?itemsPerPage=1000&${q}`)).member) {
        const signed = a.treatmentType !== 'planned' && !(a.rejectedTreatment && !a.rejectedTreatmentWithSignature);
        if (signed) started.add(idOf(a.prescription));
      }
    }
    const expected = candidates.filter((v) => !started.has(v.id));
    const onTile = new Set(rows.map((r: any) => r.prescriptionId));
    const missing = expected.filter((v) => !onTile.has(v.id));
    console.log(`  walked ${walk.length} VOs issued since ${since}: ${candidates.length} due within 7 days, ${expected.length} not started; on the tile ${rows.length}; missing ${missing.length}`);
    // A VO already in a GKV billing submission is excluded by the tile (AC1 "other exclusions").
    const unexplained = missing.filter((v) => !(v.billingBatchCount > 0));
    expect(unexplained.map((v) => v.prescriptionId), 'every qualifying VO is on the tile').toEqual([]);
  });

  test('#3873 AC4/AC6 — the shipped wording: the new texts in, the replaced ones out', {
    tag: ['@SuperAdmin', '@ProdRc315Tile', '@ReadOnly'],
  }, async () => {
    const html = await (await fetch('https://app.therapios.de/')).text();
    const entry = /\/_expo\/static\/js\/web\/entry-[^"]+\.js/.exec(html)![0];
    const js = await (await fetch(`https://app.therapios.de${entry}`)).text();
    // The bundle escapes ≤ as \u2264 and ä as \xe4 — search both forms (#3873 staging trap).
    const count = (s: string) => js.split(s).length - 1 + js.split(s.replace(/≤/g, '\\u2264').replace(/ä/g, '\\xe4').replace(/ü/g, '\\xfc')).length - 1;
    for (const s of ['Startfrist in ≤ 7 Tagen', 'Startfrist in {{days}} T ({{date}})', 'Behandlung vor der Startfrist beginnen']) expect(count(s), s).toBeGreaterThan(0);
    for (const s of ['VO läuft in ≤ 7 Tagen ab', 'Läuft ab in {{days}} T ({{date}})', 'Vor Ablauf abrechnen / Folge-VO anstoßen']) expect(count(s), `replaced: ${s}`).toBe(0);
    expect(count('VO läuft ab ≤ 7 T'), 'control: the tile TITLE is unchanged and still found').toBeGreaterThan(0);
  });

  // ─────────────────────────── #3859 ───────────────────────────

  test('#3859 — the Need Command has NOT run on production; the AC5 check query already reads 0', {
    tag: ['@SuperAdmin', '@ProdRc315Bsnr', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(300_000);
    const { get } = await api(request);
    const rows: any[] = [];
    for (let p = 1; p < 20; p++) {
      const b = await get(`/practice_bsnrs?itemsPerPage=500&page=${p}`);
      rows.push(...b.member);
      if (rows.length >= b.totalItems || !b.member.length) break;
    }
    const by = new Map<number, any[]>();
    for (const r of rows) { const id = idOf(r.practice); by.set(id, [...(by.get(id) ?? []), r]); }
    const noMain = [...by].filter(([, a]) => !a.some((x) => x.isMain)).map(([id]) => id);
    const twoMain = [...by].filter(([, a]) => a.filter((x) => x.isMain).length > 1).map(([id]) => id);
    console.log(`  ${rows.length} BSNR rows over ${by.size} practices; without a main row ${noMain.length}; with two ${twoMain.length}`);
    expect(noMain, 'AC5: practices with BSNR rows but no main row').toEqual([]);
    expect(twoMain).toEqual([]);
    // The production group the ticket was found on: three same-named practices, only 1765 holds a row.
    const group = await Promise.all([1763, 1764, 1765].map((id) => get(`/practices/${id}`)));
    for (const [i, p] of group.entries()) console.log(`  practice ${[1763, 1764, 1765][i]}: BSNR rows ${JSON.stringify((by.get(p.id) ?? []).map((r) => [r.number, r.isMain]))}`);
    expect(group.every((p) => p.practiceId === '724443500'), 'the three still exist as separate practices — the merge has not run').toBe(true);
  });

  // ─────────────────────────── #3848 ───────────────────────────

  test('#3848 AC1 — Vorabinformationen since the deploy greet by the stored Anrede (and "Behandlung für" follows it)', {
    tag: ['@SuperAdmin', '@ProdRc315Greeting', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const { get, pdf } = await api(request);
    const notices = (await get('/pre_treatment_notices?itemsPerPage=60&order%5BcreatedAt%5D=desc')).member
      .filter((n: any) => n.createdAt >= CUTOVER && n.signedFileUrl);
    expect(notices.length).toBeGreaterThan(0);
    const shapes: Record<string, number> = {};
    for (const n of notices) {
      const p = await get(`/patients/${idOf(n.patient)}`);
      if (greetsGuardian(p)) continue;
      const { text } = await pdf(n.signedFileUrl, false);
      const shape = greetingShape(text, p);
      shapes[`${p.salutation ?? 'none'}→${shape}`] = (shapes[`${p.salutation ?? 'none'}→${shape}`] ?? 0) + 1;
      const want = hasAnrede(p) ? p.salutation : 'slash+FULL';
      expect(shape, `notice ${n.id}: greeting follows the Anrede`).toBe(want);
      const fuer = hasAnrede(p) ? `Behandlung für ${p.salutation} ${p.lastName}` : `Behandlung für ${p.firstName} ${p.lastName}`;
      expect(text.includes(fuer), `notice ${n.id}: "Behandlung für …" follows it too`).toBe(true);
    }
    console.log(`  ${notices.length} notices since the deploy: ${JSON.stringify(shapes)}`);
  });

  test('#3848 AC1/AC2 — the Zahlungserinnerung greets a patient WITHOUT an Anrede by full name (rendered on demand, nothing stored)', {
    tag: ['@SuperAdmin', '@ProdRc315Greeting', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const { get, pdf } = await api(request);
    const overdue: any[] = [];
    for (let p = 1; p < 10; p++) {
      const b = await get(`/invoices?status=overdue&itemsPerPage=200&page=${p}`);
      overdue.push(...b.member.filter((i: any) => !i.remindedDate));
      if (b.member.length < 200) break;
    }
    const seen = { none: 0, anrede: 0 };
    for (const inv of overdue) {
      if (seen.none >= 3 && seen.anrede >= 2) break;
      const presc = typeof inv.prescription === 'object' ? inv.prescription : await get(String(inv.prescription));
      const p = await get(`/patients/${idOf(presc.patient)}`);
      if (greetsGuardian(p)) continue;
      const kind = hasAnrede(p) ? 'anrede' : 'none';
      if (seen[kind] >= (kind === 'none' ? 3 : 2)) continue;
      const r = await pdf(`/invoices/${inv.id}/reminder-letter`);
      if (r.status === 409) continue; // a reminder exists for PKV invoices only (#3559)
      expect(r.status).toBe(200);
      const shape = greetingShape(r.text, p);
      console.log(`  ${inv.invoiceNumber}: Anrede ${p.salutation ?? 'none'} → ${shape}`);
      expect(shape, `${inv.invoiceNumber}`).toBe(hasAnrede(p) ? p.salutation : 'slash+FULL');
      seen[kind]++;
    }
    expect(seen.none, 'at least one no-Anrede patient exercised the new rule').toBeGreaterThan(0);
    expect(seen.anrede, 'and a Frau/Herr control kept the old one').toBeGreaterThan(0);
  });

  test('#3848 AC2 — stored invoices issued since the deploy follow the rule (armed for no-Anrede patients)', {
    tag: ['@SuperAdmin', '@ProdRc315Greeting', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const { get, pdf } = await api(request);
    const fresh = (await get('/invoices?order[createdAt]=desc&itemsPerPage=100')).member.filter((i: any) => String(i.createdAt) >= CUTOVER);
    const shapes: Record<string, number> = {};
    for (const inv of fresh.slice(0, 40)) {
      const presc = typeof inv.prescription === 'object' ? inv.prescription : await get(String(inv.prescription));
      const p = await get(`/patients/${idOf(presc.patient)}`);
      if (greetsGuardian(p)) continue;
      const r = await pdf(`/invoices/${inv.id}/download`);
      if (r.status !== 200) continue; // 409: PDF still being stored (#3495)
      const shape = greetingShape(r.text, p);
      if (shape === 'none') continue; // the document has no patient greeting
      shapes[`${p.salutation ?? 'none'}→${shape}`] = (shapes[`${p.salutation ?? 'none'}→${shape}`] ?? 0) + 1;
      expect(shape, `${inv.invoiceNumber}`).toBe(hasAnrede(p) ? p.salutation : 'slash+FULL');
    }
    console.log(`  ${fresh.length} invoices created since the deploy; read ${Object.values(shapes).reduce((a, b) => a + b, 0)}: ${JSON.stringify(shapes)}`);
  });
});
