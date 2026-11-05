import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_APP, prodLogin, prodGet } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4125 (PR #4155); staging: sa_practice_history_fields_4125.spec.ts (every AC on its own
 * practice, created and deleted). The practice Verlauf records every field the form changes, and creation.
 *
 * STRICTLY READ-ONLY (GETs + `/auth`): no practice is created or saved, so the ACs are checked on the entries
 * real users write. ARMED: every entry written since 3.17.0 went live (2 Nov 23:40 UTC) must have the shape the
 * ACs give (`created` with no values and a creator; `contactNote` with no text; `contactPrimary` true/false;
 * vacation dates dd.mm.yyyy; `bsnr` old → new numbers; contact entries named by phone, vacation entries by their
 * dates), and every practice created since then must have exactly one `created` entry. The Verlauf labels are
 * checked in the served app. NO PERSONAL DATA is logged: field kinds and counts only.
 */

const LIVE = '2026-11-02T23:40:00Z';
const NEW_KINDS = ['created', 'contactName', 'contactRole', 'contactPrimary', 'contactNote', 'vacationStart', 'vacationEnd', 'vacationReason', 'vacationDoctor'];
const DMY = /^\d\d\.\d\d\.\d{4}$/;
const RANGE = /^\d\d\.\d\d\.\d{4} – \d\d\.\d\d\.\d{4}$/;

let rq: APIRequestContext; let tok = '';
const get = (p: string) => prodGet(rq, tok, p);

test.describe('PRODUCTION #4125 practice Verlauf (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(300_000);
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });

  test('the Verlauf labels ship in the served app', { tag: ['@SuperAdmin', '@PracticeHistory4125', '@ReadOnly'] }, async () => {
    const html = await (await rq.get(`${PROD_APP}/`)).text();
    let js = '';
    for (const m of html.matchAll(/src="([^"]+\.js)"/g)) js += await (await rq.get(new URL(m[1], PROD_APP).toString())).text();
    const esc = (t: string) => t.replace(/[^\x00-\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16)}`);
    const found = ['Praxis erstellt', 'Notiz geändert', 'Primärer Kontakt', 'Gesamte Praxis', 'Urlaubszeit'].map((t) => [t, js.includes(t) || js.includes(esc(t))] as const);
    console.log(`  ${found.map(([t, ok]) => `${t}: ${ok ? 'shipped' : 'MISSING'}`).join('; ')}`);
    for (const [t, ok] of found) expect(ok, t).toBe(true);
  });

  test('ARMED — every Verlauf entry since the release has the shape the ACs give; every new practice has one "created" entry', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@ReadOnly'],
  }, async () => {
    const total = (await get('/practice_change_logs?itemsPerPage=1')).totalItems;
    const since: any[] = [];
    for (let p = Math.ceil(total / 200); p >= 1; p--) {
      const m = (await get(`/practice_change_logs?itemsPerPage=200&page=${p}`)).member as any[];
      since.push(...m.filter((e) => e.createdAt >= LIVE));
      if (m.every((e) => e.createdAt < LIVE)) break;
    }
    const kinds = since.reduce<Record<string, number>>((m, e) => ({ ...m, [String(e.field).split(':')[0]]: (m[String(e.field).split(':')[0]] ?? 0) + 1 }), {});
    const bad: string[] = [];
    for (const e of since) {
      const [kind, target] = [String(e.field).split(':')[0], String(e.field).split(':').slice(1).join(':')];
      const id = `entry ${e.id} (${kind})`;
      if (kind === 'created' && (e.oldValue != null || e.newValue != null)) bad.push(`${id}: carries a value`);
      if (kind === 'contactNote' && (e.oldValue != null || e.newValue != null)) bad.push(`${id}: carries note text`);
      if (kind === 'contactPrimary' && !(['true', 'false'].includes(String(e.oldValue)) && ['true', 'false'].includes(String(e.newValue)))) bad.push(`${id}: not Ja/Nein`);
      if (/^contact(Name|Role|Primary|Note)$/.test(kind) && !/^\+?[\d\s/()-]{5,}$/.test(target)) bad.push(`${id}: not named by a phone number`);
      if (/^vacation/.test(kind) && !RANGE.test(target)) bad.push(`${id}: not named by its dates`);
      if (/^vacation(Start|End)$/.test(kind) && ![e.oldValue, e.newValue].every((v) => v == null || DMY.test(String(v)))) bad.push(`${id}: dates not dd.mm.yyyy`);
      if (kind === 'bsnr' && e.oldValue != null && e.newValue != null && String(e.oldValue) === String(e.newValue)) bad.push(`${id}: no real change`);
      if (NEW_KINDS.includes(kind) && e.oldValue != null && e.newValue != null && String(e.oldValue) === String(e.newValue)) bad.push(`${id}: no real change (AC6)`);
    }
    // Practices created since the release (id-ascending collection: walk back from the end).
    const pt = (await get('/practices?itemsPerPage=1')).totalItems;
    const newPractices = ((await get(`/practices?itemsPerPage=100&page=${Math.ceil(pt / 100)}`)).member as any[]).filter((p) => (p.createdAt ?? '') >= LIVE);
    for (const p of newPractices) {
      const logs = (await get(`/practice_change_logs?practice=/practices/${p.id}&itemsPerPage=100`)).member as any[];
      const created = logs.filter((l) => l.field === 'created');
      if (created.length !== 1) bad.push(`practice ${p.id}: ${created.length} "created" entries`);
      else if (!created[0].createdBy && created[0].createdBy !== null) bad.push(`practice ${p.id}: creation entry names nobody`);
    }
    console.log(`  entries since ${LIVE}: ${since.length} ${JSON.stringify(kinds)}; practices created since: ${newPractices.length}; problems: ${bad.length}`);
    if (!since.length) test.info().annotations.push({ type: 'armed', description: 'no practice change since 3.17.0 went live yet' });
    expect(bad, 'every new entry as the ACs give it').toEqual([]);
  });
});
