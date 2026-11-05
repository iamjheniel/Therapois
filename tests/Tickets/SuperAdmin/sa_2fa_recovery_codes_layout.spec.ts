import { createHmac } from 'node:crypto';
import { test, expect, type APIRequestContext, type Page } from '../../fixtures/session';
import { mintUiSession } from '../../../Pages/util/api-token';

/**
 * RC 3.16 #3855 (PR #3865, merged into `release/3.16.0` 2026-09-29) — on a tablet in portrait the
 * "Codes kopieren" / "Ich habe die Codes gespeichert" buttons covered the last row of 2FA recovery codes.
 * The fix replaces the wrapping row container with explicit rows, sized from the MEASURED container and
 * pill widths, on every breakpoint.
 *
 * The component (`TwoFactorSection.tsx`) is shared by the tablet app and the web, and the PR moved the
 * layout off breakpoints onto real measured widths — so the web build at the Galaxy Tab A9+'s portrait
 * size (800×1280 dp) runs the same row arithmetic. What it cannot reproduce is Android's own height
 * measurement, which the PR names as the root cause; that half needs the device.
 *
 * WRITES TO STAGING, on a user this file CREATES: never enrol 2FA on a shared QA account (it would lock
 * the suite out). `beforeAll` creates a throw-away test admin, the test enrols it through the real
 * profile screen, and `afterAll` deletes the user.
 */

const API = 'https://api.staging.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const PASSWORD = 'Qa3855!Zwei-Faktor-2026';
const CODE = /^[a-z0-9]{4}-[a-z0-9]{4}/i;

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits) from a base32 secret — what an authenticator app computes. */
function totp(secret: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/[\s=]/g, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
/** A code is single-use per 30 s step (the server stores the last timestep), so wait for a fresh step. */
async function nextStep(page: Page) {
  const left = 30_000 - (Date.now() % 30_000);
  await page.waitForTimeout(left + 1_500);
}

/** The code field: its test id sits on the input itself on web, or on a wrapper around it. */
async function fillCode(page: Page, testId: string, code: string) {
  const el = page.getByTestId(testId).first();
  await el.waitFor({ timeout: 15_000 });
  const tag = await el.evaluate((e) => e.tagName);
  await (tag === 'INPUT' ? el : el.locator('input').first()).fill(code, { timeout: 10_000 });
}

async function saToken(request: APIRequestContext) {
  for (let i = 0; i < 6; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) return (await r.json()).token as string;
    await new Promise((z) => setTimeout(z, 10_000));
  }
  throw new Error('login failed');
}

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Reads the codes view: every code pill's box and text, and both buttons' boxes. */
async function readCodesView(page: Page) {
  await expect(page.getByTestId('two-factor-codes-column')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('two-factor-codes-measuring-pill'), 'the measuring pill is gone (real widths known)').toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(500);
  return page.evaluate(() => {
    const box = (e: Element) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }; };
    const rows = [...document.querySelectorAll('[data-testid^="two-factor-codes-row-"]')];
    const codes = rows.flatMap((row, rowIndex) => [...row.children].map((c) => ({
      text: (c.textContent || '').trim(), row: rowIndex, box: box(c),
      clipped: (c as HTMLElement).scrollWidth > (c as HTMLElement).clientWidth + 1,
    })));
    const buttons = ['Codes kopieren', 'Ich habe die Codes gespeichert'].map((label) => {
      const leaf = [...document.querySelectorAll('#root *')].find((e) => e.childElementCount === 0 && (e.textContent || '').trim() === label);
      // The button: the widest ancestor of the label that still does not contain the codes column.
      const column = document.querySelector('[data-testid="two-factor-codes-column"]');
      let el: Element | null | undefined = leaf;
      while (el?.parentElement && !el.parentElement.contains(column) && el.parentElement.getBoundingClientRect().width < 450) el = el.parentElement;
      return { label, box: el ? box(el) : null };
    });
    return { rows: rows.length, codes, buttons, viewportWidth: window.innerWidth };
  });
}

function assertLayout(view: Awaited<ReturnType<typeof readCodesView>>, where: string) {
  const codes = view.codes.filter((c) => c.text);
  console.log(`  ${where}: ${codes.length} codes in ${view.rows} rows (${[...Array(view.rows).keys()].map((r) => codes.filter((c) => c.row === r).length).join('+')}); buttons at y ${view.buttons.map((b) => Math.round(b.box?.y ?? -1)).join(' / ')}, last code ends at y ${Math.round(Math.max(...codes.map((c) => c.box.y + c.box.height)))}`);
  expect(codes.length, `${where}: ten codes`).toBe(10);
  expect(codes.every((c) => CODE.test(c.text)), `${where}: every pill is a code`).toBe(true);
  expect(codes.filter((c) => c.clipped).map((c) => c.text), `${where}: no code is cut off`).toEqual([]);
  expect(codes.filter((c) => c.box.x < 0 || c.box.x + c.box.width > view.viewportWidth + 1).map((c) => c.text), `${where}: every code inside the screen`).toEqual([]);
  for (const b of view.buttons) {
    expect(b.box, `${where}: "${b.label}" is there`).not.toBeNull();
    expect(codes.filter((c) => overlaps(c.box, b.box!)).map((c) => c.text), `${where}: "${b.label}" covers no code`).toEqual([]);
    expect(b.box!.y, `${where}: "${b.label}" sits below the last row`).toBeGreaterThanOrEqual(Math.max(...codes.map((c) => c.box.y + c.box.height)) - 0.5);
  }
  for (let i = 0; i < codes.length; i++) for (let j = i + 1; j < codes.length; j++) {
    expect(overlaps(codes[i].box, codes[j].box), `${where}: ${codes[i].text} and ${codes[j].text} do not overlap`).toBe(false);
  }
  return codes.map((c) => c.text);
}

