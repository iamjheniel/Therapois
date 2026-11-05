import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'child_process';
import { signedInReadOnly, servedAppJs, bundleHas } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4303 (fix 779bce178): the app and API scrubbers replace any `otpauth://` URI with
 * `[REDACTED:otpauth]` and any e-mail (plain or `%40`) with `[REDACTED:email]`; staging:
 * tests/Staging/SuperAdmin/sa_sentry_scrub_otpauth_email_4303.spec.ts (real 2FA set-up on a throw-away user).
 *
 * READ-ONLY: no user is created and no two-factor set-up is started (both are writes). The app scrubber is driven
 * with a MADE-UP e-mail and `otpauth://` link thrown inside the signed-in production app; every Sentry envelope is
 * read and answered 200 in the browser, so nothing reaches production Sentry. The API scrubber is read in the build
 * production runs (via `gh`; skipped without it). AC1's no-app message is tablet behaviour (the PM's emulator run);
 * AC3/AC4 were the developer's production steps (comment of 3 Nov: issue gone, 2FA was off on that account).
 */
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;
const EMAIL = 'qa4303.probe@example.invalid';
const SECRET = 'JBSWY3DPEHPK3PXPQA4303FAKE';
const URI = `otpauth://totp/Flow:${encodeURIComponent(EMAIL)}?secret=${SECRET}&issuer=Flow`;

test.describe('PRODUCTION #4303 otpauth URIs and e-mails are scrubbed before Sentry (read-only)', () => {
  let rq: APIRequestContext;
  test.beforeAll(async () => { rq = await pwRequest.newContext(); });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC2 (served app) — both markers and the no-app message ship', {
    tag: ['@SuperAdmin', '@SentryScrub4303', '@ReadOnly', '@Security'],
  }, async () => {
    test.setTimeout(300_000);
    const { js } = await servedAppJs(rq);
    const found = { otpauth: js.split('[REDACTED:otpauth]').length - 1, email: js.split('[REDACTED:email]').length - 1, noApp: bundleHas(js, 'keine Authenticator-App installiert') };
    console.log(`  [REDACTED:otpauth] ×${found.otpauth}, [REDACTED:email] ×${found.email}, no-app message shipped ${found.noApp}`);
    expect(found.otpauth).toBeGreaterThan(0);
    expect(found.email).toBeGreaterThan(0);
    expect(found.noApp).toBe(true);
  });

  test('AC2 (app) — an error and a breadcrumb carrying an e-mail, its %40 form and an otpauth link arrive redacted', {
    tag: ['@SuperAdmin', '@SentryScrub4303', '@ReadOnly', '@Security'],
  }, async ({ browser }) => {
    test.setTimeout(300_000);
    const bodies: string[] = [];
    const { ctx, page } = await signedInReadOnly(browser, rq, { setup: async (c) => {
      await c.route(ENVELOPE, (r) => { const d = r.request().postData(); if (d) bodies.push(d); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
    } });
    try {
      await page.waitForTimeout(3_000);
      await page.evaluate(({ email, uri }) => {
        console.error(`QA4303 crumb ${email} ${email.replace('@', '%40')} ${uri}`);
        setTimeout(() => { throw new Error(`QA4303 probe: Could not open URL '${uri}' for ${email}`); }, 50);
      }, { email: EMAIL, uri: URI });
      await expect.poll(() => bodies.some((b) => b.includes('QA4303 probe')), { timeout: 30_000, message: 'the probe reached the Sentry client' }).toBe(true);
      const all = bodies.join('\n');
      for (const l of all.split('\n').filter((x) => /QA4303 (probe|crumb)/.test(x))) for (const m of l.match(/QA4303 (probe|crumb)[^"\\]*/g) ?? []) console.log(`    ${m}`);
      expect(all).toContain('[REDACTED:otpauth]');
      expect(all).toContain('[REDACTED:email]');
      expect(all.includes(EMAIL), 'the raw e-mail').toBe(false);
      expect(all.includes(EMAIL.replace('@', '%40')), 'the URL-encoded e-mail').toBe(false);
      expect(/otpauth:\/\//.test(all), 'any otpauth:// URI').toBe(false);
      expect(all.includes(SECRET), 'the made-up secret').toBe(false);
    } finally { await page.goto('about:blank').catch(() => {}); await ctx.close(); }
  });

  test('AC2 (API) — the deployed API scrubber has both patterns, otpauth first', {
    tag: ['@SuperAdmin', '@SentryScrub4303', '@ReadOnly', '@Security'],
  }, () => {
    const gh = (a: string[]) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
    try { gh(['auth', 'status']); } catch { test.skip(true, 'gh is not authenticated'); }
    const sha = JSON.parse(gh(['run', 'list', '-R', 'therapios/monorepo', '--workflow', 'deploy-live.yml', '--status', 'success', '--limit', '1', '--json', 'headSha']))[0].headSha;
    expect(['ahead', 'identical']).toContain(JSON.parse(gh(['api', `repos/therapios/monorepo/compare/779bce178...${sha}`])).status);
    const src = Buffer.from(JSON.parse(gh(['api', `repos/therapios/monorepo/contents/api/src/Regex/PhiPatterns.php?ref=${sha}`])).content, 'base64').toString('utf8');
    const iOtp = src.indexOf("preg_replace(self::PATTERN_OTPAUTH, '[REDACTED:otpauth]'"); const iMail = src.indexOf("preg_replace(self::PATTERN_EMAIL, '[REDACTED:email]'");
    console.log(`  deployed ${sha.slice(0, 10)}: otpauth replace at ${iOtp}, e-mail replace at ${iMail}`);
    expect(iOtp).toBeGreaterThan(0);
    expect(iMail).toBeGreaterThan(iOtp);
    expect(src).toMatch(/PATTERN_EMAIL = '\/\[A-Za-z0-9\._%\+-\]\+\(\?:@\|%40\)/);
  });
});
