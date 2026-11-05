import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';
import { seedRefreshToken } from '../../../Pages/util/api-token';
import { request as pwRequest } from '@playwright/test';

/**
 * RC 3.17 #4125 (PR #4155) — the practice Verlauf records every field the practice form changes, and the
 * creation of a practice. The entries are written by `PracticeChangeLogListener` on the server, so most
 * rows are driven by the same API calls the form sends (`PATCH /practice_contacts/{id}`, `/vacations/{id}`,
 * `/practice_bsnrs/{id}`, `POST`/`DELETE /doctor_vacations`) and read back from the Admin-only
 * `GET /practice_change_logs?practice=/practices/<id>` (oldest first; `order` is ignored).
 * The form itself is driven for AC6 (it re-sends every row on each save) and the Verlauf window is read on
 * screen for the labels and the entries without an old → new line.
 *
 * WRITES only to a practice this file creates ("QA4125 Praxis <n>"), with two doctors made for it; all three
 * are deleted in `afterAll`.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };

type Log = { id: number; field: string; oldValue: string | null; newValue: string | null; createdAt: string; createdBy: { id: number; fullName: string } | null };

async function token(request: APIRequestContext): Promise<{ token: string; refresh: string }> {
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) { const b = await r.json(); return { token: b.token, refresh: b.refresh_token }; }
    await new Promise((z) => setTimeout(z, 12_000));
  }
  throw new Error('login failed');
}

function api(request: APIRequestContext, tok: string) {
  const H = { Authorization: `Bearer ${tok}`, Accept: 'application/ld+json' };
  const send = async (method: string, p: string, data?: unknown) => {
    const r = await request.fetch(`${API}${p}`, {
      method, headers: { ...H, 'Content-Type': method === 'PATCH' ? 'application/merge-patch+json' : 'application/ld+json' },
      data: data === undefined ? undefined : JSON.stringify(data), timeout: 120_000,
    });
    const text = await r.text();
    return { status: r.status(), body: text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null };
  };
  return {
    get: async (p: string) => { const r = await send('GET', p); expect(r.status, `GET ${p}`).toBe(200); return r.body; },
    post: (p: string, d: unknown) => send('POST', p, d),
    patch: (p: string, d: unknown) => send('PATCH', p, d),
    del: (p: string) => send('DELETE', p),
  };
}

type Api = ReturnType<typeof api>;

async function logs(a: Api, practiceId: number): Promise<Log[]> {
  const out: Log[] = [];
  for (let page = 1; page < 20; page++) {
    const b = await a.get(`/practice_change_logs?practice=/practices/${practiceId}&itemsPerPage=100&page=${page}`);
    out.push(...b.member);
    if (b.member.length < 100) break;
  }
  return out.sort((x, y) => x.id - y.id);
}

/** The entries written after `mark` (an id), as `field|old|new` lines — the shape the assertions compare. */
const after = (all: Log[], mark: number) => all.filter((l) => l.id > mark).map((l) => `${l.field}|${l.oldValue}|${l.newValue}`);
const last = (all: Log[]) => all.at(-1)?.id ?? 0;

