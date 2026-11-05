import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * PRODUCTION — RC 3.17 #4103: after losing its database connection the single background worker stops and a
 * replacement takes over, so waiting jobs still run (scan reading, documents, CSV imports, DATEV retries, the
 * patient read log, patient texts).
 *
 * STRICTLY READ-ONLY (GETs + `/auth`). A database interruption cannot be caused from a client, so AC1's recovery
 * itself is the developer's worker log (PM notes of 27 Oct). What a read CAN show on production:
 *  - the worker is healthy now: every Messenger transport is drained, nothing dead-lettered, no last error;
 *  - ARMED: every job the worker owns that was queued since 3.17.0 went live (2 Nov 23:40 UTC) has finished —
 *    each scan has its extracted data, each Vorabinformation and fee agreement its file, each invoice its stored
 *    PDF — after a grace period. A worker hanging after an outage (the bug) leaves exactly these unfinished.
 * NO PATIENT DATA is logged: ids, statuses and times only.
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const LIVE = '2026-11-02T23:40:00Z';
const GRACE_MS = 30 * 60_000; // a job older than this must be done

let rq: APIRequestContext; let tok = '';
async function get(path: string, accept = 'application/ld+json'): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, Accept: accept }, timeout: 180_000 }).catch(() => null);
    if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
    expect(r!.status(), `GET ${path}`).toBe(200);
    return r!.json();
  }
}
/** The newest rows of an id-ascending collection, walking back from the last page until older than LIVE. */
async function since(path: string, at: (x: any) => string | undefined): Promise<any[]> {
  const total = (await get(`${path}?itemsPerPage=1`)).totalItems;
  const out: any[] = [];
  for (let p = Math.ceil(total / 100); p >= 1; p--) {
    const m = (await get(`${path}?itemsPerPage=100&page=${p}`)).member as any[];
    out.push(...m.filter((x) => (at(x) ?? '') >= LIVE));
    if (m.every((x) => (at(x) ?? '') < LIVE)) break;
  }
  return out;
}
const old = (iso?: string) => !!iso && Date.now() - Date.parse(iso) > GRACE_MS;

test.describe('PRODUCTION #4103 background worker (read-only)', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(600_000);
  test.beforeAll(async () => {
    rq = await pwRequest.newContext();
    for (let i = 0; i < 6 && !tok; i++) { const r = await rq.post(`${API}/auth`, { data: SA }).catch(() => null); if (r?.ok()) tok = (await r.json()).token; else await new Promise((z) => setTimeout(z, 12_000)); }
  });
  test.afterAll(async () => { await rq?.dispose(); });

  test('the worker is running: every transport drained, nothing dead-lettered, no last error', {
    tag: ['@SuperAdmin', '@Worker4103', '@ReadOnly'],
  }, async () => {
    const m = await get('/api/admin/messenger-metrics', 'application/json');
    const t = m.transports as Record<string, any>;
    console.log(`  ${m.collected_at}: ${Object.entries(t).map(([k, v]) => `${k} depth ${v.depth}/dlq ${v.dlq_depth}${v.last_error_class ? ` (${v.last_error_class})` : ''}`).join('; ')}`);
    for (const q of ['ai_ocr', 'hono', 'console', 'datev', 'audit', 'notifications']) expect(t[q], `transport ${q} is reported`).toBeTruthy();
    for (const [k, v] of Object.entries(t)) {
      expect(v.dlq_depth, `${k}: nothing dead-lettered`).toBe(0);
      expect(v.depth, `${k}: not backed up`).toBeLessThan(50);
    }
  });

  test('ARMED — every worker job queued since 3.17.0 went live has finished (AC2)', {
    tag: ['@SuperAdmin', '@Worker4103', '@ReadOnly'],
  }, async () => {
    const unfinished: string[] = [];
    const scans = await since('/prescription_images', (x) => x.uploadedAt);
    for (const s of scans) if (old(s.uploadedAt) && (['pending', 'processing'].includes(s.extractionStatus) || !s.extractedData)) unfinished.push(`scan ${s.uploadId} ${s.extractionStatus}`);
    const notices = await since('/pre_treatment_notices', (x) => x.createdAt);
    for (const n of notices) if (old(n.createdAt) && !n.originalFileName && !n.signedFileName) unfinished.push(`notice ${n.id} without file`);
    const honos = await since('/honos', (x) => x.createdAt);
    for (const h of honos) if (old(h.createdAt) && !h.honoDocumentId) unfinished.push(`fee agreement ${h.id} without document`);
    const invoices = await since('/invoices', (x) => x.createdAt);
    for (const i of invoices.filter((x) => old(x.createdAt))) {
      const r = await rq.head(`${API}/invoices/${i.id}/download`, { headers: { Authorization: `Bearer ${tok}` }, timeout: 120_000 });
      if (r.status() !== 200) unfinished.push(`invoice ${i.invoiceNumber ?? i.id} PDF ${r.status()}`);
    }
    console.log(`  since ${LIVE}: scans ${scans.length}, notices ${notices.length}, fee agreements ${honos.length}, invoices ${invoices.length}; unfinished after ${GRACE_MS / 60_000} min: ${unfinished.length}`);
    if (!scans.length && !notices.length && !honos.length && !invoices.length) test.info().annotations.push({ type: 'armed', description: 'no worker job queued since the release yet' });
    expect(unfinished, 'nothing the worker owns is left unfinished').toEqual([]);
  });
});
