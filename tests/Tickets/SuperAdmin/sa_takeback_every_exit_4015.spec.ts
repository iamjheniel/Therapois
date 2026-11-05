import { test, expect } from '../../fixtures/session';
import { BilledVoTakeBack } from '../../../Pages/superadmin/sa.billed-vo-takeback.page';

/**
 * RC 3.16 #4015 — every way out of a submission (single "Zur Korrektur" / "Kann nicht validiert werden",
 * the bulk "Kann nicht validiert werden", the reset, and — for an ARCHIVED VO — the bulk "Zur Korrektur"
 * and the insurance correction) returns a billed VO to its earlier status.
 *
 * READ-ONLY, verified from the RECORD of the PM's run (12 Oct 2026, evening Berlin) via the VO change log —
 * see `Pages/superadmin/sa.billed-vo-takeback.page.ts`.
 */
const RESTORED: [string, string][] = [
  ['118011-1', 'single "Zur Korrektur", Abgerechnet, draft R1026-29'],
  ['8487-3', 'single "Zur Korrektur", archived by the nightly run'],
  ['118012-1', 'single "Kann nicht validiert werden", Abgerechnet'],
  ['6937-5', 'single "Kann nicht validiert werden", archived'],
  ['118013-1', 'bulk "Kann nicht validiert werden", Abgerechnet, draft R1026-30'],
  ['119035-1', 'bulk — billed from Archiviert'],
  ['119036-1', 'bulk — billed from Sent Back to Therapist'],
  ['119037-1', 'bulk — billed from For Review'],
  ['119038-1', 'bulk — no earlier status'],
  ['119039-1', 'bulk — billed from Abgebrochen'],
  ['119136-1', 'billed twice (latest move wins)'],
  ['3411-10', 'restored to Abgelaufen (expiry kept)'],
  ['5587-18', 'archived VO'],
  ['8780-2', 'archived VO'],
  ['4510-11', 'archived VO'],
  ['7416-4', 'archived VO, restored to Aktiv'],
];
const STAYS: [string, string, string][] = [
  ['118014-1', 'Abgerechnet', 'an invoice already sent (R1026-31) → stays Abgerechnet'],
  ['118015-1', 'Archiviert', 'archived BY HAND → unchanged'],
];

test.describe('#4015 every way out of a submission returns a billed VO to its earlier status', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1–AC4/AC7 — every restored VO is at the status its latest move into Abgerechnet came from, out of its submission', {
    tag: ['@SuperAdmin', '@TakeBack4015', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const a = new BilledVoTakeBack(request);
    const seen = new Set<string>();
    for (const [n, why] of RESTORED) {
      const v = await a.vo(n);
      const tb = a.takeBack(await a.logs(v.id));
      console.log(`[#4015] ${n.padEnd(9)} ${why.padEnd(56)} ${tb ? `${tb.at.slice(5, 19)} ${tb.from} → ${tb.to}${tb.restore ? ' (restore)' : ''}; earlier "${tb.earlier}" → expected "${tb.expected}"; validation ${tb.validation}` : 'NO take-back found'} | now "${v.treatmentStatus}" ${v.validationStatus ?? '—'}, batch links ${await a.batchLinks(v.id)}`);
      expect(tb, `${n}: the take-back is in the log`).toBeTruthy();
      expect(tb!.to, `${n}: AC2/AC3`).toBe(tb!.expected);
      expect(await a.batchLinks(v.id), `${n}: left its submission`).toBe(0);
      seen.add(`${tb!.from}→${tb!.to}`);
    }
    console.log(`[#4015] transitions covered: ${[...seen].join(', ')}`);
    expect([...seen].some((s) => s.startsWith('Archiviert→')), 'an archived VO was restored').toBe(true);
    expect([...seen].some((s) => s.startsWith('Abgerechnet→')), 'a billed VO was restored').toBe(true);
  });

  test('AC2 rows 2 and 5 — a VO with a sent invoice stays Abgerechnet; a VO archived by hand stays Archiviert', {
    tag: ['@SuperAdmin', '@TakeBack4015', '@ReadOnly'],
  }, async ({ request }) => {
    const a = new BilledVoTakeBack(request);
    for (const [n, stays, why] of STAYS) {
      const v = await a.vo(n);
      const logs = await a.logs(v.id);
      const lastValidation = [...logs].reverse().find((l) => l.type === 'validation_status_change' || (l.type === 'field_change' && l.meta?.field === 'validationStatus'));
      const inv = ((await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? []).map((i: any) => `${i.invoiceNumber}:${i.status}`);
      console.log(`[#4015] ${n}: ${why}; last validation change ${lastValidation?.createdAt?.slice(5, 19)} ${lastValidation?.oldValue}→${lastValidation?.newValue}; now "${v.treatmentStatus}" ${v.validationStatus ?? '—'}; invoices ${inv.join(' ') || 'none'}; batch links ${await a.batchLinks(v.id)}`);
      expect(v.treatmentStatus).toBe(stays);
      expect(a.takeBack(logs), `${n}: no status move with its take-back`).toBeNull();
    }
  });

  test('AC4 — the twice-billed VO used its latest move; the Abgelaufen VO kept its original expiry', {
    tag: ['@SuperAdmin', '@TakeBack4015', '@ReadOnly'],
  }, async ({ request }) => {
    const a = new BilledVoTakeBack(request);
    const twice = await a.vo('119136-1');
    const moves = (await a.logs(twice.id)).filter((l) => (l.type === 'treatment_status_change' || l.meta?.field === 'treatmentStatus') && l.newValue === 'Abgerechnet');
    console.log(`[#4015] 119136-1 moves into Abgerechnet: ${moves.map((m) => `${m.createdAt.slice(11, 19)} from "${m.oldValue}"`).join(', ')}; now "${twice.treatmentStatus}"`);
    expect(moves.length).toBeGreaterThan(1);
    expect(twice.treatmentStatus).toBe(moves.at(-1).oldValue);
    const exp = await a.vo('3411-10');
    console.log(`[#4015] 3411-10: now "${exp.treatmentStatus}", expiredAt ${exp.expiredAt ?? '(none served)'}`);
    expect(exp.treatmentStatus).toBe('Abgelaufen');
    if (exp.expiredAt) expect(exp.expiredAt < '2026-10-12', 'expiry not restarted on the day of the action').toBe(true);
  });
});