test.describe('#4125 the practice Verlauf records every field the form changes, and creation', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(240_000);

  const n = 4125_0000 + Math.floor(Math.random() * 9999);
  const NAME = `QA4125 Praxis ${n}`;
  const BSNR1 = `99${String(n).slice(-7)}`; const BSNR2 = `98${String(n).slice(-7)}`;
  const P1 = `030 4125${String(n).slice(-4)}1`; const P2 = `030 4125${String(n).slice(-4)}2`;
  let a: Api; let refresh = ''; let me = '';
  let practiceId = 0; let c1 = ''; let c2 = ''; let b2 = ''; let vac = '';
  let docA = ''; let docB = ''; const docAName = `QA Arzt A ${n}`; const docBName = `QA Arzt B ${n}`;

  let rq: APIRequestContext;
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    rq = await pwRequest.newContext();
    const t = await token(rq); a = api(rq, t.token); refresh = t.refresh;
    me = (await a.get('/me')).fullName;
  });

  test.afterAll(async () => {
    if (!practiceId) { await rq.dispose(); return; }
    const x = a;
    for (const d of [docA, docB].filter(Boolean)) console.log(`  cleanup: DELETE ${d} → ${(await x.del(d)).status}`);
    console.log(`  cleanup: DELETE /practices/${practiceId} → ${(await x.del(`/practices/${practiceId}`)).status}`);
    await rq.dispose();
  });

  test('AC1 — creating a practice writes one "Praxis erstellt" entry with the creator and no old or new value', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async () => {
    const r = await a.post('/practices', { name: NAME, practiceId: BSNR1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    practiceId = (await a.get(`/practices?itemsPerPage=5&name=${encodeURIComponent(NAME)}`)).member.find((p: any) => p.name === NAME).id;
    const all = await logs(a, practiceId);
    console.log(`  practice ${practiceId}: ${all.map((l) => `${l.field}|${l.oldValue}|${l.newValue}|${l.createdBy?.fullName}`).join('; ')}`);
    const created = all.filter((l) => l.field === 'created');
    expect(created, 'one creation entry').toHaveLength(1);
    expect(created[0].createdBy?.fullName, 'names the person who created it').toBe(me);
    expect(created[0].oldValue).toBeNull();
    expect(created[0].newValue).toBeNull();
    expect(Math.abs(Date.parse(created[0].createdAt) - Date.now()), 'stamped now').toBeLessThan(10 * 60_000);

    // Build the rest of the fixture: two contacts, a second BSNR, two doctors.
    const ca = await a.post('/practice_contacts', { practice: `/practices/${practiceId}`, phoneNumber: P1, contactName: 'Kontakt Eins', role: 'Leitung', note: 'geheime Notiz eins', primaryContact: true });
    const cb = await a.post('/practice_contacts', { practice: `/practices/${practiceId}`, phoneNumber: P2, contactName: 'Kontakt Zwei', role: 'Empfang', primaryContact: false });
    const bb = await a.post('/practice_bsnrs', { practice: `/practices/${practiceId}`, number: BSNR2, isMain: false });
    for (const x of [ca, cb, bb]) expect(x.status, JSON.stringify(x.body)).toBe(201);
    c1 = ca.body['@id']; c2 = cb.body['@id']; b2 = bb.body['@id'];
    for (const [first, lastName, set] of [['QA Arzt A', `${n}`, (v: string) => { docA = v; }], ['QA Arzt B', `${n}`, (v: string) => { docB = v; }]] as const) {
      const d = await a.post('/doctors', { firstName: first, lastName, practice: `/practices/${practiceId}` });
      expect(d.status, JSON.stringify(d.body)).toBe(201);
      set(d.body['@id']);
    }
  });

  test('AC1 — "System" for a creation with no signed-in person: no such entry exists on staging (read-only census)', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@ReadOnly'],
  }, async () => {
    const all: Log[] = [];
    for (let page = 1; page < 50; page++) {
      const b = await a.get(`/practice_change_logs?itemsPerPage=100&page=${page}`);
      all.push(...b.member);
      if (b.member.length < 100) break;
    }
    const created = all.filter((l) => l.field === 'created');
    console.log(`  ${all.length} entries, ${created.length} "created"; without a person: ${created.filter((l) => !l.createdBy).length}; any entry without a person: ${all.filter((l) => !l.createdBy).length}`);
    expect(created.every((l) => l.oldValue === null && l.newValue === null), 'every creation entry has no old/new value').toBe(true);
  });

  test('AC2 + AC5 — contact name, role, main contact (two entries on a switch) and the note without its text', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async () => {
    let mark = last(await logs(a, practiceId));
    for (const [field, val] of [['contactName', 'Kontakt Eins B'], ['role', 'Leitung B'], ['note', 'geheime Notiz neu']] as const) {
      const r = await a.patch(c1, { [field]: val }); expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    let all = await logs(a, practiceId);
    let fresh = after(all, mark);
    console.log(`  name/role/note: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([
      `contactName:${P1}|Kontakt Eins|Kontakt Eins B`,
      `contactRole:${P1}|Leitung|Leitung B`,
      `contactNote:${P1}|null|null`,
    ]);
    const blob = JSON.stringify(all);
    expect(blob.includes('geheime Notiz'), 'no entry holds the note text').toBe(false);

    // Switching the main contact the way the form does: the new one on, the old one off.
    mark = last(all);
    expect((await a.patch(c2, { primaryContact: true })).status).toBe(200);
    expect((await a.patch(c1, { primaryContact: false })).status).toBe(200);
    all = await logs(a, practiceId);
    fresh = after(all, mark);
    console.log(`  main contact switch: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([`contactPrimary:${P2}|false|true`, `contactPrimary:${P1}|true|false`]);

    // AC5: a contact entry is named by the phone number it had BEFORE the save.
    mark = last(all);
    const P1b = `${P1}9`;
    expect((await a.patch(c1, { phoneNumber: P1b, role: 'Leitung C' })).status).toBe(200);
    fresh = after(await logs(a, practiceId), mark);
    console.log(`  phone + role in one save: ${fresh.join(' ; ')}`);
    expect(fresh).toContain(`contactRole:${P1}|Leitung B|Leitung C`);
    expect(fresh).toContain(`contact|${P1}|${P1b}`);
    expect((await a.patch(c1, { phoneNumber: P1 })).status).toBe(200);
  });

  test('AC3 + AC5 — vacation start, end, reason and doctor (add with doctor = 1, A→B = 2, clear = 1)', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async () => {
    let mark = last(await logs(a, practiceId));
    const v = await a.post('/vacations', { practice: `/practices/${practiceId}`, startDate: '2026-11-02', endDate: '2026-11-06', reason: 'QA Herbst', entirePracticeVacation: false });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    vac = v.body['@id'];
    const dvA = await a.post('/doctor_vacations', { doctor: docA, vacation: vac });
    expect(dvA.status, JSON.stringify(dvA.body)).toBe(201);
    let fresh = after(await logs(a, practiceId), mark);
    console.log(`  added with doctor A: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual(['vacation|null|02.11.2026 – 06.11.2026', `vacationDoctor:02.11.2026 – 06.11.2026|null|${docAName}`]);

    mark = last(await logs(a, practiceId));
    expect((await a.patch(vac, { startDate: '2026-11-03', endDate: '2026-11-07', reason: 'QA Herbst B' })).status).toBe(200);
    fresh = after(await logs(a, practiceId), mark);
    console.log(`  start/end/reason: ${fresh.join(' ; ')}`);
    expect(fresh, 'each named by the dates BEFORE the save, values as dd.mm.yyyy').toEqual([
      'vacationStart:02.11.2026 – 06.11.2026|02.11.2026|03.11.2026',
      'vacationEnd:02.11.2026 – 06.11.2026|06.11.2026|07.11.2026',
      'vacationReason:02.11.2026 – 06.11.2026|QA Herbst|QA Herbst B',
    ]);

    // A → B: the form removes A's row and adds B's.
    mark = last(await logs(a, practiceId));
    expect((await a.del(dvA.body['@id'])).status).toBe(204);
    const dvB = await a.post('/doctor_vacations', { doctor: docB, vacation: vac });
    expect(dvB.status).toBe(201);
    fresh = after(await logs(a, practiceId), mark);
    console.log(`  A → B: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([
      `vacationDoctor:03.11.2026 – 07.11.2026|${docAName}|null`,
      `vacationDoctor:03.11.2026 – 07.11.2026|null|${docBName}`,
    ]);

    mark = last(await logs(a, practiceId));
    expect((await a.del(dvB.body['@id'])).status).toBe(204);
    fresh = after(await logs(a, practiceId), mark);
    console.log(`  cleared: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([`vacationDoctor:03.11.2026 – 07.11.2026|${docBName}|null`]);
  });

  test('AC4 — a BSNR number changed in place writes one "BSNR" entry with old and new number', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async () => {
    const mark = last(await logs(a, practiceId));
    const nb = `97${String(n).slice(-7)}`;
    expect((await a.patch(b2, { number: nb })).status).toBe(200);
    const fresh = after(await logs(a, practiceId), mark);
    console.log(`  BSNR: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([`bsnr|${BSNR2}|${nb}`]);
  });

  test('AC6 — unchanged rows write nothing; "" and no value are the same', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async () => {
    const p = await a.get(`/practices/${practiceId}`);
    let mark = last(await logs(a, practiceId));
    // Re-send every row exactly as stored, like the form does on each save.
    for (const c of p.practiceContacts) expect((await a.patch(c['@id'], { phoneNumber: c.phoneNumber, contactName: c.contactName ?? null, role: c.role ?? null, note: c.note ?? null, primaryContact: c.primaryContact })).status).toBe(200);
    for (const b of p.practiceBsnrs) expect((await a.patch(b['@id'], { number: b.number, isMain: b.isMain })).status).toBe(200);
    for (const v of p.vacations) expect((await a.patch(v['@id'], { startDate: v.startDate, endDate: v.endDate, reason: v.reason ?? null })).status).toBe(200);
    let fresh = after(await logs(a, practiceId), mark);
    console.log(`  re-send unchanged (${p.practiceContacts.length + p.practiceBsnrs.length + p.vacations.length} rows): ${fresh.length} entries ${fresh.join(' ; ')}`);
    expect(fresh, 'nothing written').toEqual([]);

    expect((await a.patch(c2, { note: null })).status).toBe(200); // c2 was created without a note
    mark = last(await logs(a, practiceId));
    expect((await a.patch(c2, { note: '' })).status).toBe(200);
    expect((await a.patch(c2, { note: null })).status).toBe(200);
    fresh = after(await logs(a, practiceId), mark);
    console.log(`  note null → "" → null: ${fresh.length} entries`);
    expect(fresh).toEqual([]);
  });

  test('AC7 — the existing entries stay: name, phone, contact/BSNR/vacation added and removed, main BSNR', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async () => {
    let mark = last(await logs(a, practiceId));
    expect((await a.patch(`/practices/${practiceId}`, { name: `${NAME} B` })).status).toBe(200);
    expect((await a.patch(c2, { phoneNumber: `${P2}9` })).status).toBe(200);
    const c3 = await a.post('/practice_contacts', { practice: `/practices/${practiceId}`, phoneNumber: `${P2}8`, primaryContact: false });
    expect(c3.status).toBe(201);
    let fresh = after(await logs(a, practiceId), mark);
    console.log(`  name / phone / contact added: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([`name|${NAME}|${NAME} B`, `contact|${P2}|${P2}9`, `contact|null|${P2}8`]);

    mark = last(await logs(a, practiceId));
    expect((await a.del(c3.body['@id'])).status).toBe(204);
    expect((await a.patch(`/practices/${practiceId}`, { name: NAME })).status).toBe(200);
    fresh = after(await logs(a, practiceId), mark);
    console.log(`  contact removed / name back: ${fresh.join(' ; ')}`);
    expect(fresh).toEqual([`contact|${P2}8|null`, `name|${NAME} B|${NAME}`]);
    expect((await a.patch(c2, { phoneNumber: P2 })).status).toBe(200);
  });

  test('AC6 on the form — a save that changed only one role writes exactly one entry; the Verlauf shows the new labels', {
    tag: ['@SuperAdmin', '@PracticeHistory4125', '@Mutating'],
  }, async ({ browser }) => {
    test.setTimeout(400_000);
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: { width: 1600, height: 1400 } });
    await seedRefreshToken(ctx, refresh, { once: true });
    const page = await ctx.newPage();
    const writes: string[] = [];
    page.on('request', (r) => { if (r.url().startsWith(API) && !['GET', 'OPTIONS'].includes(r.method()) && !/\/token\/refresh|\/auth$/.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    try {
      // A fresh browser lands on the Admin Board while the app learns who is signed in; go again once it has.
      await page.goto(`/practice/${practiceId}/edit`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Flow', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
      if (!(await page.getByTestId('bsnr-row-0').isVisible().catch(() => false))) {
        await page.waitForTimeout(3_000);
        await page.goto(`/practice/${practiceId}/edit`, { waitUntil: 'domcontentloaded' });
      }
      await expect(page.getByTestId('bsnr-row-0')).toBeVisible({ timeout: 120_000 });
      const mark = last(await logs(a, practiceId));

      // The contact cards open collapsed: expand the one for P1 by its phone line, then change its role.
      // The chevron sits at the right end of the card's header line, past its "Entfernen".
      const role = page.getByPlaceholder('z.B. Rezeptionist, Manager');
      const head = (await page.getByText(P1, { exact: true }).first().boundingBox())!;
      const removes = page.getByText('Entfernen', { exact: true });
      for (let i = 0; i < (await removes.count()); i++) {
        const b = await removes.nth(i).boundingBox();
        if (b && Math.abs(b.y + b.height / 2 - (head.y + head.height / 2)) < 12) { await page.mouse.click(b.x + b.width + 36, b.y + b.height / 2); break; }
      }
      const box = role.filter({ visible: true }).first();
      await expect(box).toBeVisible({ timeout: 15_000 });
      const before = await box.inputValue();
      await box.fill(`${before} Form`);
      await page.getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
      await expect.poll(async () => after(await logs(a, practiceId), mark).length, { timeout: 60_000, intervals: [2_000] }).toBeGreaterThan(0);
      await page.waitForTimeout(5_000);
      const fresh = after(await logs(a, practiceId), mark);
      console.log(`  form save sent: ${writes.join(', ')}`);
      console.log(`  entries: ${fresh.join(' ; ')}`);
      expect(writes.filter((w) => w.startsWith('PATCH')).length, 'the form re-sends the unchanged rows too').toBeGreaterThan(2);
      expect(fresh).toEqual([`contactRole:${P1}|${before}|${before} Form`]);

      // Verlauf window: newest first; labels, "Notiz geändert" and "Praxis erstellt" without an old → new line.
      // A successful save returns to the list, so open the practice again.
      await page.goto(`/practice/${practiceId}/edit`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('bsnr-row-0')).toBeVisible({ timeout: 120_000 });
      await page.getByText('Verlauf', { exact: true }).first().click({ timeout: 15_000 });
      await expect(page.getByText('Änderungsverlauf').first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(`Kontaktrolle (${P1})`).first()).toBeVisible({ timeout: 30_000 });
      const text = await page.evaluate(() => document.body.innerText);
      const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
      const at = (label: string) => lines.findIndex((l) => l === label || l.startsWith(label));
      const show = (label: string) => lines.slice(at(label), at(label) + 4).join(' | ');
      for (const l of ['Praxis erstellt', `Notiz geändert (${P1})`, `Primärer Kontakt (${P2})`, 'Urlaubszeit: Startdatum (02.11.2026 – 06.11.2026)', 'Urlaubszeit: Arzt (03.11.2026 – 07.11.2026)', 'BSNR']) {
        console.log(`  Verlauf "${l}": ${show(l)}`);
        expect(at(l), `"${l}" is in the Verlauf`).toBeGreaterThanOrEqual(0);
      }
      expect(show('Praxis erstellt')).toContain(me);
      expect(lines.slice(at('Praxis erstellt'), at('Praxis erstellt') + 4).join(' '), 'no old → new line on the creation entry').not.toContain('→');
      expect(lines.slice(at(`Notiz geändert (${P1})`), at(`Notiz geändert (${P1})`) + 3).join(' '), 'no text on the note entry').not.toContain('→');
      expect(text.includes('geheime Notiz'), 'the note text is nowhere in the window').toBe(false);
      expect(show(`Primärer Kontakt (${P2})`)).toMatch(/Nein\s*\|?\s*→\s*\|?\s*Ja/);
      expect(text, 'a cleared doctor reads "Gesamte Praxis"').toContain('Gesamte Praxis');
    } catch (e) {
      await page.screenshot({ path: test.info().outputPath('form.png'), fullPage: true }).catch(() => {});
      throw e;
    } finally { await ctx.close(); }
  });
});
