import { test, expect } from '../../fixtures/session';
import { OrderApi, readForm, targetOf, TR, HAUS_A, HAUS_B } from '../../../Pages/superadmin/sa.order-target-count.page';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.17 epic #4042 — doctors are asked for the highest allowed treatment count. API + printed forms.
 * Sub-tickets #4043 (target count + first order form), #4044 (reminder form), #4045 (increase status,
 * "Keine Erhöhung möglich"), #4046 ("Erhöhung nicht umgesetzt"). See the page object for the endpoints.
 *
 * Forms are read from `POST /preview` — the exact PDF the preview window shows, and a preview stamps
 * nothing (#4045 AC2), so reading the PM's fixtures changes nothing. Every write (stamp, mark, links)
 * is made on throw-away VOs of QA patient 9597 at the PM's practice 1715, soft-deleted afterwards.
 */
const has = (s: string, sub: string) => s.replace(/\s+/g, ' ').includes(sub);

test.describe('#4042 target count epic — API and forms', () => {
  test('#4043 AC1 — desiredCount on every VO in the ordering cycle equals the ported rule (book-wide)', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@ReadOnly', '@Slow'],
  }, async ({ request }) => {
    test.setTimeout(1_200_000);
    const api = new OrderApi(request);
    const cat = await api.catalogMax();
    console.log(`  catalogue: ${cat.size} Diagnosegruppen with a maximum (e.g. WS ${cat.get('WS')}, EN1 ${cat.get('EN1')}, PS2 ${cat.get('PS2')}, SP4 ${cat.get('SP4')})`);
    const q = 'followupStatus[]=order&followupStatus[]=ordered&followupStatus[]=in_delivery&followupStatus[]=tracking';
    const rows: any[] = [];
    for (let p = 1; p < 60; p++) { const page = await api.get(`/v2/prescriptions?${q}&itemsPerPage=100&page=${p}`); rows.push(...page); if (page.length < 100) break; }
    const bad: string[] = []; const tally: Record<string, number> = {};
    for (const r of rows) {
      const want = targetOf(r, cat); const got = r.desiredCount ?? null;
      const k = want === null ? 'none' : r.lhbBvbStatus ? 'LHB/BVB → 12' : `catalogue → ${want}`;
      tally[k] = (tally[k] ?? 0) + 1;
      if (want !== got) bad.push(`${r.prescriptionId} ${r.insuranceType} blanko=${!!r.blankoVO} lhb=${r.lhbBvbStatus ?? '-'} dg=${r.diagnosisGroup ?? '-'}: served ${got}, rule ${want}`);
    }
    console.log(`  ${rows.length} VOs in the ordering cycle: ${JSON.stringify(tally)}; mismatches ${bad.length}`);
    expect(rows.length, 'anti-vacuity').toBeGreaterThan(1000);
    expect(bad.slice(0, 20), 'the served target count is the ticket\'s rule').toEqual([]);
    expect(Object.keys(tally).some((k) => k.startsWith('catalogue → 12')) || [...cat.values()].some((v) => v > 12), 'the cap of 12 is exercised').toBe(true);
  });

  test('#4043 AC2/AC3/AC6 — one throw-away VO per table row: the printed "Änderung" cell, the note box', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(900_000);
    const api = new OrderApi(request);
    const cases: [string, Parameters<OrderApi['vo']>[1], string | null][] = [
      ['LHB marker, KG 6', {}, '12x'],
      ['LHB marker, 12', { lines: [[TR.KGH, 12]] }, null],
      ['LHB marker, 18', { lines: [[TR.KGH, 18]] }, null],
      ['Ergo PS2 (max 20), 10', { lhb: null, group: 'PS2', therapy: 'ergotherapy', lines: [[TR.MFBE, 10]], icdLike: '96530503-1' }, '12x'],
      ['Ergo EN1 (max 10), 6', { lhb: null, group: 'EN1', therapy: 'ergotherapy', lines: [[TR.NOBE, 6]], icdLike: '96530504-1' }, '10x'],
      ['Logo SP4 (max 20), 10', { lhb: null, group: 'SP4', therapy: 'speech_therapy', lines: [[TR.LE30H, 10]], icdLike: '96530505-1' }, '12x'],
      ['Physio WS (max 6), 6', { lhb: null, group: 'WS', icdLike: '96530506-1' }, null],
      ['group not in the catalogue', { lhb: null, group: 'M50-M54', icdLike: '96530507-1' }, null],
      ['no Diagnosegruppe', { lhb: null, group: null, icdLike: '96530508-1' }, null],
      ['Blanko', { lhb: null, blanko: true, lines: [[TR.KGBV, 6]], icdLike: '96530509-1' }, null],
      ['PKV', { ins: 'private', lhb: null, icdLike: '96530510-1' }, null],
      ['two Heilmittel: KG 6 + MT 12 (LHB)', { lines: [[TR.KGH, 6], [TR.MTH, 12]] }, '12x'],
    ];
    const out: string[] = []; const bad: string[] = [];
    try {
      for (const [label, o, change] of cases) {
        const vo = await api.vo(label, o);
        const f = readForm(await api.preview('order', 'ER', [vo.id]));
        const served = await api.row(vo.id);
        const line = `${label} (${vo.prescriptionId}, lhb ${served?.lhbBvbStatus ?? '-'}, dg ${served?.diagnosisGroup ?? '-'}, desired ${served?.desiredCount ?? '-'}): Heilmittel ${f.currentCounts.join(' / ') || '(text)'} | Änderung ${f.changeCounts.join(' / ') || 'empty'} | note box ${has(f.text, 'Hinweis zur höheren Verordnungsmenge')}`;
        out.push(line);
        const gotChange = f.changeCounts[0]?.match(/^\d+x/)?.[0] ?? null;
        if (gotChange !== change) bad.push(`${line} — expected ${change ?? 'empty'}`);
        if (has(f.text, 'Hinweis zur höheren Verordnungsmenge') !== (change !== null)) bad.push(`${label}: note box only with a change`);
        const listed = await api.row(vo.id);
        if (listed?.increaseStatus) bad.push(`${label}: a preview stamped "${listed.increaseStatus}" (#4045 AC2: it must not)`);
      }
      // AC3: the two-Heilmittel VO prints one line per Heilmittel, the change only on the line below target.
      const two = out.find((l) => l.startsWith('two Heilmittel'))!;
      expect(two).toMatch(/Heilmittel 6x[^|]*\/ 12x/);
      expect(two).toContain('12x');
    } finally {
      console.log(out.map((l) => `  ${l}`).join('\n'));
      await api.cleanup();
    }
    expect(bad, 'every row of #4043 AC2 as specified').toEqual([]);
  });

  test('#4043 AC4/AC5 + #4044 AC2-5 — layout, fonts, grouping, addresses, ER vs Teltow, the reminder title (PM fixtures, preview only)', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@ReadOnly'],
  }, async ({ request }) => {
    test.setTimeout(400_000);
    const api = new OrderApi(request);
    const rows = await api.rows();
    const id = (n: string) => rows.find((r) => r.prescriptionId === n).id;
    // Haus A and Haus B VOs, several per facility.
    const sel = ['96530514-1', '96530502-1', '96530506-1', '96530524-1', '96530513-1', '96530507-1'].map(id);
    const er = readForm(await api.preview('order', 'ER', sel));
    const tel = readForm(await api.preview('order', 'Teltow Office', sel));
    const flat = (s: string) => s.replace(/\s+/g, ' ');
    console.log(`  first order form ER (${er.pages.length} p): ${flat(er.text).slice(0, 700)}`);
    // AC4
    expect(has(er.text, 'Anforderung von Folgeverordnungen')).toBe(true);
    expect(has(er.text, 'Sehr geehrtes Praxisteam,')).toBe(true);
    expect(has(er.text, 'im Auftrag unserer Patient:innen bitten wir um Ausstellung von folgenden Verordnungen:')).toBe(true);
    for (const h of ['Einrichtung', 'Pat.name', 'Geb.datum', 'Heilmittel']) expect(er.has(h), `header ${h}`).toBe(true);
    expect(flat(er.text)).toMatch(/Änderung\s*\(bitte\s*ausstellen\)/);
    const count = (t: string, s: string) => flat(t).split(s).length - 1;
    expect(count(er.text, 'Haus A FT4043P17'), 'AC4: facility name once per group').toBe(1);
    expect(count(er.text, 'Haus B FT4043P17')).toBe(1);
    // The facility column (x of the "Einrichtung" header), read top to bottom on page 1.
    const colX = er.segs.find((g) => g.text === 'Einrichtung')!.x;
    const facilityCol = (f: typeof er) => f.segs.filter((g) => g.page === 0 && Math.abs(g.x - colX) < 3 && g.text !== 'Einrichtung').sort((a, b) => b.y - a.y).map((g) => g.text).join(' ');
    console.log(`  facility column ER: "${facilityCol(er)}" | Teltow: "${facilityCol(tel)}"`);
    expect(facilityCol(er), 'AC5 ER: the address under the name').toContain('Haus A FT4043P17 Teststraße 11, 10115 Berlin');
    expect(has(er.text, 'Germany'), 'AC4: no trailing ", Germany"').toBe(false);
    const sizes = { title: er.sizeOf(/^Anforderung von Folgeverordnungen/), header: er.sizeOf(/^Pat\.name$/), cell: er.sizeOf(/^\d+x\b/), note: er.sizeOf(/^Eine höhere Behandlungszahl/), greeting: er.sizeOf(/^Sehr geehrtes Praxisteam/) };
    console.log(`  sizes: ${JSON.stringify(sizes)}; Montserrat in the PDF fonts: ${/Montserrat/.test(er.raw)}`);
    expect(sizes.title[0]).toBe(15); expect(sizes.header[0]).toBe(11); expect(sizes.cell[0]).toBe(9); expect(sizes.note[0]).toBe(10.5); expect(sizes.greeting[0]).toBe(11);
    expect(/Montserrat/.test(er.raw), 'AC4: set in Montserrat').toBe(true);
    // AC5 + AC6 closing
    expect(has(er.text, 'Bitte senden Sie die Verordnungen per Post direkt in die Einrichtung.')).toBe(true);
    expect(has(tel.text, 'Bitte senden Sie die Verordnungen per Post an unsere Büroadresse:')).toBe(true);
    expect(flat(tel.text)).toMatch(/Curano - Verordnungsmanagement - Rheinstr\. 7F 14513 Teltow/);
    expect(has(tel.text, 'Teststraße'), 'AC5 Teltow: no facility address').toBe(false);
    expect(facilityCol(tel)).toContain('Haus A FT4043P17');
    expect(has(er.text, 'kostenlose Freiumschläge')).toBe(true);
    expect(has(er.text, 'kurze Rückmeldung per Fax')).toBe(true);
    expect(has(er.text, 'Mit freundlichen Grüßen')).toBe(true);
    expect(has(er.text, 'Hinweis zur höheren Verordnungsmenge'), 'AC6: a change → the note box').toBe(true);

    // #4044: the reminder from ordered VOs with different order dates (16.10 and 19.10.2026).
    const rem = ['96530515-1', '96530516-1', '96530517-1', '96530519-1', '96530521-1', '96530529-1'].map(id);
    const rER = readForm(await api.preview('follow_up', 'ER', rem));
    const rTel = readForm(await api.preview('follow_up', 'Teltow Office', rem));
    console.log(`  reminder ER: ${flat(rER.text).slice(0, 900)}`);
    expect(has(rER.text, 'Erinnerung zur Anforderung vom 16.10.2026'), '#4044 AC2: the earliest order date').toBe(true);
    expect(rER.red.replace(/\s/g, ''), '#4044 AC2: the red line').toContain('-KeineNeubestellung-');
    expect(rER.has('Ihr Kommentar'), '#4044 AC3: "Ihr Kommentar" column').toBe(true);
    expect(rER.changeCounts, '#4044 AC3: the comment column stays empty').toEqual([]);
    const rSizes = { title: rER.sizeOf(/^Erinnerung zur Anforderung/), header: rER.sizeOf(/^Pat\.name$/) };
    console.log(`  reminder sizes ${JSON.stringify(rSizes)}`);
    expect(rSizes.title[0]).toBe(15); expect(rSizes.header[0]).toBe(10);
    for (const s of ['Wenn möglich, freuen wir uns sehr über eine kurze Rückmeldung von Ihnen:', 'Wurde die Verordnung bereits ausgestellt? Wenn ja, wann wurde die Verordnung versendet?', 'Senden Sie uns Ihre Rückmeldung bitte per Fax an 03328 / 477 23 60.', 'Weiterhin freuen wir uns über einen Versand direkt an die Adresse der Einrichtung.', 'Gern schicken wir Ihnen kostenlose Freiumschläge zu.', 'Vielen Dank für Ihre Unterstützung']) expect(has(rER.text, s), s).toBe(true);
    expect(has(rTel.text, 'Weiterhin freuen wir uns über einen Versand der Verordnungen an unsere Büroadresse:')).toBe(true);
    expect(has(rER.text, 'Hinweis zur höheren Verordnungsmenge'), '#4044: no note box on the reminder').toBe(false);
  });

  test('#4044 AC1 — the reminder "Heilmittel" cell: target instead of the current count (throw-away VOs)', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const api = new OrderApi(request);
    const cases: [string, Parameters<OrderApi['vo']>[1], string[]][] = [
      ['LHB 6', {}, ['12x']],
      ['LHB 12', { lines: [[TR.KGH, 12]] }, ['12x']],
      ['LHB 18', { lines: [[TR.KGH, 18]] }, ['18x']],
      ['Ergo PS2, 10', { lhb: null, group: 'PS2', therapy: 'ergotherapy', lines: [[TR.MFBE, 10]], icdLike: '96530503-1' }, ['12x']],
      ['Physio WS, 6', { lhb: null, group: 'WS', icdLike: '96530506-1' }, ['6x']],
      ['two Heilmittel 6 + 12 (LHB)', { lines: [[TR.KGH, 6], [TR.MTH, 12]] }, ['12x', '12x']],
    ];
    const out: string[] = []; const bad: string[] = [];
    try {
      for (const [label, o, want] of cases) {
        const vo = await api.vo(label, o);
        const f = readForm(await api.preview('follow_up', 'ER', [vo.id]));
        out.push(`${label}: Heilmittel ${f.currentCounts.join(' / ')}`);
        if (JSON.stringify(f.currentCounts.map((c) => c.match(/^\d+x/)?.[0])) !== JSON.stringify(want)) bad.push(`${label}: ${f.currentCounts.join(' / ')} ≠ ${want.join(' / ')}`);
      }
      // A declined VO prints its current count.
      const d = await api.vo('LHB 6, declined', {});
      expect((await api.decline([d.id], 'QA #4044 AC1')).status).toBe(200);
      const f = readForm(await api.preview('follow_up', 'ER', [d.id]));
      out.push(`LHB 6 declined: Heilmittel ${f.currentCounts.join(' / ')}`);
      if (f.currentCounts[0]?.match(/^\d+x/)?.[0] !== '6x') bad.push('declined: should print 6x');
      const b = await api.vo('Blanko', { lhb: null, blanko: true, lines: [[TR.KGBV, 6]], icdLike: '96530509-1' });
      const fb = readForm(await api.preview('follow_up', 'ER', [b.id]));
      out.push(`Blanko: ${fb.text.replace(/\s+/g, ' ').match(/FT3642T[^|]{0,80}/)?.[0] ?? ''} counts ${fb.currentCounts.join('/') || 'none'}`);
      if (fb.currentCounts.length) bad.push('Blanko: no count, as today');
    } finally { console.log(out.map((l) => `  ${l}`).join('\n')); await api.cleanup(); }
    expect(bad).toEqual([]);
  });

  test('#4045 AC1/AC2/AC4/AC6/AC7/AC8 — status on download, mark with reason, chain coverage, undo, roles', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@Security', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(600_000);
    const api = new OrderApi(request);
    const st = async (id: number) => (await api.row(id))?.increaseStatus ?? null;
    try {
      const below = await api.vo('below'); const at = await api.vo('at', { lines: [[TR.KGH, 12]] });
      const none = await api.vo('no target', { lhb: null, group: null, icdLike: '96530508-1' }); const pkv = await api.vo('PKV', { ins: 'private', lhb: null, icdLike: '96530510-1' });
      expect([await st(below.id), await st(at.id)], 'AC1 row 1: nothing downloaded → empty').toEqual([null, null]);
      await api.preview('order', 'ER', [below.id, at.id]);
      expect(await st(below.id), 'AC2: a preview alone sets nothing').toBe(null);
      const s = await api.stamp([below.id, at.id, none.id, pkv.id]);
      console.log(`  stamp (Download PDF): ${s.status} ${JSON.stringify(s.body?.statuses ?? s.body)}`);
      expect([await st(below.id), await st(at.id), await st(none.id), await st(pkv.id)], 'AC1/AC2: requested / not needed / empty / empty, each on its own').toEqual(['requested', 'not_needed', null, null]);

      // AC4: a reason is required; the mark + its change-log entry.
      const empty = await api.decline([below.id], '   ');
      console.log(`  decline with an empty reason → ${empty.status}`);
      if (empty.status < 400) {
        const l = (await api.logs(below.id)).find((x: any) => x.type === 'increase_declined');
        console.log(`  OBSERVATION: the API accepts a blank reason (${empty.status}); stored entry ${JSON.stringify({ value: l?.newValue ?? l?.value ?? l?.message ?? null })}. The dialog's disabled "Bestätigen" is the only guard (checked on screen).`);
        expect((await api.allow([below.id])).status).toBe(200); // undo it so the real mark below starts clean
      }
      const d = await api.decline([below.id], 'QA #4045 AC4 Arzt lehnt ab');
      expect([d.status, d.body?.prescriptionCount]).toEqual([200, 1]);
      expect(await st(below.id)).toBe('declined');
      const log = (await api.logs(below.id)).filter((l: any) => l.type === 'increase_declined').find((l: any) => /Arzt lehnt ab/.test(JSON.stringify(l)));
      console.log(`  change log: ${log?.type} "${log?.newValue ?? log?.value ?? log?.message}" by ${log?.user?.fullName ?? log?.createdBy?.fullName ?? '?'} at ${log?.createdAt}`);
      expect(JSON.stringify(log ?? {})).toContain('QA #4045 AC4 Arzt lehnt ab');
      // AC2 row 5: a download keeps "declined".
      await api.stamp([below.id]);
      expect(await st(below.id), 'AC2: a declined VO stays declined on download').toBe('declined');

      // AC6: mark B, then link C as B's follow-up (VO form "Vorgänger-VO") → C declined, no target on its forms.
      const A = await api.vo('chain A'); const B = await api.vo('chain B', { parent: A.id });
      expect((await api.decline([B.id], 'QA #4045 AC6')).status).toBe(200);
      const C = await api.vo('chain C', { parent: B.id });
      const fc = readForm(await api.preview('order', 'ER', [C.id]));
      console.log(`  chain: A ${await st(A.id)}, B ${await st(B.id)}, C ${await st(C.id)}; C's first form Änderung ${fc.changeCounts.join('/') || 'empty'}`);
      expect(await st(C.id), 'AC6: the later VO is covered').toBe('declined');
      expect(fc.changeCounts, 'AC6: no target count on its form').toEqual([]);
      await api.stamp([A.id]);
      expect(await st(A.id), 'AC6: the mark does not reach earlier VOs').toBe('requested');
      // AC7: undo from the COVERED VO C clears the chain from the marked VO on.
      const u = await api.allow([C.id]);
      console.log(`  undo from C: ${u.status} ${JSON.stringify(u.body)}; B ${await st(B.id)}, C ${await st(C.id)}`);
      expect([await st(B.id), await st(C.id)]).toEqual([null, null]);
      const cleared = (await api.logs(B.id)).some((l: any) => l.type === 'increase_decline_cleared');
      expect(cleared, 'AC7: the change log records the undo').toBe(true);
      expect(readForm(await api.preview('order', 'ER', [C.id])).changeCounts[0], 'AC7: forms show the target again').toMatch(/^12x/);

      // AC8: a therapist cannot mark or undo.
      const ther = new OrderApi(request, STAGING_CREDENTIALS.therapist);
      const td = await ther.decline([A.id], 'x'); const ta = await ther.allow([A.id]);
      console.log(`  therapist: decline ${td.status}, undo ${ta.status}`);
      expect([td.status, ta.status]).toEqual([403, 403]);
      // Observation: the stamp is ROLE_USER — what does a therapist's stamp do to a VO?
      const fresh = await api.vo('therapist stamp probe');
      const ts = await ther.stamp([fresh.id]);
      console.log(`  OBSERVATION therapist stamp on ${fresh.prescriptionId}: ${ts.status} → status now ${await st(fresh.id)}`);
    } finally { await api.cleanup(); }
  });

  test('#4046 AC1/AC2/AC3/AC4 — "Erhöhung nicht umgesetzt": create, edit, restore; one entry per chain; label count = list', {
    tag: ['@SuperAdmin', '@TargetCount4042', '@Mutating'],
  }, async ({ request }) => {
    test.setTimeout(700_000);
    const api = new OrderApi(request);
    const inView = async () => (await api.rows(true)).map((r: any) => `${r.prescriptionId}:${r.desiredCount}`);
    const has_ = (v: string[], vo: { prescriptionId: string }) => v.some((x) => x.startsWith(`${vo.prescriptionId}:`));
    try {
      const before = await api.viewCount();
      // Create: B linked after A with 6 → entry, desired 12; C after B with 6 → C (B leaves); D after C with 12 → none.
      const A = await api.vo('A'); const B = await api.vo('B', { parent: A.id });
      let v = await inView();
      console.log(`  after B (6) linked to A: view ${v.join(', ')}`);
      expect(v).toContain(`${B.prescriptionId}:12`);
      expect(await api.viewCount(), 'AC3: the label count follows the list').toBe(before + 1);
      const C = await api.vo('C', { parent: B.id });
      v = await inView();
      expect([has_(v, B), has_(v, C)], 'AC4 row 2: the newest arrival holds the entry').toEqual([false, true]);
      await api.vo('D at target', { parent: C.id, lines: [[TR.KGH, 12]] });
      v = await inView();
      expect(has_(v, C), 'AC4 row 3: a later VO at the target ends the entry').toBe(false);
      // AC2 rows: at target / PS2 below / WS at / PKV / Blanko / declined chain.
      const rows: [string, Parameters<OrderApi['vo']>[1], boolean][] = [
        ['LHB 12', { lines: [[TR.KGH, 12]] }, false],
        ['Ergo PS2 10', { lhb: null, group: 'PS2', therapy: 'ergotherapy', lines: [[TR.MFBE, 10]], icdLike: '96530503-1' }, true],
        ['Physio WS 6', { lhb: null, group: 'WS', icdLike: '96530506-1' }, false],
        ['PKV', { ins: 'private', lhb: null, icdLike: '96530510-1' }, false],
        ['Blanko', { lhb: null, blanko: true, lines: [[TR.KGBV, 6]], icdLike: '96530509-1' }, false],
      ];
      for (const [label, o, want] of rows) {
        const P = await api.vo(`${label} parent`, o); const K = await api.vo(`${label} child`, { ...o, parent: P.id });
        const got = has_(await inView(), K);
        console.log(`  AC2 ${label}: entry ${got}`);
        expect(got, `AC2 ${label}`).toBe(want);
      }
      const M = await api.vo('marked parent'); expect((await api.decline([M.id], 'QA #4046')).status).toBe(200);
      const MK = await api.vo('child of marked', { parent: M.id });
      expect(has_(await inView(), MK), 'AC2 last row / AC4 last row: an earlier mark → no entry').toBe(false);
      // AC4 row 4: marking the listed VO removes its entry.
      const E1 = await api.vo('E1'); const E2 = await api.vo('E2', { parent: E1.id });
      expect(has_(await inView(), E2)).toBe(true);
      expect((await api.decline([E2.id], 'QA #4046 AC4')).status).toBe(200);
      expect(has_(await inView(), E2), 'AC4 row 4').toBe(false);
      // AC1 edit: an existing VO saved with a previous VO.
      const F1 = await api.vo('F1'); const F2 = await api.vo('F2 unlinked');
      expect(has_(await inView(), F2)).toBe(false);
      const e = await api.send('PATCH', `/prescriptions/${F2.id}`, { parentPrescriptionId: F1.id }, 'application/merge-patch+json');
      expect(e.status, JSON.stringify(e.body).slice(0, 200)).toBe(200);
      expect(has_(await inView(), F2), 'AC1 edit: linking on save adds the entry').toBe(true);
      // AC1 restore: delete the linked VO, it leaves; restore it keeping its link → back.
      expect((await api.send('PATCH', `/prescriptions/${F2.id}/delete`, { reason: 'other', note: 'QA #4046 restore case', parentChoice: 'unchanged' }, 'application/merge-patch+json')).status).toBe(200);
      expect(has_(await inView(), F2), 'a deleted VO is listed nowhere').toBe(false);
      const rs = await api.send('PATCH', `/prescriptions/${F2.id}/restore`, { parentChoice: 'keep' }, 'application/merge-patch+json');
      console.log(`  restore F2: ${rs.status}`);
      expect(rs.status).toBe(200);
      expect(has_(await inView(), F2), 'AC1 restore: the entry comes back').toBe(true);
      // The plain parent PATCH (not a link through the VO form) writes no entry — by design (PR #4214).
      const G1 = await api.vo('G1'); const G2 = await api.vo('G2');
      await api.send('PATCH', `/prescriptions/${G1.id}`, { followupPrescription: `/prescriptions/${G2.id}` }, 'application/merge-patch+json');
      console.log(`  plain followupPrescription PATCH: G2 in view = ${has_(await inView(), G2)} (no entry by design)`);
      const list = (await api.rows(true)).length;
      expect(await api.viewCount(), 'AC3: the label count equals the list').toBe(list);
    } finally { await api.cleanup(); }
  });
});
