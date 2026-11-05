import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet, servedAppJs, bundleHas } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4038: a status change (bulk or single) leaves the invoice of a deleted VO alone; the
 * deleted VO keeps its status. Staging run by the PM (26/29 Oct) with a delete in a second session.
 *
 * STRICTLY READ-ONLY (GETs + `/auth`). Reproducing it needs a VO deleted while its invoice is ticked — a write,
 * and the status change itself is a write. Production holds no such case (the ticket: none on the 11 Oct copy),
 * so this file checks (a) the two new messages ship in the served app, and (b) ARMED: every deleted VO on
 * production has no invoice or VO change logged after its deletion, so the day one is deleted with an invoice
 * the check bites. NO PATIENT DATA is logged: VO numbers, statuses and counts only.
 */
const LIVE = '2026-11-02T23:40:00Z';

test.describe('PRODUCTION #4038 invoices of deleted VOs are left unchanged (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  let rq: APIRequestContext; let tok = '';
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });
  const list = async (p: string) => { const b = await prodGet(rq, tok, p, 'application/json'); return (Array.isArray(b) ? b : b.member ?? []) as any[]; };

  test('AC2/AC3 — the skipped-count and refusal messages ship in the served app', {
    tag: ['@SuperAdmin', '@DeletedVoInvoice4038', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const { js } = await servedAppJs(rq);
    const texts = [
      'übersprungen (VO gelöscht)',
      'Der Status dieser Rechnung kann nicht geändert werden, weil die VO gelöscht wurde.',
      'Rechnungsstatus konnte nicht aktualisiert werden',
    ];
    const found = texts.map((t) => [t, bundleHas(js, t)] as const);
    console.log(`  ${found.map(([t, ok]) => `"${t}": ${ok ? 'shipped' : 'MISSING'}`).join('\n  ')}`);
    for (const [t, ok] of found) expect(ok, t).toBe(true);
    // Control: the helper finds an existing German string with an umlaut.
    expect(bundleHas(js, 'Rechnungsstatus ändern')).toBe(true);
  });

  test('AC1/AC4 ARMED — every deleted VO: no invoice or VO change after its deletion, status kept', {
    tag: ['@SuperAdmin', '@DeletedVoInvoice4038', '@ReadOnly'],
  }, async () => {
    test.setTimeout(300_000);
    const deleted = await list('/prescriptions?exists[deletedAt]=true&itemsPerPage=200');
    const bad: string[] = []; let withInvoice = 0;
    for (const v of deleted) {
      const it = await prodGet(rq, tok, `/prescriptions/${v.id}`, 'application/json');
      const invoices = [it.invoice, ...(it.cancelledInvoices ?? [])].filter(Boolean);
      if (invoices.length) withInvoice++;
      const logs = await list(`/prescription_logs?prescription=${v.id}&itemsPerPage=500`);
      const after = logs.filter((l) => l.createdAt > it.deletedAt);
      if (after.length) bad.push(`${it.prescriptionId}: ${after.length} VO log entries after its deletion (${after.map((l) => l.type).join(', ')})`);
      if (it.treatmentStatus === 'Abgerechnet') bad.push(`${it.prescriptionId}: deleted and Abgerechnet`);
      for (const inv of invoices) {
        const id = Number(inv.id ?? String(inv['@id'] ?? inv).split('/').pop());
        const ilogs = await list(`/invoice_logs?invoice=${id}&itemsPerPage=200`);
        const late = ilogs.filter((l) => l.createdAt > it.deletedAt && !String(l.type).includes('cancel'));
        if (late.length) bad.push(`${it.prescriptionId}: invoice ${id} changed after the deletion (${late.map((l) => l.type).join(', ')})`);
      }
      console.log(`  ${it.prescriptionId}: deleted ${it.deletedAt.slice(0, 10)}, status ${it.treatmentStatus}, invoices ${invoices.length}, VO log entries after deletion ${after.length}`);
    }
    console.log(`  deleted VOs ${deleted.length}, with an invoice ${withInvoice}; deleted since 3.17.0 went live: ${deleted.filter((v) => (v.deletedAt ?? '') >= LIVE).length}; problems ${bad.length}`);
    if (!withInvoice) test.info().annotations.push({ type: 'armed', description: 'no deleted VO on production holds an invoice' });
    expect(deleted.length, 'the deleted-VO filter answers').toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});
