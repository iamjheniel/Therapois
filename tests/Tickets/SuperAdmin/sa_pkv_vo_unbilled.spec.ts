import { test, expect, type APIRequestContext } from '../../fixtures/session';

/**
 * RC 3.16 #3922 (commit `a354e4988cb` on `release/3.16.0`, "Ref #3922") — a PKV or Privat Basis VO in
 * "Abgerechnet" goes back to the status it had before once it has no sent invoice left (its invoice moved
 * back to "Nicht gesendet" or cancelled), and turns "Abgerechnet" again when an invoice is sent.
 *
 * READ-ONLY, by design: changing an invoice's status can push to DATEV and send invoice e-mails (the
 * ticket's own testing guidance), so this file verifies the rule from the RECORD staging already holds —
 * the 17 `pkv_invoice_unbilled` change-log entries written on 2026-10-12 by the PM/dev test run — against
 * each invoice's full status history (`/invoice_logs?invoice=`), and from every status change since the
 * deploy where the rule must NOT fire.
 *
 * The status a VO returns to is re-derived independently: the old value of its latest move into
 * Abgerechnet, mapped by AC2 (Archiviert or unknown → Fertig Behandelt, Sent Back → For Review).
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const DEPLOYED = '2026-10-06T07:00:00+00:00';
const SENT = ['sent', 'overdue', 'sent_to_optica', 'reminded', 'to_send_to_dc', 'sent_to_dc', 'paid', 'on_hold'];
const AC2 = (before: string | null | undefined) =>
  !before || before === 'Archiviert' ? 'Fertig Behandelt' : before === 'Sent Back to Therapist' ? 'For Review' : before;

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 6 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 10_000));
  }
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 4_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
  const rows = (b: any): any[] => (Array.isArray(b) ? b : b.member ?? []);
  const all = async (path: string) => { const out: any[] = []; for (let p = 1; ; p++) { const m = rows(await get(`${path}&itemsPerPage=500&page=${p}`)); out.push(...m); if (m.length < 500) break; } return out; };
  const voLogs = async (id: number) => (await all(`/prescription_logs?prescription=${id}`)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  const invLogs = async (id: number) => (await all(`/invoice_logs?invoice=${id}`)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  /** Every invoice of a VO with its type (`invoiceType` only serializes in the list group, #3604). */
  const invoicesOf = async (voId: number) => rows(await get(`/invoices?itemsPerPage=50&prescription=${voId}&groups[]=invoice-list:read`));
  return { get, rows, all, voLogs, invLogs, invoicesOf };
}
const idOf = (x: any) => Number(String(x?.['@id'] ?? x?.id ?? x).match(/(\d+)$/)?.[1]);
/** An invoice's status at instant `t`, from its own history (strictly before `t` unless `inclusive`). */
function statusAt(logs: any[], t: string, inclusive = false) {
  let s = 'not_sent';
  for (const l of logs) if (l.type === 'status_change' && (inclusive ? l.createdAt <= t : l.createdAt < t)) s = l.newValue;
  return s;
}
const isMoveIntoBilled = (l: any) => l.newValue === 'Abgerechnet' && (l.type === 'pkv_invoice_billed' || l.type === 'treatment_status_change' || (l.type === 'field_change' && l.meta?.field === 'treatmentStatus'));

