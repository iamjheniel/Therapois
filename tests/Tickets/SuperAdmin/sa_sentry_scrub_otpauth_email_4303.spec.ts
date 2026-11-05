import { test, expect, type Request } from '../../fixtures/session';
import { API_BASE, STAGING_CREDENTIALS, seedRefreshToken } from '../../../Pages/util/api-token';

/**
 * RC 3.17 #4303 (Sentry THERAPIOS-REACT-NATIVE-5Z, fix 779bce178) — on a tablet with no authenticator app,
 * "In der Authenticator-App öffnen" failed unhandled and Sentry received the full `otpauth://` URI: the
 * account's TOTP secret and e-mail in clear. The app (`piiScrubbing.ts`) and API (`PhiPatterns.php`)
 * scrubbers now replace any `otpauth://` URI with `[REDACTED:otpauth]` and any e-mail (plain or `%40`) with
 * `[REDACTED:email]`.
 *
 * WEB HALF ONLY. AC1's no-app message is Android behaviour (the web opens the link without an error) and
 * the PM drove it on the tablet; AC3/AC4 are production steps; the API scrubber's output lives in Sentry.
 * What this file reads is the Sentry ENVELOPES the browser itself sends (the web and the tablet share the
 * scrubber): during a real two-factor set-up of a throw-away therapist (created here, never confirmed, then
 * deleted), and for an error / breadcrumb carrying a synthetic e-mail and `otpauth://` link.
 */
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;
const PASSWORD = 'Qa4303!Scrub-Otpauth-2026';

