import { test, expect } from '../../fixtures/session';
import { request as pwRequest, type APIRequestContext } from '@playwright/test';
import { PROD_APP, servedAppJs } from '../../../Pages/superadmin/sa.prod-readonly.page';

/**
 * PRODUCTION — RC 3.17 #4343 (fix 799e73d965 + 38c36e473e); staging: tests/Staging/SuperAdmin/sa_no_sentry_token_4343.spec.ts.
 * No Sentry organisation token (`sentryAuthToken` / `sntrys_…`) in the production web app or the newest production
 * over-the-air update.
 *
 * READ-ONLY: public files and the public update endpoint only, no sign-in, and NOTHING is sent to Sentry (the
 * staging AC2 probe raises an error on purpose — not done on production). AC7: no value is ever printed — counts only.
 * Runtime versions are the fingerprints the Deploy Live run logs ("Runtime version …" under the `eas update` step);
 * on 3 Nov 2026 production used the same two as staging. A new native build moves them: set OTA_RUNTIME_* then.
 */
const PROJECT = '49d17432-e815-4ce3-85d0-367d26b70abf';
const RUNTIME = {
  android: process.env.OTA_RUNTIME_ANDROID ?? '3cab229e3a0e5fdf4bec92825f15eaf28c0a01ad',
  ios: process.env.OTA_RUNTIME_IOS ?? 'dd2fc586169865d5a4771a8964cff3194d448fea',
};
const scan = (t: string) => ({ key: t.split('sentryAuthToken').length - 1, prefix: t.split('sntrys_').length - 1 });

function jsonParts(text: string): any[] {
  const out: any[] = [];
  for (const part of text.split(/\r?\n--[^\r\n]+/)) {
    const i = part.indexOf('{');
    if (i < 0) continue;
    try { out.push(JSON.parse(part.slice(i, part.lastIndexOf('}') + 1))); } catch { /* not a JSON part */ }
  }
  return out;
}

test.describe('PRODUCTION #4343 no Sentry access token in the web app or the app updates (read-only)', () => {
  let rq: APIRequestContext;
  test.beforeAll(async () => { rq = await pwRequest.newContext(); });
  test.afterAll(async () => { await rq?.dispose(); });

  test('AC1/AC6 (web) — no sentryAuthToken key and no sntrys_ value in any production web file; the DSN stays (AC2)', {
    tag: ['@SuperAdmin', '@NoSentryToken4343', '@ReadOnly', '@Security'],
  }, async () => {
    test.setTimeout(300_000);
    const html = await (await rq.get(`${PROD_APP}/`)).text();
    const { files } = await servedAppJs(rq);
    let dsn = 0;
    for (const f of files) {
      const text = await (await rq.get(new URL(f, PROD_APP).toString(), { timeout: 180_000 })).text();
      const s = scan(text);
      dsn += (text.match(/ingest\.de\.sentry\.io/g) ?? []).length;
      console.log(`  ${f.split('/').pop()}: ${text.length} chars, sentryAuthToken ×${s.key}, sntrys_ ×${s.prefix}`);
      expect(s, `${f}: no token`).toEqual({ key: 0, prefix: 0 });
    }
    expect(scan(html), 'the start page').toEqual({ key: 0, prefix: 0 });
    expect(files.length, 'page scripts and lazy chunks were scanned').toBeGreaterThan(3);
    expect(dsn, 'the public EU DSN is still in the web app').toBeGreaterThan(0);
  });

  for (const platform of ['android', 'ios'] as const) {
    test(`AC1/AC6 (update, ${platform}) — the newest production update's manifest and bundle carry no token`, {
      tag: ['@SuperAdmin', '@NoSentryToken4343', '@ReadOnly', '@Security'],
    }, async () => {
      test.setTimeout(300_000);
      const res = await rq.get(`https://u.expo.dev/${PROJECT}`, {
        headers: {
          'expo-protocol-version': '1', 'expo-platform': platform, 'expo-runtime-version': RUNTIME[platform],
          'expo-channel-name': 'production', accept: 'multipart/mixed,application/expo+json,application/json',
        },
      });
      test.skip(res.status() !== 200, `no update served for runtime ${RUNTIME[platform]} (HTTP ${res.status()}) — set OTA_RUNTIME_${platform.toUpperCase()}`);
      const raw = await res.text();
      const [manifest, ...rest] = jsonParts(raw);
      const extra = manifest?.extra?.expoClient?.extra ?? {};
      console.log(`  update ${manifest?.id} (${manifest?.createdAt}), expoClient.extra keys: ${Object.keys(extra).sort().join(', ')}`);
      expect(scan(raw), 'the manifest').toEqual({ key: 0, prefix: 0 });
      expect(Object.keys(extra)).not.toContain('sentryAuthToken');
      expect(manifest?.createdAt >= '2026-11-02', 'the update is one published with release 3.17').toBe(true);

      const headers = rest.find((o) => o.assetRequestHeaders)?.assetRequestHeaders?.[manifest.launchAsset.key] ?? {};
      const bundle = (await (await rq.get(manifest.launchAsset.url, { headers, timeout: 240_000 })).body()).toString('latin1');
      const s = scan(bundle);
      const dsn = (bundle.match(/ingest\.de\.sentry\.io/g) ?? []).length;
      console.log(`  bundle ${bundle.length} bytes, sentryAuthToken ×${s.key}, sntrys_ ×${s.prefix}, EU DSN host ×${dsn}`);
      expect(bundle.length, 'the bundle itself was downloaded, not an error page').toBeGreaterThan(1_000_000);
      expect(s, 'the bundle').toEqual({ key: 0, prefix: 0 });
      expect(dsn, 'the tablet still has an EU DSN to report to (AC2)').toBeGreaterThan(0);
    });
  }
});