test.describe('#3922 — a PKV VO goes back from "Abgerechnet" when it has no sent invoice left', () => {
  test('AC1 rows 1–2 / AC2 / AC5 / AC6 — every recorded move back: triggered by its own invoice leaving the sent statuses, no other invoice sent, back to the status before "Abgerechnet", re-billed on the next send', {
    tag: ['@SuperAdmin', '@PkvVoUnbilled', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const a = await api(request);
    const unbilled = await a.all('/prescription_logs?type=pkv_invoice_unbilled');
    console.log(`  ${unbilled.length} recorded moves back (pkv_invoice_unbilled)`);
    expect(unbilled.length, 'staging holds moves back to verify').toBeGreaterThan(0);
    const wrong: string[] = []; const seen = { notSent: 0, cancelled: 0, rebilled: 0, archived: 0 }; const targets: Record<string, number> = {};
    for (const u of unbilled) {
      const voId = idOf(u.prescription);
      const vo = (await a.get(`/prescriptions/${voId}`));
      const logs = await a.voLogs(voId);
      const invId = u.meta?.invoiceId;
      const own = await a.invLogs(invId);
      // AC1: the trigger — its own invoice left the sent statuses in that same moment.
      const trigger = own.filter((l) => l.type === 'status_change' && Math.abs(Date.parse(l.createdAt) - Date.parse(u.createdAt)) < 5_000).at(-1);
      const fromSent = trigger && SENT.includes(trigger.oldValue) && ['not_sent', 'cancelled'].includes(trigger.newValue);
      // AC1: no other (non-Storno) invoice of the VO was sent at that moment.
      const others = (await a.invoicesOf(voId)).filter((i) => i.id !== invId && i.invoiceType !== 'storno');
      const otherSent: string[] = [];
      for (const o of others) { const st = statusAt(await a.invLogs(o.id), u.createdAt, true); if (SENT.includes(st)) otherSent.push(`${o.invoiceNumber}:${st}`); }
      // AC2: the status before the latest move into Abgerechnet.
      const lastMove = logs.filter((l) => isMoveIntoBilled(l) && l.createdAt <= u.createdAt && l.id !== u.id).at(-1);
      const expected = AC2(lastMove?.oldValue);
      // AC6: re-billed afterwards when an invoice was sent again.
      const rebill = logs.find((l) => l.type === 'pkv_invoice_billed' && l.createdAt > u.createdAt);
      if (rebill) seen.rebilled++;
      if (u.meta?.invoiceStatus === 'not_sent') seen.notSent++; else if (u.meta?.invoiceStatus === 'cancelled') seen.cancelled++;
      if (u.oldValue === 'Archiviert') seen.archived++;
      targets[u.newValue] = (targets[u.newValue] ?? 0) + 1;
      const line = `${vo.prescriptionId} (${vo.insuranceType}): invoice ${invId} ${trigger?.oldValue}→${trigger?.newValue}; ${u.oldValue} → ${u.newValue} (expected ${expected}, before-Abgerechnet "${lastMove?.oldValue}"); other sent ${JSON.stringify(otherSent)}; re-billed later ${rebill ? `${rebill.createdAt.slice(11, 19)} (${rebill.meta?.invoiceStatus})` : 'no'}`;
      console.log(`    ${line}`);
      if (!['private', 'privat_basis'].includes(vo.insuranceType)) wrong.push(`${line} — not a PKV/Privat Basis VO`);
      if (!fromSent) wrong.push(`${line} — no trigger from a sent status`);
      if (otherSent.length) wrong.push(`${line} — another invoice was still sent`);
      if (u.newValue !== expected) wrong.push(`${line} — wrong status`);
      if (rebill && !SENT.includes(rebill.meta?.invoiceStatus)) wrong.push(`${line} — re-billed by a non-sent status`);
    }
    console.log(`  triggers: not_sent ${seen.notSent}, cancelled ${seen.cancelled}; from Archiviert ${seen.archived}; restored to ${JSON.stringify(targets)}; re-billed afterwards ${seen.rebilled}`);
    expect(seen.notSent, 'AC1 row 1 exercised').toBeGreaterThan(0);
    expect(seen.cancelled, 'AC1 row 2 exercised').toBeGreaterThan(0);
    expect(seen.rebilled, 'AC6 exercised').toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });

  test('AC1 rows 3–4 — since the deploy, no PKV VO moved back while another invoice stayed sent, nor on a move between two sent statuses', {
    tag: ['@SuperAdmin', '@PkvVoUnbilled', '@ReadOnly', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(1_200_000);
    const a = await api(request);
    const logs = (await a.all('/invoice_logs?type=status_change')).filter((l) => l.createdAt >= DEPLOYED);
    const unbilledAt = new Set((await a.all('/prescription_logs?type=pkv_invoice_unbilled')).map((u) => `${u.meta?.invoiceId}@${u.createdAt.slice(0, 19)}`));
    let betweenSent = 0; let backWithOtherSent = 0; let backFired = 0; let backNotBilled = 0; let writtenOff = 0;
    const wrong: string[] = [];
    for (const l of logs) {
      const invId = idOf(l.invoice);
      const fired = [...unbilledAt].some((k) => k.startsWith(`${invId}@`) && Math.abs(Date.parse(k.split('@')[1] + 'Z') - Date.parse(l.createdAt)) < 5_000);
      if (SENT.includes(l.oldValue) && SENT.includes(l.newValue)) {          // row 4
        betweenSent++;
        if (fired) wrong.push(`invoice ${invId} ${l.oldValue}→${l.newValue} moved its VO back`);
      } else if (SENT.includes(l.oldValue) && ['not_sent', 'cancelled'].includes(l.newValue)) {
        if (fired) { backFired++; continue; }
        // Decided on 2026-10-05 (commit message): an invoice written off as uncollectable keeps the VO
        // "Abgerechnet" — its cancellation note names the reason `debt_uncollectable`.
        const written = (await a.invLogs(invId)).some((x) => x.type === 'note' && /Reason: debt_uncollectable/.test(x.newValue ?? '') && Math.abs(Date.parse(x.createdAt) - Date.parse(l.createdAt)) < 5_000);
        if (written) { writtenOff++; console.log(`    no move back (written off as uncollectable, stays Abgerechnet by decision): invoice ${invId} ${l.oldValue}→${l.newValue}`); continue; }
        // Did not fire: it must have had a reason (row 3: another invoice sent; or the VO was not Abgerechnet / not PKV).
        const inv = (await a.get(`/invoices/${invId}`));
        const voId = idOf(inv.prescription);
        const vo = await a.get(`/prescriptions/${voId}`);
        const voLogs = await a.voLogs(voId);
        let voStatus = 'unknown';
        for (const v of voLogs) if (v.createdAt <= l.createdAt && (v.type === 'pkv_invoice_billed' || v.type === 'pkv_invoice_unbilled' || v.type === 'treatment_status_change' || (v.type === 'field_change' && v.meta?.field === 'treatmentStatus'))) voStatus = v.newValue;
        const others = (await a.invoicesOf(voId)).filter((i) => i.id !== invId && i.invoiceType !== 'storno');
        const otherSent: string[] = [];
        for (const o of others) { const st = statusAt(await a.invLogs(o.id), l.createdAt, true); if (SENT.includes(st)) otherSent.push(`${o.invoiceNumber}:${st}`); }
        if (otherSent.length) backWithOtherSent++; else backNotBilled++;
        console.log(`    no move back: ${vo.prescriptionId} (${vo.insuranceType}) invoice ${inv.invoiceNumber} ${l.oldValue}→${l.newValue} at ${l.createdAt.slice(0, 19)}; VO then "${voStatus}"; other sent ${JSON.stringify(otherSent)}`);
        if (['private', 'privat_basis'].includes(vo.insuranceType) && ['Abgerechnet', 'Archiviert'].includes(voStatus) && !otherSent.length) {
          wrong.push(`${vo.prescriptionId}: invoice ${inv.invoiceNumber} left the sent statuses, no other invoice sent, VO "${voStatus}" — but it did not move back`);
        }
      }
    }
    console.log(`  since ${DEPLOYED.slice(0, 10)}: ${logs.length} invoice status changes; ${betweenSent} between two sent statuses (row 4); out of the sent statuses ${backFired + backWithOtherSent + backNotBilled + writtenOff} (moved back ${backFired}, another invoice still sent ${backWithOtherSent}, written off as uncollectable ${writtenOff}, VO not Abgerechnet / not PKV ${backNotBilled})`);
    expect(backWithOtherSent, 'row 3 is exercised').toBeGreaterThan(0);
    for (const w of wrong) console.log(`    ✘ ${w}`);
    expect(betweenSent, 'row 4 is exercised').toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });

  test('AC2 Abgelaufen keeps its original expiry date · AC3 an auto-archived VO comes back · AC4 the kept invoice keeps its amount and issue date', {
    tag: ['@SuperAdmin', '@PkvVoUnbilled', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const a = await api(request);
    const unbilled = await a.all('/prescription_logs?type=pkv_invoice_unbilled');

    // AC2: the Abgelaufen case.
    const exp = unbilled.find((u) => u.newValue === 'Abgelaufen');
    if (exp) {
      const voId = idOf(exp.prescription);
      const vo = await a.get(`/prescriptions/${voId}`);
      const logs = await a.voLogs(voId);
      const expiry = logs.filter((l) => l.type === 'treatment_expired' || (l.newValue === 'Abgelaufen' && l.type !== 'pkv_invoice_unbilled')).at(0);
      const ended = vo.treatmentEndedAt ?? vo.expiredAt ?? null;
      console.log(`  AC2 Abgelaufen: ${vo.prescriptionId} back to Abgelaufen at ${exp.createdAt.slice(0, 19)}; original expiry ${expiry?.createdAt?.slice(0, 19)} (${expiry?.type}); VO now "${vo.treatmentStatus}", expiry/ended field ${ended}`);
      expect(expiry, 'the VO has an original expiry in its log').toBeTruthy();
      if (vo.treatmentStatus === 'Abgelaufen' && ended) expect(ended.slice(0, 10), 'the original expiry date, not the day of the move back').toBe(expiry.createdAt.slice(0, 10));
    }

    // AC3: the archived case.
    const arch = unbilled.find((u) => u.oldValue === 'Archiviert');
    expect(arch, 'staging holds an archived VO that came back').toBeTruthy();
    const archLogs = await a.voLogs(idOf(arch.prescription));
    const archived = archLogs.filter((l) => l.newValue === 'Archiviert' && l.createdAt < arch.createdAt).at(-1);
    const billedMove = archLogs.filter((l) => isMoveIntoBilled(l) && l.createdAt < arch.createdAt).at(-1);
    console.log(`  AC3: VO ${idOf(arch.prescription)} archived ${archived?.createdAt?.slice(0, 10)} from "${archived?.oldValue}" (${archived?.meta?.type ?? archived?.type}); its move into Abgerechnet came from "${billedMove?.oldValue}"; moved back Archiviert → ${arch.newValue}`);
    expect(archived?.oldValue, 'it was archived out of Abgerechnet').toBe('Abgerechnet');
    expect(arch.newValue).toBe(AC2(billedMove?.oldValue));

    // AC4: every "Nicht gesendet" move back keeps the invoice's amount and issue date.
    const bad: string[] = [];
    for (const u of unbilled.filter((x) => x.meta?.invoiceStatus === 'not_sent')) {
      const inv = await a.get(`/invoices/${u.meta.invoiceId}`);
      const ilogs = await a.invLogs(u.meta.invoiceId);
      const changed = ilogs.filter((l) => l.type !== 'status_change' && l.type !== 'invoice_created' && Math.abs(Date.parse(l.createdAt) - Date.parse(u.createdAt)) < 60_000);
      // The issue DAY must still be the day the invoice was created; a later manual "Rechnung neu erstellen"
      // may re-stamp the time but its own note states the date and amount it kept.
      const createdDay = ilogs.find((l) => l.type === 'invoice_created')?.createdAt.slice(0, 10);
      const regen = ilogs.filter((l) => l.type === 'note' && /regenerated/.test(l.newValue ?? '')).map((l) => l.newValue);
      const regenChanged = regen.filter((t) => { const m = t.match(/Issue date: (\S+) → (\S+)\. Invoice amount: (\S+) EUR → (\S+) EUR/); return m && (m[1] !== m[2] || m[3] !== m[4]); });
      if (!inv.issueDate) console.log(`    ${inv.invoiceNumber ?? u.meta.invoiceId}: no issue date served (status ${inv.status}) — compared on the change log only`);
      if (changed.length || (inv.issueDate && inv.issueDate.slice(0, 10) !== createdDay) || regenChanged.length) bad.push(`${inv.invoiceNumber}: issueDate ${inv.issueDate} (created ${createdDay}), changes around the move back ${JSON.stringify(changed.map((c) => c.type))}, regenerations that changed it ${JSON.stringify(regenChanged)}`);
      else if (regen.length) console.log(`    ${inv.invoiceNumber}: regenerated later by hand, keeping its date and amount — ${regen[0].replace(/^.*?(Issue date)/, '$1')}`);
    }
    console.log(`  AC4: ${unbilled.filter((x) => x.meta?.invoiceStatus === 'not_sent').length} "Nicht gesendet" moves back; invoices re-dated or re-priced around them: ${bad.length}`);
    expect(bad).toEqual([]);
  });

  test('AC5 on screen — the VO\'s Änderungsprotokoll shows the move back as a status change', {
    tag: ['@SuperAdmin', '@PkvVoUnbilled', '@ReadOnly'],
  }, async ({ page, request }) => {
    test.setTimeout(300_000);
    const a = await api(request);
    const u = (await a.all('/prescription_logs?type=pkv_invoice_unbilled')).find((x) => x.newValue === 'Abgebrochen') ?? (await a.all('/prescription_logs?type=pkv_invoice_unbilled'))[0];
    const voId = idOf(u.prescription);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`/vo-management/${voId}/edit`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Änderungsprotokoll', { exact: true }).first().click({ timeout: 120_000 });
    await expect.poll(async () => (await page.evaluate(() => document.body.innerText)).includes(u.newValue), { timeout: 60_000 }).toBe(true);
    const text = await page.evaluate(() => document.body.innerText);
    const around = text.split('\n').filter((l) => /Abgerechnet/.test(l)).slice(0, 8);
    console.log(`  VO ${voId} Änderungsprotokoll, lines naming Abgerechnet: ${JSON.stringify(around)}`);
    expect(around.some((l) => l.includes(u.newValue) || /Abgerechnet\s*(→|->)/.test(l)), 'the move out of Abgerechnet is listed').toBe(true);
  });
});
