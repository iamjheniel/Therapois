import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { prodLogin, prodGet } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4016: a VO save logs a field only when its value really changed — no same-day issue date,
 * no "Dringender Behandlungsbedarf" / "Hausbesuch" / "Doppelbehandlung" filled from empty to No, the manual-edit
 * marker only with a real change. Staging: sa_vo_changelog_real_changes_4016.spec.ts (saves on throw-away VOs).
 *
 * STRICTLY READ-ONLY: production saves cannot be made, so the RECORD is read — every `field_change` entry written
 * since 3.17.0 went live (2 Nov 23:40 UTC), against the same entries in the days before as the contrast (the old
 * build wrote the noise, so the check is shown able to catch it). ARMED in the sense that it bites on every save
 * real users make from now on. NO PATIENT DATA is logged: field names, counts and VO ids only.
 */
const LIVE = '2026-11-02T23:40:00Z';
const SINCE = '2026-10-28T00:00:00Z';
const SWITCHES = ['urgentTreatmentNeed', 'homeVisit', 'doubleTreatment'];
const berlinDay = (v: unknown) => (v == null || v === '' ? '' : new Date(String(v)).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }));
const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || v === 'null';

test.describe('PRODUCTION #4016 the VO change log records only real changes (read-only)', () => {
  let rq: APIRequestContext; let tok = '';
  test.beforeAll(async () => { rq = await pwRequest.newContext(); tok = (await prodLogin(rq)).token; });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1–AC3 — since the release: no same-day date, no empty→No switch, no unchanged value, the marker only beside a real change', {
    tag: ['@SuperAdmin', '@VoChangeLog4016', '@ReadOnly', '@Slow'],
  }, async () => {
    test.setTimeout(1_200_000);
    const logs: any[] = [];
    for (let p = 1; p < 200; p++) {
      const page = (await prodGet(rq, tok, `/prescription_logs?order[createdAt]=desc&itemsPerPage=500&page=${p}`, 'application/json')) as any[];
      logs.push(...page.filter((l) => l.createdAt >= SINCE));
      if (!page.length || page.at(-1).createdAt < SINCE) break;
    }
    const fc = logs.filter((l) => l.type === 'field_change');
    const classify = (side: 'before' | 'after') => {
      const rows = fc.filter((l) => (side === 'after' ? l.createdAt >= LIVE : l.createdAt < LIVE));
      const noise: string[] = []; const other: string[] = [];
      for (const l of rows) {
        const f = l.meta?.field; const id = `${f} on VO ${String(l.prescription?.['@id'] ?? l.prescription).split('/').pop()} (${l.meta?.type ?? '?'})`;
        if (f === 'date' && berlinDay(l.oldValue) && berlinDay(l.oldValue) === berlinDay(l.newValue)) noise.push(`${id}: same day`);
        else if (SWITCHES.includes(f) && isEmpty(l.oldValue) && String(l.newValue) === 'false') noise.push(`${id}: empty → No`);
        else if (String(l.oldValue) === String(l.newValue)) ([...SWITCHES, 'date', 'manuallyEdited'].includes(f) ? noise : other).push(`${id}: same value shown`);
      }
      // The manual-edit marker must sit in a save (batch) that also changed something else.
      const byBatch = new Map<string, any[]>(); for (const l of rows) if (l.batchId) byBatch.set(l.batchId, [...(byBatch.get(l.batchId) ?? []), l]);
      for (const l of rows.filter((x) => x.meta?.field === 'manuallyEdited' && String(x.newValue) === 'true')) {
        const others = (byBatch.get(l.batchId) ?? []).filter((x) => x !== l && x.meta?.field !== 'creationValidationStatus');
        if (!others.length) noise.push(`manuallyEdited on VO ${String(l.prescription?.['@id'] ?? l.prescription).split('/').pop()}: set with no other change`);
      }
      const saves = new Set(rows.filter((l) => l.meta?.type === 'manual').map((l) => l.batchId)).size;
      return { rows: rows.length, saves, noise, other };
    };
    const before = classify('before'); const after = classify('after');
    const tally = (side: string) => Object.entries(fc.filter((l) => (side === 'after') === (l.createdAt >= LIVE)).reduce<Record<string, number>>((m, l) => ({ ...m, [l.meta?.field]: (m[l.meta?.field] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k} ${n}`).join(', ');
    console.log(`  before the release (${SINCE.slice(0, 10)} → ${LIVE}): ${before.rows} field changes in ${before.saves} manual saves, noise ${before.noise.length} (e.g. ${before.noise.slice(0, 3).join('; ')})`);
    console.log(`  since the release: ${after.rows} field changes in ${after.saves} manual saves, noise ${after.noise.length}; fields: ${tally('after')}`);
    if (after.noise.length) console.log(`  ${after.noise.slice(0, 20).join('\n  ')}`);
    // Outside the ticket's fields: an entry whose two values print the same (e.g. receivedDate stamped twice in one
    // follow-up link, values shown to the minute). Reported, not failed.
    console.log(`  other fields with the same value shown: before ${before.other.length}, since ${after.other.length} (${after.other.join('; ')})`);
    expect(before.noise.length, 'the contrast: the old build wrote such entries (the check can catch them)').toBeGreaterThan(0);
    expect(after.saves, 'admins have saved VOs since the release').toBeGreaterThan(0);
    expect(after.noise).toEqual([]);
  });
});
