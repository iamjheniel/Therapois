import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_API, prodLogin, prodGet } from '../../../Pages/superadmin/sa.prod-readonly.page';
import { readForm, CAP } from '../../../Pages/superadmin/sa.order-target-count.page';

/**
 * PRODUCTION — RC 3.17 #4044 (commit e39a5f2a9e): the reminder form ("Erinnerung zur Anforderung vom …") prints the
 * target count in "Heilmittel" for a VO below it (not marked "Keine Erhöhung möglich"), the earliest order date in the
 * title, the red "- Keine Neubestellung -", the five-column table with an empty "Ihr Kommentar", Montserrat at the
 * ticket's sizes, and the ER / Teltow versions. Staging: sa_order_target_count_epic_4042.spec.ts.
 *
 * READ-ONLY: the form is RENDERED through the app's own preview (`POST /preview {template: 'follow_up', …}` — a
 * render, it stamps nothing; the increase status is stamped by a separate call on "Download PDF"). A leak guard
 * re-reads each VO's `increaseStatus`, `updatedAt` and log count afterwards. Fixture: the VOs on practice 369's
 * "Nachverfolgung" (Folge-VO status ordered / tracking; 3 facilities, 6 order dates, some below and some at their
 * target). The PDF holds patient names: it is read in memory and only counts and fixed texts are logged.
 */
const PRACTICE = 369;
const berlin = (v: string) => new Date(v).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' });
const has = (s: string, sub: string) => s.replace(/\s+/g, ' ').includes(sub);

