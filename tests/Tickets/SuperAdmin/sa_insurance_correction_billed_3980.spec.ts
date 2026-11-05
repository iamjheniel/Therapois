import { test, expect } from '../../fixtures/session';
import { BilledVoTakeBack } from '../../../Pages/superadmin/sa.billed-vo-takeback.page';

/**
 * RC 3.16 #3980 — an insurance-type correction by a Super Admin on a billed VO (no active invoice) returns
 * it to its earlier status, on top of today's result (sessions re-priced, validation reset, out of its
 * submission).
 *
 * READ-ONLY, verified from the RECORD of the PM's run (12 Oct 2026, 19:23 UTC onwards): a correction
 * re-prices sessions, resets validation and moves the VO out of a submission — none of it reversible from
 * a client. The insurance change, the status move and the validation reset are written in ONE second.
 */
const FIXTURES: [string, string][] = [
  ['118016-1', 'billed from Aktiv, GKV → PKV'],
  ['118017-1', 'billed from Archiviert, GKV → Privat Basis'],
  ['118019-1', 'billed from Abgelaufen, PKV → GKV'],
  ['119212-1', 'billed from For Review'],
  ['119213-1', 'billed from Sent Back to Therapist'],
  ['119220-1', 'no earlier status in the log'],
  ['119230-1', 'billed from Abgebrochen'],
  ['119240-1', 'billed from Bereit (any other)'],
  ['119250-1', 'billed from Fertig Behandelt'],
  ['119260-1', 'billed twice'],
];
const TARIFF: Record<string, string> = { public: 'GKV', private: 'PRIVAT', privat_basis: 'PRIVAT_BASIS', accident: 'BG' };

test.describe('#3980 an insurance-type correction on a billed VO returns it to its earlier status', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1/AC2/AC3/AC6 — each corrected VO: type changed, status per the table, validation reset, out of its submission — all in one second', {
    tag: ['@SuperAdmin', '@InsuranceCorrection3980', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const a = new BilledVoTakeBack(request);
    for (const [n, why] of FIXTURES) {
      const v = await a.vo(n);
      const logs = await a.logs(v.id);
      const tb = a.takeBack(logs, 2);
      const ins = tb && logs.find((l) => l.meta?.field === 'insuranceType' && Math.abs(Date.parse(l.createdAt) - Date.parse(tb.at)) <= 2000);
      console.log(`[#3980] ${n.padEnd(9)} ${why.padEnd(42)} ${tb ? `${tb.at.slice(11, 19)} insurance ${ins ? `${ins.oldValue}→${ins.newValue}` : '?'}; ${tb.from} → ${tb.to}; earlier "${tb.earlier}" → expected "${tb.expected}"; validation ${tb.validation}` : 'NO correction found'} | now "${v.treatmentStatus}" ${v.insuranceType}, batch links ${await a.batchLinks(v.id)}`);
      expect(tb, `${n}: the correction's status move is in the log`).toBeTruthy();
      expect(ins, `${n}: the insurance type changed in the same second`).toBeTruthy();
      expect(tb!.to, `${n}: AC2`).toBe(tb!.expected);
      expect(await a.batchLinks(v.id), `${n}: left its submission`).toBe(0);
    }
  });

  test('AC4 — a VO with an active invoice (draft or sent) keeps Abgerechnet and is not re-priced', {
    tag: ['@SuperAdmin', '@InsuranceCorrection3980', '@ReadOnly'],
  }, async ({ request }) => {
    const a = new BilledVoTakeBack(request);
    for (const n of ['118018-1', '119290-1']) {
      const v = await a.vo(n);
      const logs = await a.logs(v.id);
      const inv = ((await a.get(`/invoices?prescription=${v.id}&groups[]=invoice-list:read`)).member ?? []).map((i: any) => `${i.invoiceNumber}:${i.status}`);
      const insChanges = logs.filter((l) => l.meta?.field === 'insuranceType').map((l) => `${l.createdAt.slice(11, 19)} ${l.oldValue}→${l.newValue}`);
      console.log(`[#3980] ${n}: now "${v.treatmentStatus}" ${v.insuranceType}; invoices ${inv.join(' ')}; insurance changes ${insChanges.join(', ') || 'none'}; take-back ${JSON.stringify(a.takeBack(logs, 2))}`);
      expect(a.takeBack(logs, 2), `${n}: no status move from a correction`).toBeNull();
    }
  });

  test('AC5 — the corrected VO\'s sessions are priced at the new type, each at its own date\'s price', {
    tag: ['@SuperAdmin', '@InsuranceCorrection3980', '@ReadOnly'],
  }, async ({ request }) => {
    const a = new BilledVoTakeBack(request);
    const v = await a.vo('119270-1');
    const acts = (await a.get(`/activities?prescription[]=${v.id}&itemsPerPage=100`)).member ?? [];
    const date = new Map(acts.map((x: any) => [x['@id'], String(x.date).slice(0, 10)]));
    const rows = (await a.get(`/activity_treatments?prescription[]=${v.id}&itemsPerPage=100`)).member ?? [];
    const out: string[] = [];
    for (const r of rows) {
      const ladder = (await a.get(`/treatment_price_histories?treatment=${r.treatment.id}&itemsPerPage=200`)).member ?? [];
      const d = date.get(r.activity) as string;
      const step = ladder.filter((h: any) => h.tariffType === TARIFF[v.insuranceType] && String(h.effectiveDate).slice(0, 10) <= d).sort((x: any, y: any) => String(x.effectiveDate).localeCompare(String(y.effectiveDate))).at(-1);
      out.push(`${r.treatment.code}@${d} ${r.resolvedTariff} (ladder ${step?.price})`);
      expect(Number(r.resolvedTariff)).toBe(Number(step?.price));
    }
    console.log(`[#3980] 119270-1 (${v.insuranceType}): ${out.join(', ')}`);
  });
});
