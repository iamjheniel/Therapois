import { test, expect, type APIRequestContext } from '../../fixtures/session';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3921 (PR #3944, commit 914ea4941) — a Storno reaches DATEV with the cancelled invoice's number in
 * Belegfeld 1 and its own number in Belegfeld 2.
 *
 * READ-ONLY, and limited by design: Flow keeps no copy of a posting it sent, the DATEV push is switched OFF
 * on staging (`/datev/health-check/{entity}` says so — asserted, so a run with it on is noticed), and the
 * posting proposals can only be read inside DATEV's own bookkeeping program. So the posting fields (AC1, AC2,
 * AC4) are the mapper's code and AC3 is the billing team's DATEV screenshot (PM notes, 17 Oct 2026). What
 * staging DOES show, and this file asserts:
 *  - every Storno is linked to the invoice it cancels and that invoice has a number — the mapper's input for
 *    Belegfeld 1; a Storno without one would fall back to today's mapping,
 *  - the AC3 pairs (R326-92/S326-2, R126-115/S326-1) were pushed on 13 Oct 2026, the original first, both
 *    "synced" with no error,
 *  - AC5: every cancelled original is still "cancelled", none "paid".
 */

const API = 'https://api.staging.therapios.de';
let tok = '';
async function get(request: APIRequestContext, path: string, accept = 'application/ld+json') {
  for (let i = 0; ; i++) {
    const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: accept }, timeout: 90_000 }).catch(() => null);
    if (r && r.status() < 500) return r.json();
    if (i >= 4) throw new Error(`GET ${path} → ${r?.status() ?? 'network error'}`);
    await new Promise((z) => setTimeout(z, 5_000 * (i + 1)));
  }
}

test.describe('#3921 DATEV Storno postings carry the original invoice number', () => {
  test.describe.configure({ mode: 'serial' });
  let stornos: any[] = [];

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    const r = await request.post(`${API}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } });
    tok = (await r.json()).token;
    const all: any[] = [];
    for (let p = 1; ; p++) {
      const page = await get(request, `/invoices?itemsPerPage=100&page=${p}`);
      all.push(...page.member);
      if (page.member.length < 100) break;
    }
    // A Storno's number starts with "S"; the collection does not serialize originalInvoice, so read each one.
    for (const s of all.filter((i) => /^S/.test(i.invoiceNumber ?? ''))) stornos.push(await get(request, `/invoices/${s.id}`, 'application/json'));
    console.log(`  ${all.length} invoices, ${stornos.length} Stornos`);
  });

  test('precondition — the DATEV push is switched off on staging, so nothing here can have been sent by this run', {
    tag: ['@SuperAdmin', '@DatevStorno3921', '@ReadOnly'],
  }, async ({ request }) => {
    const h = await get(request, '/datev/health-check/3', 'application/json');
    console.log(`  health-check entity 3: ${JSON.stringify(h)}`);
    expect(h.message).toMatch(/disabled/i);
  });

  test('AC1 input — every Storno is linked to the invoice it cancels, and that invoice has a number', {
    tag: ['@SuperAdmin', '@DatevStorno3921', '@ReadOnly'],
  }, async () => {
    expect(stornos.length).toBeGreaterThan(0);
    const missing = stornos.filter((s) => !s.originalInvoice?.invoiceNumber).map((s) => s.invoiceNumber);
    expect(missing, 'Stornos whose Belegfeld 1 would fall back to their own number').toEqual([]);
  });

  test('AC3 record — both pairs pushed to Mandant 9999 on 13 Oct 2026, the original before its Storno, both "synced" with no error', {
    tag: ['@SuperAdmin', '@DatevStorno3921', '@ReadOnly'],
  }, async () => {
    for (const [orig, sto] of [['R326-92', 'S326-2'], ['R126-115', 'S326-1']]) {
      const s = stornos.find((x) => x.invoiceNumber === sto);
      expect(s, sto).toBeTruthy();
      const o = s.originalInvoice;
      console.log(`  ${orig} ${o.datevSyncStatus} ${o.datevSyncedAt} → ${sto} ${s.datevSyncStatus} ${s.datevSyncedAt} (attempts ${s.datevSyncAttempts}, error ${s.datevSyncError ?? '—'})`);
      expect(o.invoiceNumber).toBe(orig);
      expect([o.datevSyncStatus, s.datevSyncStatus]).toEqual(['synced', 'synced']);
      expect(s.datevSyncedAt.slice(0, 10)).toBe('2026-10-13');
      expect(Date.parse(o.datevSyncedAt), 'the original goes first (the Storno arm needs it synced)').toBeLessThanOrEqual(Date.parse(s.datevSyncedAt));
      expect(s.datevSyncError ?? null).toBeNull();
    }
    // Every synced Storno, before and after the fix, followed its original.
    for (const s of stornos.filter((x) => x.datevSyncedAt)) {
      expect(Date.parse(s.originalInvoice.datevSyncedAt), `${s.invoiceNumber}`).toBeLessThanOrEqual(Date.parse(s.datevSyncedAt));
    }
  });

  test('AC5 — no cancelled original is marked paid; every Storno\'s original is still "cancelled"', {
    tag: ['@SuperAdmin', '@DatevStorno3921', '@ReadOnly'],
  }, async () => {
    const statuses: Record<string, number> = {};
    for (const s of stornos) statuses[s.originalInvoice.status] = (statuses[s.originalInvoice.status] ?? 0) + 1;
    console.log(`  originals by status: ${JSON.stringify(statuses)}`);
    expect(Object.keys(statuses)).toEqual(['cancelled']);
  });
});
