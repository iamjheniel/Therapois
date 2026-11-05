import { expect, type Browser, type BrowserContext, type Page, type APIRequestContext } from '@playwright/test';
import { seedRefreshToken } from '../util/api-token';

/**
 * Production read-only harness for UI specs. `signedInReadOnly()` opens a fresh browser context signed in as
 * the Super Admin and answers EVERY API request that is not a read itself (418, never reaching production):
 * allowed through are GET/HEAD/OPTIONS, `/auth`, `/token/refresh`, the body searches (`POST …/search`, reads
 * since #4070) and the compute-only POSTs the VO form fires on open. Anything blocked is recorded, so a test
 * can assert the page tried no write; a test may still add its own `page.route` to fake an answer.
 */
export const PROD_API = 'https://api.app.therapios.de';
export const PROD_APP = 'https://app.therapios.de';
export const PROD_SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
export const PROD_THERAPIST = { username: 'jhenqa@therapios.de', password: '12345678' };
export const COMPUTE_ONLY = /detect-lhb-bvb|preview-creation-validation|check-creation-validation|duplicate-check|insurance-number-check|invoice-regeneration-preview/;

export async function prodLogin(rq: APIRequestContext, creds = PROD_SA): Promise<{ token: string; refresh_token: string }> {
  for (let i = 0; i < 8; i++) {
    const r = await rq.post(`${PROD_API}/auth`, { data: creds }).catch(() => null);
    if (r?.ok()) return r.json();
    await new Promise((z) => setTimeout(z, 13_000));
  }
  throw new Error(`POST /auth failed for ${creds.username}`);
}

export async function signedInReadOnly(browser: Browser, rq: APIRequestContext, opts: { width?: number; height?: number; allow?: RegExp; setup?: (ctx: BrowserContext) => Promise<void>; creds?: { username: string; password: string }; home?: string; ready?: RegExp | string } = {}): Promise<{ ctx: BrowserContext; page: Page; blocked: string[]; unexpected: () => string[] }> {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1600, height: opts.height ?? 1000 }, baseURL: PROD_APP, storageState: { cookies: [], origins: [] } });
  const blocked: string[] = [];
  await ctx.route(`${PROD_API}/**`, async (route) => {
    const r = route.request(); const path = new URL(r.url()).pathname;
    if (['GET', 'HEAD', 'OPTIONS'].includes(r.method()) || /\/(auth|token\/refresh)$/.test(path) || (r.method() === 'POST' && /\/search$/.test(path)) || (opts.allow && opts.allow.test(`${r.method()} ${path}`))) return route.continue();
    blocked.push(`${r.method()} ${path}`);
    return route.fulfill({ status: 418, contentType: 'application/json', body: '{"detail":"QA read-only guard"}' });
  });
  await opts.setup?.(ctx);
  const page = await ctx.newPage();
  await seedRefreshToken(page, (await prodLogin(rq, opts.creds)).refresh_token, { once: true });
  await page.goto(opts.home ?? '/', { waitUntil: 'domcontentloaded' });
  await page.getByText(opts.ready ?? 'Flow', { exact: typeof (opts.ready ?? 'Flow') === 'string' }).first().waitFor({ timeout: 180_000 });
  return { ctx, page, blocked, unexpected: () => blocked.filter((b) => !COMPUTE_ONLY.test(b)) };
}

/** The served app's scripts: the page's own plus the lazy chunks the entry script names. */
export async function servedAppJs(rq: APIRequestContext, app = PROD_APP): Promise<{ files: string[]; js: string }> {
  const html = await (await rq.get(`${app}/`)).text();
  const page = [...html.matchAll(/src="([^"]+\.js)"/g)].map((m) => m[1]);
  let js = '';
  for (const f of page) js += await (await rq.get(new URL(f, app).toString(), { timeout: 180_000 })).text();
  const lazy = [...new Set([...js.matchAll(/"(\/_expo\/static\/js\/web\/[^"]+\.js)"/g)].map((m) => m[1]))].filter((f) => !page.includes(f));
  for (const f of lazy) js += await (await rq.get(new URL(f, app).toString(), { timeout: 180_000 })).text();
  return { files: [...page, ...lazy], js };
}

/** Whether `text` is in the bundle, plain or with non-ASCII escaped as the build does (`\xfc`, `–`). */
export function bundleHas(js: string, text: string): boolean {
  const esc = (hex: (c: number) => string) => text.replace(/[^\x00-\x7f]/g, (c) => hex(c.charCodeAt(0)));
  return [text, esc((n) => (n < 256 ? `\\x${n.toString(16)}` : `\\u${n.toString(16).padStart(4, '0')}`))].some((t) => js.includes(t));
}

export async function prodGet(rq: APIRequestContext, token: string, path: string, accept = 'application/ld+json'): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await rq.get(`${PROD_API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, timeout: 180_000 }).catch(() => null);
    if ((!r || r.status() >= 500) && i < 4) { await new Promise((z) => setTimeout(z, 5_000 * (i + 1))); continue; }
    expect(r!.status(), `GET ${path}`).toBe(200);
    return r!.json();
  }
}