test.describe('PRODUCTION #4044 the reminder form shows the target count and asks for a reply (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(600_000);
  let rq: APIRequestContext; let tok = '';
  let vos: any[] = []; const before: Record<number, string> = {};
  const preview = async (address: 'ER' | 'Teltow Office', ids: number[]) => {
    const rows = ids.map((id) => ({ prescriptionId: id, patientName: 'x', birthDate: 'N/A', treatmentText: 'x', ech: null }));
    const r = await rq.post(`${PROD_API}/preview`, { headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, data: { template: 'follow_up', data: { date: berlin(new Date().toISOString()), rows, address, erName: null } }, timeout: 180_000 });
    expect(r.status(), 'POST /preview follow_up').toBe(200);
    return readForm(Buffer.from(await r.body()));
  };
  const footprint = async (id: number) => { const v = await prodGet(rq, tok, `/prescriptions/${id}`, 'application/json'); const n = (await prodGet(rq, tok, `/prescription_logs?prescription=${id}&itemsPerPage=1`)).totalItems; return JSON.stringify([v.increaseStatus ?? null, v.updatedAt, n]); };

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token;
    vos = (await prodGet(rq, tok, `/v2/prescriptions?practice=${PRACTICE}&followupStatus[]=ordered&followupStatus[]=tracking&itemsPerPage=100`, 'application/json')) as any[];
    for (const v of vos) before[v.id] = await footprint(v.id);
  });
  test.afterAll(async () => {
    for (const v of vos) expect(await footprint(v.id), `${v.prescriptionId}: the preview wrote nothing`).toBe(before[v.id]);
    console.log(`  leak guard: ${vos.length} VOs unchanged`);
    await rq?.dispose();
  });

  test('AC1 — the "Heilmittel" cell per VO: the target below it, the current count at/above it, declined or without a target', {
    tag: ['@SuperAdmin', '@ReminderTarget4044', '@ReadOnly'],
  }, async () => {
    const bad: string[] = []; const tally: Record<string, number> = {};
    for (const v of vos) {
      const item = await prodGet(rq, tok, `/prescriptions/${v.id}`, 'application/json');
      const lines = (item.prescribedTreatments ?? []).filter((l: any) => l.treatment?.kind === 'treatment').map((l: any) => Number(l.numberOfTreatments));
      const target = v.desiredCount ?? null; const declined = v.increaseStatus === 'declined';
      const want = lines.map((c: number) => (target && !declined && c < target ? target : c));
      const f = await preview('ER', [v.id]);
      const got = f.currentCounts.map((c) => Number(c.match(/^(\d+)x/)?.[1]));
      const kind = item.blankoVO ? 'Blanko' : !target ? 'no target' : declined ? 'declined' : lines.some((c: number) => c < target) ? `below → ${target}` : 'at/above target';
      tally[kind] = (tally[kind] ?? 0) + 1;
      const ok = item.blankoVO ? true : JSON.stringify(got) === JSON.stringify(want);
      if (!ok) bad.push(`${v.prescriptionId} (${kind}, lines ${JSON.stringify(lines)}): printed ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
      if (target && target > CAP) bad.push(`${v.prescriptionId}: target ${target} above ${CAP}`);
      console.log(`  ${v.prescriptionId}: ${kind}; lines ${JSON.stringify(lines)} → printed ${JSON.stringify(got)}${ok ? '' : ' ✗'}`);
    }
    console.log(`  ${vos.length} VOs: ${JSON.stringify(tally)}`);
    expect(vos.length).toBeGreaterThan(5);
    expect(Object.keys(tally).some((k) => k.startsWith('below')), 'a VO below its target (the case that changes)').toBe(true);
    expect(bad).toEqual([]);
  });

  test('AC2–AC5 — title with the earliest order date, the red line, the table, sizes, Montserrat, the texts; ER vs Teltow', {
    tag: ['@SuperAdmin', '@ReminderTarget4044', '@ReadOnly'],
  }, async () => {
    const ids = vos.map((v) => v.id);
    // "Ordered" = the day the order went out (`orderedDate`); `orderDate` is when the VO moved to Bestellen.
    const earliest = berlin(vos.map((v) => v.orderedDate).filter(Boolean).sort()[0]);
    const er = await preview('ER', ids); const tel = await preview('Teltow Office', ids);
    const sizes = { title: er.sizeOf(/^Erinnerung zur Anforderung/), header: er.sizeOf(/^Pat\.name$/), cell: er.sizeOf(/^\d+x\b/) };
    const facilities = [...new Set(vos.map((v) => String(v.elderlyCareHome?.['@id'] ?? v.elderlyCareHome)))].length;
    console.log(`  ${er.pages.length} page(s); title date expected ${earliest}: ${has(er.text, `Erinnerung zur Anforderung vom ${earliest}`)}; red "${er.red.replace(/\s/g, '')}"; sizes ${JSON.stringify(sizes)}; Montserrat ${/Montserrat/.test(er.raw)}; facilities ${facilities}; "Germany" ER ${has(er.text, 'Germany')}`);
    expect(has(er.text, `Erinnerung zur Anforderung vom ${earliest}`), 'AC2: the earliest order date').toBe(true);
    expect(er.red.replace(/\s/g, ''), 'AC2: the red line').toContain('-KeineNeubestellung-');
    for (const h of ['Einrichtung', 'Pat.name', 'Geb.datum', 'Heilmittel', 'Ihr Kommentar']) expect(er.has(h), `AC3 column ${h}`).toBe(true);
    const x = (h: string) => er.segs.find((g) => g.text === h)!.x;
    expect(['Einrichtung', 'Pat.name', 'Geb.datum', 'Heilmittel', 'Ihr Kommentar'].map(x), 'AC3: column order').toEqual([...['Einrichtung', 'Pat.name', 'Geb.datum', 'Heilmittel', 'Ihr Kommentar'].map(x)].sort((a, b) => a - b));
    expect(er.changeCounts, 'AC3: "Ihr Kommentar" stays empty').toEqual([]);
    expect(sizes.title[0]).toBe(15); expect(sizes.header[0]).toBe(10); expect(sizes.cell[0]).toBe(9);
    expect(/Montserrat/.test(er.raw), 'AC3: Montserrat').toBe(true);
    expect(has(er.text, 'Germany'), 'AC3: no trailing ", Germany"').toBe(false);
    for (const s of ['Wenn möglich, freuen wir uns sehr über eine kurze Rückmeldung von Ihnen:', 'Wurde die Verordnung bereits ausgestellt? Wenn ja, wann wurde die Verordnung versendet?', 'Senden Sie uns Ihre Rückmeldung bitte per Fax an 03328 / 477 23 60.', 'Weiterhin freuen wir uns über einen Versand direkt an die Adresse der Einrichtung.', 'Gern schicken wir Ihnen kostenlose Freiumschläge zu.', 'Vielen Dank für Ihre Unterstützung']) expect(has(er.text, s), `AC4: ${s}`).toBe(true);
    expect(has(tel.text, 'Weiterhin freuen wir uns über einen Versand der Verordnungen an unsere Büroadresse:'), 'AC5: Teltow paragraph').toBe(true);
    expect(tel.text.replace(/\s+/g, ' ')).toMatch(/Curano - Verordnungsmanagement - Rheinstr\. 7F 14513 Teltow/);
    expect(has(er.text, 'Hinweis zur höheren Verordnungsmenge'), 'no note box on the reminder').toBe(false);
    // AC3: each facility name once (the facility column read on page 1, ER has more lines than Teltow — the addresses).
    const colX = x('Einrichtung');
    const col = (f: typeof er) => f.segs.filter((g) => Math.abs(g.x - colX) < 3 && g.text !== 'Einrichtung').length;
    console.log(`  facility-column lines: ER ${col(er)}, Teltow ${col(tel)}`);
    expect(col(er), 'AC5: ER prints the address under the name, Teltow the name only').toBeGreaterThan(col(tel));
  });
});
