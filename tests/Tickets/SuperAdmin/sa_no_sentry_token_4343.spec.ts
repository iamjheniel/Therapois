import { test, expect } from '../../fixtures/session';

/**
 * RC 3.17 #4343 (fix 799e73d965, "stop shipping the Sentry auth token in the app config") — `extra` in
 * app.config.ts is public: expo-constants copies it into the web bundle and into every over-the-air update
 * manifest, so `extra.sentryAuthToken` put the Sentry organisation token (`sntrys_…`) in front of anyone.
 *
 * AC7: NEVER print, log or attach a value. Every check below counts occurrences of the key / the `sntrys_`
 * prefix and reports numbers only; files are held in memory and dropped.
 *
 * Covers AC1 and AC2 on STAGING. Production is the developer's step (Testing Guidance), and AC3–AC6
 * (revocation, the new token in the GitHub secret / EAS, uploads working again, the final comment) live in
 * Sentry, GitHub and EAS, none of which a client can read.
 */
const WEB = 'https://staging.therapios.de';
const PROJECT = '49d17432-e815-4ce3-85d0-367d26b70abf';
// The fingerprint runtime versions of the current staging builds, as the staging deploy logs them
// ("Runtime version …" under "Published!"). A new native build moves them; set the env vars then.
const RUNTIME = {
  android: process.env.OTA_RUNTIME_ANDROID ?? '3cab229e3a0e5fdf4bec92825f15eaf28c0a01ad',
  ios: process.env.OTA_RUNTIME_IOS ?? 'dd2fc586169865d5a4771a8964cff3194d448fea',
};
const ENVELOPE = /ingest\.[^/]*sentry\.io\/api\/\d+\/envelope/;

function scan(text: string) {
  return { key: text.split('sentryAuthToken').length - 1, prefix: text.split('sntrys_').length - 1 };
}

/** The JSON objects of a multipart/mixed update response, in order (manifest first, then extensions). */
function jsonParts(text: string): any[] {
  const out: any[] = [];
  for (const part of text.split(/\r?\n--[^\r\n]+/)) {
    const i = part.indexOf('{');
    if (i < 0) continue;
    try { out.push(JSON.parse(part.slice(i, part.lastIndexOf('}') + 1))); } catch { /* not a JSON part */ }
  }
  return out;
}

test.describe('#4343 no Sentry access token in the web app or the app updates', () => {
  test.describe.configure({ mode: 'serial' });

  test('AC1 (web) — no sentryAuthToken key and no sntrys_ value in any web file; the DSN stays', {
    tag: ['@SuperAdmin', '@NoSentryToken4343', '@ReadOnly', '@Security'],
  }, async ({ request }) => {
    test.setTimeout(240_000);
    const html = await (await request.get(`${WEB}/`)).text();
    const page = [...html.matchAll(/src="([^"]+\.js)"/g)].map((m) => m[1]);
    const entry = page.find((s) => /\/entry-/.test(s));
    expect(entry, 'the page loads an entry- script').toBeTruthy();
    const entryText = await (await request.get(`${WEB}${entry}`)).text();
    const lazy = [...new Set([...entryText.matchAll(/"(\/_expo\/static\/js\/web\/[^"]+\.js)"/g)].map((m) => m[1]))];
    const files = [...new Set([...page, ...lazy])];
    let dsn = 0;
    for (const f of files) {
      const text = f === entry ? entryText : await (await request.get(`${WEB}${f}`)).text();
      const s = scan(text);
      dsn += (text.match(/ingest\.de\.sentry\.io/g) ?? []).length;
      console.log(`  ${f.split('/').pop()}: ${text.length} chars, sentryAuthToken ×${s.key}, sntrys_ ×${s.prefix}`);
      expect(s, `${f}: no token`).toEqual({ key: 0, prefix: 0 });
    }
    expect(scan(html)).toEqual({ key: 0, prefix: 0 });
    expect(files.length, 'page scripts and lazy chunks were scanned').toBeGreaterThan(3);
    expect(dsn, 'the public EU DSN is still in the web app').toBeGreaterThan(0);
  });

  for (const platform of ['android', 'ios'] as const) {
    test(`AC1 (update, ${platform}) — the newest staging update's manifest and bundle carry no token`, {
      tag: ['@SuperAdmin', '@NoSentryToken4343', '@ReadOnly', '@Security'],
    }, async ({ request }) => {
      test.setTimeout(300_000);
      const res = await request.get(`https://u.expo.dev/${PROJECT}`, {
        headers: {
          'expo-protocol-version': '1', 'expo-platform': platform, 'expo-runtime-version': RUNTIME[platform],
          'expo-channel-name': 'staging', accept: 'multipart/mixed,application/expo+json,application/json',
        },
      });
      test.skip(res.status() !== 200, `no update served for runtime ${RUNTIME[platform]} (HTTP ${res.status()}) — set OTA_RUNTIME_${platform.toUpperCase()} to the current one`);
      const raw = await res.text();
      const [manifest, ...rest] = jsonParts(raw);
      const extra = manifest?.extra?.expoClient?.extra ?? {};
      console.log(`  update ${manifest?.id} (${manifest?.createdAt}), expoClient.extra keys: ${Object.keys(extra).sort().join(', ')}`);
      expect(scan(raw), 'the manifest').toEqual({ key: 0, prefix: 0 });
      expect(Object.keys(extra)).not.toContain('sentryAuthToken');

      // The launch asset is the JS bundle the tablet runs; EAS wants the per-asset header from the extensions part.
      const headers = rest.find((o) => o.assetRequestHeaders)?.assetRequestHeaders?.[manifest.launchAsset.key] ?? {};
      const bundle = (await (await request.get(manifest.launchAsset.url, { headers, timeout: 240_000 })).body()).toString('latin1');
      const s = scan(bundle);
      const dsn = (bundle.match(/ingest\.de\.sentry\.io/g) ?? []).length;
      console.log(`  bundle ${bundle.length} bytes, sentryAuthToken ×${s.key}, sntrys_ ×${s.prefix}, EU DSN host ×${dsn}`);
      expect(bundle.length, 'the bundle itself was downloaded, not an error page').toBeGreaterThan(1_000_000);
      expect(s, 'the bundle').toEqual({ key: 0, prefix: 0 });
      // extra.sentryDsn is not in the update manifest, but resolveDsn() reads EXPO_PUBLIC_SENTRY_DSN (inlined
      // at build time) first and falls back to a hard-coded EU DSN — either way the host is in the bundle.
      expect(dsn, 'the tablet still has an EU DSN to report to').toBeGreaterThan(0);
    });
  }

  test('AC2 (web) — an error raised in the web app still reaches Sentry', {
    tag: ['@SuperAdmin', '@NoSentryToken4343', '@ReadOnly'],
  }, async ({ page }) => {
    test.setTimeout(240_000);
    const probe: number[] = [];
    page.on('response', (r) => {
      if (ENVELOPE.test(r.url()) && (r.request().postData() ?? '').includes('QA4343 probe')) probe.push(r.status());
    });
    await page.goto(`${WEB}/dashboard`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Admin Board').first().waitFor({ timeout: 180_000 });
    await page.evaluate(() => { setTimeout(() => { throw new Error('QA4343 probe: web error after the token removal'); }, 50); });
    await expect.poll(() => probe, { timeout: 30_000 }).toContain(200);
    console.log(`  probe envelope answered ${probe.join(', ')} by Sentry`);
  });
});