test.describe('#4303 the app scrubs otpauth URIs and e-mail addresses before Sentry', () => {
  test('AC2 (app half) / AC1 (web) — 2FA set-up sends no secret; an error with an e-mail and an otpauth link arrives redacted', {
    tag: ['@SuperAdmin', '@SentryScrub4303', '@Mutating'],
  }, async ({ browser, request }) => {
    test.setTimeout(600_000);
    const sa = (await (await request.post(`${API_BASE}/auth`, { data: { username: STAGING_CREDENTIALS.superadmin.email, password: STAGING_CREDENTIALS.superadmin.password } })).json()).token;
    const email = `qa4303.${Date.now()}@test.therapios.de`;
    const created = await request.post(`${API_BASE}/users`, {
      headers: { Authorization: `Bearer ${sa}`, 'Content-Type': 'application/ld+json', Accept: 'application/ld+json' },
      data: { email, firstName: 'QA', lastName: `Scrub ${Date.now() % 100000}`, roles: ['ROLE_THERAPIST'], plainPassword: PASSWORD, active: true, isTestAccount: true },
    });
    expect(created.status()).toBe(201);
    const userId = (await created.json()).id;
    console.log(`  created throw-away therapist ${userId}`);
    const ctx = await browser.newContext({ baseURL: 'https://staging.therapios.de', viewport: { width: 1440, height: 900 }, storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    const raw: string[] = []; const bodies: string[] = [];
    ctx.on('request', (q: Request) => { if (ENVELOPE.test(q.url())) { const d = q.postData(); if (d) { raw.push(d); bodies.push(d); } } });
    try {
      // The served bundle carries both markers (the scrubber is shipped).
      // Seed the token ONCE (single-use refresh token); a fresh context's first /profile load routes to the
      // board before the app knows the user, so /profile is loaded a second time (#4121's trap).
      const login = await (await request.post(`${API_BASE}/auth`, { data: { username: email, password: PASSWORD } })).json();
      await seedRefreshToken(page, login.refresh_token, { once: true });
      await page.goto('/profile', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(8_000);
      await page.goto('/profile', { waitUntil: 'domcontentloaded' });
      await page.getByText('Zwei-Faktor-Authentifizierung').first().waitFor({ timeout: 120_000 });
      const scripts = await page.evaluate(() => [...document.scripts].map((s) => s.src).filter((s) => /entry-.*\.js/.test(s)));
      const bundle = (await Promise.all(scripts.map(async (s) => (await request.get(s)).text()))).join('\n');
      const markers = { otpauth: (bundle.match(/REDACTED:otpauth/g) ?? []).length, email: (bundle.match(/REDACTED:email/g) ?? []).length };
      console.log(`  bundle ${scripts.map((s) => s.split('/').pop()).join(', ')}: [REDACTED:otpauth] ×${markers.otpauth}, [REDACTED:email] ×${markers.email}`);
      expect(markers.otpauth).toBeGreaterThan(0);
      expect(markers.email).toBeGreaterThan(0);

      // A real set-up: "Einrichten" shows the key and the otpauth link; press the link, then cancel.
      await page.waitForTimeout(4_000);
      let secret = '';
      for (let i = 0; i < 3 && !secret; i++) {
        await page.locator('text="Einrichten" >> visible=true').last().click({ timeout: 30_000 });
        secret = await page.getByTestId('two-factor-secret').innerText({ timeout: 10_000 }).then((t) => t.trim()).catch(() => '');
      }
      expect(secret, 'the set-up view shows the key').toMatch(/^[A-Z2-7]{16,}$/);
      const popup = ctx.waitForEvent('page', { timeout: 8_000 }).catch(() => null);
      await page.getByText('In der Authenticator-App öffnen').filter({ visible: true }).first().click({ timeout: 15_000 });
      const pop = await popup; if (pop) { console.log(`  the link opened ${pop.url().slice(0, 30)}…`); await pop.close().catch(() => {}); }
      await page.waitForTimeout(3_000);
      const msg = await page.getByText(/keine Authenticator-App installiert/).filter({ visible: true }).count();
      const errors = await page.getByTestId('two-factor-error').count();
      console.log(`  after the link (web): no-app message ${msg}, error box ${errors}`);
      expect(errors, 'no error on the web').toBe(0);
      await page.locator('text="Abbrechen" >> visible=true').last().click({ timeout: 15_000 }).catch(() => {});

      // Synthetic carriers through the app's own Sentry client: a breadcrumb from a console error, then an
      // unhandled error. The secret is made up; the address is the throw-away account's.
      const fake = 'JBSWY3DPEHPK3PXPQA4303FAKE';
      const uri = `otpauth://totp/Flow:${encodeURIComponent(email)}?secret=${fake}&issuer=Flow`;
      await page.evaluate(({ email, uri }) => {
        console.error(`QA4303 crumb ${email} ${email.replace('@', '%40')} ${uri}`);
        setTimeout(() => { throw new Error(`QA4303 probe: Could not open URL '${uri}' for ${email}`); }, 50);
      }, { email, uri });
      await page.waitForTimeout(20_000);

      const all = bodies.join('\n');
      const events = bodies.flatMap((b) => b.split('\n')).filter((l) => /QA4303 probe/.test(l));
      console.log(`  envelopes ${bodies.length}; lines naming the probe ${events.length}`);
      for (const l of events) console.log(`    ${l.match(/QA4303 probe[^"\\]*/)?.[0]}`);
      expect(events.length, 'the probe error reached Sentry (so absence below means scrubbed, not unsent)').toBeGreaterThan(0);
      expect(all, '[REDACTED:otpauth] in what was sent').toContain('[REDACTED:otpauth]');
      expect(all, '[REDACTED:email] in what was sent').toContain('[REDACTED:email]');
      expect(all.includes(email), 'the raw e-mail').toBe(false);
      expect(all.includes(email.replace('@', '%40')), 'the URL-encoded e-mail').toBe(false);
      expect(/otpauth:\/\//.test(all), 'any otpauth:// URI').toBe(false);
      expect(all.includes(fake), 'the made-up secret').toBe(false);
      expect(all.includes(secret), 'the real set-up key').toBe(false);
      const crumb = all.includes('QA4303 crumb');
      console.log(`  breadcrumb sent: ${crumb}${crumb ? ` → "${all.match(/QA4303 crumb[^"\\]*/)?.[0]}"` : ''}`);
    } finally {
      await page.goto('about:blank').catch(() => {});
      await ctx.close();
      const r = await request.delete(`${API_BASE}/users/${userId}`, { headers: { Authorization: `Bearer ${sa}` } });
      console.log(`  cleanup: DELETE /users/${userId} → ${r.status()}`);
    }
  });
});