test.describe('#3855 2FA recovery codes: all ten readable, both buttons below them', () => {
  test.describe.configure({ mode: 'serial' });
  let userId = 0;
  const email = `qa3855.${Date.now()}@test.therapios.de`;

  test.beforeAll(async ({ request }) => {
    const tok = await saToken(request);
    const r = await request.post(`${API}/users`, {
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/ld+json', Accept: 'application/ld+json' },
      data: { email, firstName: 'QA', lastName: 'Zweifaktor 3855', roles: ['ROLE_ADMIN'], plainPassword: PASSWORD, active: true, isTestAccount: true },
      timeout: 60_000,
    });
    const body = await r.text();
    expect(r.status(), body).toBe(201);
    userId = JSON.parse(body).id;
    console.log(`  created throw-away test admin ${userId} <${email}>`);
  });

  test.afterAll(async ({ request }) => {
    if (!userId) return;
    const r = await request.delete(`${API}/users/${userId}`, { headers: { Authorization: `Bearer ${await saToken(request)}` }, timeout: 60_000 });
    console.log(`  cleanup: DELETE /users/${userId} → ${r.status()}`);
  });

  test('AC1/AC2 — tablet portrait: set up, then regenerate; ten codes clear of both buttons; copy and close work; landscape and desktop unchanged', {
    tag: ['@SuperAdmin', '@TwoFactorCodesLayout', '@Mutating'],
  }, async ({ page, context }) => {
    test.setTimeout(420_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://staging.therapios.de' });
    await page.setViewportSize({ width: 800, height: 1280 }); // Galaxy Tab A9+, portrait
    await mintUiSession(page, { email, password: PASSWORD });
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await page.getByText('Zwei-Faktor-Authentifizierung').first().waitFor({ timeout: 120_000 });

    // Set up: "Einrichten" → secret → code → "Bestätigen und einschalten". The profile form loads the
    // user late and a re-render can drop the section back to idle, so the click is retried until the
    // set-up view (with its secret) stays.
    await page.waitForTimeout(4_000);
    let secret = '';
    for (let attempt = 0; attempt < 3 && !secret; attempt++) {
      await page.locator('text="Einrichten" >> visible=true').last().click({ timeout: 30_000 });
      secret = await page.getByTestId('two-factor-secret').innerText({ timeout: 10_000 }).then((t) => t.trim()).catch(() => '');
    }
    expect(secret, 'the set-up view shows the key').toMatch(/^[A-Z2-7]{16,}$/);
    await fillCode(page, 'two-factor-enroll-code', totp(secret));
    await page.locator('text="Bestätigen und einschalten" >> visible=true').last().click({ timeout: 15_000 });
    const first = assertLayout(await readCodesView(page), 'AC1 after set-up, portrait 800×1280');

    // AC2: "Codes kopieren" copies all ten; "Ich habe die Codes gespeichert" closes the view.
    await page.locator('text="Codes kopieren" >> visible=true').last().click({ timeout: 15_000 });
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip.split('\n'), 'AC2: the clipboard holds all ten codes').toEqual(first);
    await page.locator('text="Ich habe die Codes gespeichert" >> visible=true').last().click({ timeout: 15_000 });
    await expect(page.getByTestId('two-factor-codes-column'), 'AC2: the view closes').toHaveCount(0, { timeout: 15_000 });

    const regenerate = async (where: string) => {
      await nextStep(page);
      await page.locator('text="Wiederherstellungscodes neu erzeugen" >> visible=true').first().click({ timeout: 30_000 });
      await fillCode(page, 'two-factor-regenerate-code', totp(secret));
      await page.locator('text="Wiederherstellungscodes neu erzeugen" >> visible=true').last().click({ timeout: 15_000 });
      const codes = assertLayout(await readCodesView(page), where);
      await page.locator('text="Ich habe die Codes gespeichert" >> visible=true').last().click({ timeout: 15_000 });
      await expect(page.getByTestId('two-factor-codes-column')).toHaveCount(0, { timeout: 15_000 });
      return codes;
    };
    // AC1's second place: "Wiederherstellungscodes neu erzeugen".
    const second = await regenerate('AC1 after regenerate, portrait 800×1280');
    expect(second, 'regenerate gives new codes').not.toEqual(first);
    // Regression: tablet landscape and desktop width.
    await page.setViewportSize({ width: 1280, height: 800 });
    await regenerate('regression, landscape 1280×800');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await regenerate('regression, desktop 1920×1080');
  });
});
