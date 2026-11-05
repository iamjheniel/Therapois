import { test, expect } from '../../fixtures/session';
import { PatientFormWarningsPage, NUMBERS, DUPLICATE_ROWS, BIRTH_DATE } from '../../../Pages/superadmin/sa.patient-form-warnings.page';
import { STAGING_CREDENTIALS } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3826 (PR #3912, merged into `release/3.16.0` 2026-10-02) — keep patient data out of request
 * URLs, so it never reaches the Apache access log, the ALB access log or a Sentry trace.
 *
 * The two patient-form lookups carried a name, a birth date and an insurance number in the QUERY STRING:
 * `GET /patients/duplicate-check?firstName=&lastName=&birthDate=&insuranceNumber=` and
 * `GET /patients/insurance-number-check?number=`. The fix makes both a `POST` with the data in the body,
 * logs `%U` (the path alone) in Apache, and drops query strings from Sentry span descriptions/data.
 *
 * READ-ONLY. Both lookups are reads even as POSTs (nothing is written), and the screen half types into
 * "Neuen Patienten anlegen" without ever pressing "Patient anlegen".
 *
 * What a client can and cannot see: the Apache and ALB logs are server-side, but both record exactly the
 * request line the browser sends — so "no patient value in ANY request URL the form sends" is the
 * client-observable form of AC1's first two surfaces. The Sentry half is observable directly: the browser
 * posts its envelopes to `*.ingest.de.sentry.io`, and their bodies are read here.
 *
 * AC2 ("both lookups still answer as before") is also `sa_patient_form_warnings.spec.ts`, whose whole
 * #3806/#3807 truth table now runs over the POSTs (its page object moved with this ticket).
 */

const LAST = 'Testmueller FT3807 R1'; // DUPLICATE_ROWS row 1 — an existing patient (99849), so the warning must show
const FIRST = 'Anna';
const NUMBER = NUMBERS.mainBsnr;     // a 9-digit GKV-shaped number that is a practice's BSNR → the BSNR warning
const DOB_TYPED = '01.02.1950';      // = BIRTH_DATE, the fixture patient's birth date

test.describe('#3826 patient data stays out of request URLs', () => {
  test('API — the old GETs are gone, the POSTs answer as before, and only admins may ask', {
    tag: ['@SuperAdmin', '@PatientLookupNoUrlPii', '@ReadOnly'],
  }, async ({ request }) => {
    const api = new PatientFormWarningsPage(request);
    await api.authenticate();
    // The GETs no longer answer — a fallback would have preserved the leak (the PR's stated decision).
    expect((await api.get(`/patients/insurance-number-check?number=${NUMBER}`)).status, 'old GET insurance-number-check').toBe(404);
    expect((await api.get(`/patients/duplicate-check?firstName=${FIRST}&lastName=${encodeURIComponent(LAST)}&lenient=1`)).status, 'old GET duplicate-check').toBe(404);

    // The POSTs give the answers the GETs gave (#3806's BSNR/LANR rows, #3807 row 1 and row 8).
    expect(await api.insuranceNumberCheck(NUMBERS.mainBsnr)).toBe('bsnr');
    expect(await api.insuranceNumberCheck(NUMBERS.additionalBsnr)).toBe('bsnr');
    expect(await api.insuranceNumberCheck(NUMBERS.lanr)).toBe('lanr');
    expect(await api.insuranceNumberCheck('A123456789')).toBeNull();
    for (const row of [DUPLICATE_ROWS[0], DUPLICATE_ROWS[3], DUPLICATE_ROWS[7]]) {
      const hit = (await api.duplicateCheck(row.first, row.last, BIRTH_DATE)).find((m) => m.patientId === row.patient);
      expect(hit?.matchType ?? null, `#3807 row ${row.row} (${row.label})`).toBe(row.expect);
    }
    // The answer keeps its `member` key even when empty — the app reads `member`, and a bare array would
    // have reported "no duplicates" forever (the PR's own finding).
    const none = await api.post('/patients/duplicate-check', { firstName: 'Zzqxw', lastName: 'Nobodyqx', lenient: true, birthDate: BIRTH_DATE });
    expect(none.status).toBe(200);
    expect(Array.isArray(none.body.member), 'empty answer still carries `member`').toBe(true);
    expect(none.body.member).toEqual([]);

    // Still ROLE_ADMIN — now enforced through a processor (#3529), so it is worth checking.
    const therapist = new PatientFormWarningsPage(request);
    await therapist.authenticate(STAGING_CREDENTIALS.therapist);
    expect((await therapist.post('/patients/duplicate-check', { firstName: FIRST, lastName: LAST, lenient: true })).status, 'therapist: duplicate-check').toBe(403);
    expect((await therapist.post('/patients/insurance-number-check', { number: NUMBER })).status, 'therapist: insurance-number-check').toBe(403);
  });

  test('Screen — typing a name, birth date and GKV number into "Neuen Patienten anlegen": both warnings show, no value in any URL, none in Sentry', {
    tag: ['@SuperAdmin', '@PatientLookupNoUrlPii', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    const urls: string[] = [];
    const lookups: { method: string; url: string; body: string }[] = [];
    const sentry: string[] = [];
    const writes: string[] = [];
    page.on('request', (r) => {
      const u = r.url();
      urls.push(u);
      if (u.includes('sentry.io')) { sentry.push(r.postData() ?? ''); return; }
      if (/\/patients\/(duplicate-check|insurance-number-check)/.test(u)) lookups.push({ method: r.method(), url: u, body: r.postData() ?? '' });
      else if (u.includes('api.staging') && r.method() !== 'GET' && !u.endsWith('/token/refresh')) writes.push(`${r.method()} ${u}`);
    });

    await page.goto('/patient-management/add', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Vorname').waitFor({ timeout: 120_000 });

    // Versicherungsart = GKV (the number check runs for GKV only), then the number.
    await page.getByText('Versicherungsart', { exact: true }).waitFor();
    const box = (await page.getByText('Versicherungsart', { exact: true }).boundingBox())!;
    await page.mouse.click(box.x + 400, box.y + 40);
    await page.getByText('GKV', { exact: true }).first().click({ timeout: 15_000 });
    await page.getByPlaceholder('Versichertennummer').fill(NUMBER);
    await expect(page.getByText('Diese Nummer ist die BSNR einer Praxis', { exact: false }).first(), '#3806 warning still shows').toBeVisible({ timeout: 60_000 });

    // Geburtsdatum: the calendar's pencil switches it to typing.
    const dob = (await page.getByText('Geburtsdatum *', { exact: true }).boundingBox())!;
    await page.mouse.click(dob.x + 330, dob.y + 26);
    const title = page.getByText('Datum auswählen', { exact: true });
    await title.waitFor({ timeout: 15_000 });
    const pencil = (await title.boundingBox())!;
    await page.mouse.click(pencil.x + 338, pencil.y + 18);
    // The picker's typing mode: a flat input labelled "Datum auswählen (DD.MM.YYYY)".
    await expect(page.getByText('Datum auswählen (DD.MM.YYYY)').first()).toBeVisible({ timeout: 10_000 });
    const label = (await page.getByText('Datum auswählen (DD.MM.YYYY)').first().boundingBox())!;
    await page.mouse.click(label.x + 100, label.y + 20);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(DOB_TYPED, { delay: 40 });
    await page.getByText('Speichern', { exact: true }).last().click({ timeout: 15_000 });
    await expect(title, 'the picker closed').toBeHidden({ timeout: 10_000 });
    console.log(`  Geburtsdatum shows: ${await page.evaluate(() => document.body.innerText.match(/\d{2}\.\d{2}\.\d{4}/)?.[0] ?? '(none)')}`);

    // The names: an existing patient, so the duplicate warning must still come up.
    await page.getByPlaceholder('Vorname').fill(FIRST);
    await page.getByPlaceholder('Nachname').fill(LAST);
    await expect(page.getByText('Möglicher doppelter Patient gefunden'), '#3807 warning still shows').toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('99849', { exact: true }).first()).toBeVisible();
    await page.getByTestId('modal').getByText('Abbrechen', { exact: true }).last().click({ timeout: 15_000 });

    // Leave the form, so the browser sends the transaction that holds the lookups' http.client spans.
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(15_000);

    // ── The lookups themselves: POST, values in the body only.
    const dup = lookups.filter((l) => l.url.includes('duplicate-check'));
    const num = lookups.filter((l) => l.url.includes('insurance-number-check'));
    console.log(`  lookups: ${lookups.map((l) => `${l.method} ${new URL(l.url).pathname}${new URL(l.url).search} ${l.body}`).join('\n           ')}`);
    expect(dup.length, 'the form ran the duplicate check').toBeGreaterThan(0);
    expect(num.length, 'the form ran the insurance-number check').toBeGreaterThan(0);
    for (const l of lookups) {
      expect(l.method, `${l.url}`).toBe('POST');
      expect(new URL(l.url).search, 'no query string').toBe('');
    }
    expect(dup.some((l) => l.body.includes(LAST)), 'the name travels in the body').toBe(true);
    expect(num.some((l) => l.body.includes(NUMBER)), 'the number travels in the body').toBe(true);

    // ── AC1, first two surfaces: what Apache and the ALB log is the request line, i.e. the URL.
    const values = [LAST, encodeURIComponent(LAST), LAST.replace(/ /g, '+'), 'Testmueller', NUMBER, '1950-02-01', DOB_TYPED];
    const leaking = urls.filter((u) => values.some((v) => u.includes(v) || decodeURIComponent(u).includes(v)));
    console.log(`  ${urls.length} requests sent; URLs carrying a typed value: ${leaking.length}`);
    expect(leaking, 'no request URL carries a typed value').toEqual([]);

    // ── AC1, Sentry: the envelopes' bodies.
    const tx = sentry.filter((s) => s.includes('"type":"transaction"'));
    const withLookupSpan = tx.filter((s) => /patients\/(duplicate-check|insurance-number-check)/.test(s));
    const sentryLeaks = sentry.filter((s) => values.some((v) => s.includes(v)));
    console.log(`  Sentry: ${sentry.length} envelopes, ${tx.length} transactions, ${withLookupSpan.length} carrying a lookup span; leaking ${sentryLeaks.length}`);
    expect(sentryLeaks.map((s) => s.slice(0, 300)), 'no Sentry envelope carries a typed value').toEqual([]);
    for (const s of withLookupSpan) {
      const shown = [...s.matchAll(/"description":"([^"]*patients\/(?:duplicate-check|insurance-number-check)[^"]*)"/g)].map((m) => m[1]);
      console.log(`  lookup span as Sentry receives it: ${[...new Set(shown)].join(' | ')}`);
    }
    if (!withLookupSpan.length) console.log('  (no transaction carried a lookup span in this run — staging samples traces, so the Sentry half is only as strong as the sample)');

    expect(writes, 'nothing was written').toEqual([]);
  });
});
