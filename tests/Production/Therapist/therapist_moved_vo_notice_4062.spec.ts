import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';

/**
 * PRODUCTION — RC 3.17 #4062 (commit 16af3deca); staging: tests/Staging/Therapist/therapist_moved_vo_notice_4062.spec.ts
 * (case A, case B and AC3 driven live by moving VOs between therapists).
 *
 * STRICTLY READ-ONLY. Reproducing the ticket needs a VO given to another therapist while the board is open — a
 * write — and production holds no fitting practice appointment for the suite's own therapist (Jhenqa Test, user
 * 198: one booked block without a VO, one cancelled). So production is checked on the served app: the save's
 * refusal handler re-reads the patient's board rows and, when the board no longer holds the VO, closes the dialog,
 * shows `therapist_board.praxis.vo_not_on_board` ("Die Verordnung zu diesem Termin steht nicht auf Ihrem Board.")
 * and reloads the board; every other refusal keeps the dialog and its red message (AC3).
 */

const NOTICE = 'Die Verordnung zu diesem Termin steht nicht auf Ihrem Board.';

test.describe('PRODUCTION #4062 a VO moved away shows the German notice (served app, read-only)', () => {
  let rq: APIRequestContext;
  test.beforeAll(async () => { rq = await pwRequest.newContext(); });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC2 — the refused save resolves to the notice when the board no longer holds the VO', {
    tag: ['@Therapist', '@MovedVoNotice4062', '@ReadOnly'],
  }, async () => {
    const html = await (await rq.get('https://app.therapios.de/')).text();
    let js = '';
    for (const m of html.matchAll(/src="([^"]+\.js)"/g)) js += await (await rq.get(new URL(m[1], 'https://app.therapios.de').toString(), { timeout: 180_000 })).text();
    const notice = js.includes(`vo_not_on_board:"${NOTICE}"`);
    // The refusal handler: re-read the patient, and only when the board no longer holds the VO close the dialog,
    // show the notice and reload — `resolveRefusal` is handed to the save hook.
    const handler = /refreshBoardPatients\)\([^;]*\),!\(0,\w+\.boardHoldsPrescription\)\([^)]*\)&&\(\w+\(\),\w+\(\w+\('therapist_board\.praxis\.vo_not_on_board'\),'error'\),\w+\(\),!0\)/.test(js);
    const wired = /resolveRefusal:\w+/.test(js);
    console.log(`  notice text shipped: ${notice}; refusal handler (re-read, board check, close + notice + reload): ${handler}; handed to the save hook: ${wired}`);
    expect(notice, 'the German notice ships').toBe(true);
    expect(handler, 'the refusal resolves to the notice only when the VO left the board').toBe(true);
    expect(wired, 'the save hook uses it').toBe(true);
  });
});
