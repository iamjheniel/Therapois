import { test, expect, type Page, type BrowserContext, type Browser } from '../../fixtures/session';
import { mintUiSession, apiBearerToken, API_BASE } from '../../../Pages/util/api-token';
import { AppPage } from '../../../Pages/base/app.page';

/**
 * Issue therapios/monorepo#4943 — the other admin edit forms save only the changed fields.
 * WRITES to FT4943 QA test entries, each restored through the API in `finally`:
 *   Gesellschaft 9 (Name / Registergericht), Arzt 201 (Vorname / Nachname),
 *   Ankündigung 7 (Nachricht / Ablauf), Team user 476 (Vorname / Nachname).
 *
 * Race per case: session A opens the form and leaves it open; session B changes field X and saves;
 * A changes a different field Y and saves. Pass = B's X and A's Y both stored, and A's save body
 * carries Y but not X.
 */

const CREDS = { email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' };
const ts = () => Date.now().toString().slice(-6);

type ApiPath = string;

async function readApi(page: Page, path: ApiPath): Promise<Record<string, unknown>> {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.get(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
  return res.json();
}
async function patchApi(page: Page, path: ApiPath, body: Record<string, unknown>) {
  const token = await apiBearerToken(page, { credentials: CREDS });
  const res = await page.request.patch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' },
    data: body,
  });
  return res.status();
}

type Case = {
  name: string;
  apiPath: ApiPath;
  resourceSegment: string; // matched in the PATCH url
  keys: { x: string; y: string }; // API key of B's field (x) and A's field (y)
  restore: Record<string, unknown>;
  open: (page: Page) => Promise<void>;
  editX: (page: Page, value: string) => Promise<void>; // B
  editY: (page: Page, value: string) => Promise<void>; // A
  valueX: string;
  valueY: string;
  save: (page: Page) => Promise<void>;
};

async function openEditFromList(page: Page, listRoute: RegExp, rowLabel: RegExp, search: string) {
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await new AppPage(page).navTo(listRoute as any);
  await page.waitForTimeout(3000);
  const box = page.locator('input').filter({ visible: true }).first();
  await box.fill(search).catch(() => {});
  await page.keyboard.press('Enter').catch(() => {});
  await page.waitForTimeout(4000);
  await page.getByLabel(rowLabel).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(1000);
  await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
  await page.waitForTimeout(3000);
}

const CASES: Case[] = [
  {
    name: 'Gesellschaft: B changes Name, A changes Registergericht',
    apiPath: '/entities/9',
    resourceSegment: '/entities/9',
    keys: { x: 'name', y: 'registerCourt' },
    restore: { name: 'FT4943 Gesellschaft Zwei von B', registerCourt: null },
    open: (page) => openEditFromList(page, /Gesellschaften/, /Aktionen für FT4943 Gesellschaft Zwei von B/, 'FT4943'),
    editX: async (page, v) => { await page.getByLabel('Name', { exact: true }).fill(v); },
    editY: async (page, v) => { await page.getByLabel('Registergericht', { exact: true }).fill(v); },
    valueX: `FT4943 Gesellschaft B ${ts()}`,
    valueY: `Amtsgericht FT4943 ${ts()}`,
    save: async (page) => { await page.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 }); },
  },
  {
    name: 'Ankündigung: B changes Nachricht, A changes Ablauf (Stunde)',
    apiPath: '/announcements/7',
    resourceSegment: '/announcements/7',
    keys: { x: 'message', y: 'expiresAt' },
    restore: { message: 'FT4943 Nachricht Vier von B', expiresAt: '2026-12-29T21:02:00+00:00' },
    open: async (page) => {
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await new AppPage(page).navTo(/Ankündigungen/);
      await page.waitForTimeout(4000);
      await page.getByLabel('Aktionen für Allgemeine Ankündigung').filter({ visible: true }).first().click({ force: true, timeout: 60_000 }).catch(() => {});
      await page.waitForTimeout(800);
      await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
      await page.waitForTimeout(3000);
    },
    editX: async (page, v) => { await page.getByLabel('Nachricht', { exact: true }).fill(v); },
    editY: async (page, v) => { await page.getByLabel('Stunde', { exact: true }).fill(v); },
    valueX: `FT4943 Nachricht B ${ts()}`,
    valueY: '07',
    save: async (page) => { await page.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 }); },
  },
  {
    name: 'Arzt: B changes Nachname, A changes Vorname',
    apiPath: '/doctors/201',
    resourceSegment: '/doctors/201',
    keys: { x: 'lastName', y: 'firstName' },
    restore: { firstName: 'FT4943VornameVonAdmin', lastName: 'FT4943NachnameDreiVonB' },
    open: (page) => openEditFromList(page, /Arzt Management/, /FT4943NachnameDreiVonB/, 'FT4943'),
    editX: async (page, v) => { await page.getByLabel('Nachname', { exact: true }).fill(v); },
    editY: async (page, v) => { await page.getByLabel('Vorname', { exact: true }).fill(v); },
    valueX: `FT4943Nach B ${ts()}`,
    valueY: `FT4943Vor A ${ts()}`,
    save: async (page) => { await page.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 }); },
  },
  {
    name: 'Team user: B changes Nachname, A changes Vorname',
    apiPath: '/users/476',
    resourceSegment: '/users/476',
    keys: { x: 'lastName', y: 'firstName' },
    restore: { firstName: 'FT4943VorVonB', lastName: 'FT4943NutzerZweiVonB' },
    open: async (page) => {
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await new AppPage(page).navTo(/^Team$/);
      await page.waitForTimeout(3000);
      await page.locator('input').filter({ visible: true }).first().fill('FT4943').catch(() => {});
      await page.keyboard.press('Enter').catch(() => {});
      await page.waitForTimeout(4000);
      await page.getByTestId('team-row-actions-476').filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
      await page.waitForTimeout(800);
      await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
      await page.waitForTimeout(3000);
    },
    editX: async (page, v) => { await page.getByLabel('Nachname', { exact: true }).fill(v); },
    editY: async (page, v) => { await page.getByLabel('Vorname', { exact: true }).fill(v); },
    valueX: `FT4943Nutzer B ${ts()}`,
    valueY: `FT4943Vor A ${ts()}`,
    save: async (page) => { await page.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 }); },
  },
];

async function runRace(browser: Browser, c: Case) {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await mintUiSession(a, CREDS);
  await mintUiSession(b, CREDS);
  const sent: Array<Record<string, unknown>> = [];
  a.on('request', (r) => {
    if (r.method() === 'PATCH' && r.url().includes(c.resourceSegment)) {
      try { sent.push(JSON.parse(r.postData() ?? '{}')); } catch { sent.push({ raw: true }); }
    }
  });
  try {
    await c.open(a); // A opens and stays
    await c.open(b);
    await c.editX(b, c.valueX);
    const bSaved = b.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(c.resourceSegment), { timeout: 60_000 });
    await c.save(b);
    console.log(`#4943 ${c.name}: B save HTTP ${(await bSaved).status()}`);
    await c.editY(a, c.valueY);
    const aSaved = a.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(c.resourceSegment), { timeout: 60_000 });
    await c.save(a);
    console.log(`#4943 ${c.name}: A save HTTP ${(await aSaved).status()}`);
    await a.waitForTimeout(2500);
    const after = await readApi(a, c.apiPath);
    const keys = sent.map((s) => Object.keys(s).sort());
    console.log(`#4943 ${c.name}: A sent keys ${JSON.stringify(keys)}; after x=${JSON.stringify(after[c.keys.x])} y=${JSON.stringify(after[c.keys.y])}`);
    expect(after[c.keys.x], `B's ${c.keys.x} was overwritten by A's save`).toBe(c.valueX);
    if (c.keys.y === 'expiresAt') {
      expect(after[c.keys.y], "A's expiry change was not saved").not.toBe(c.restore.expiresAt);
    } else {
      expect(after[c.keys.y], `A's ${c.keys.y} was not saved`).toBe(c.valueY);
    }
    const last = keys[keys.length - 1] ?? [];
    expect(last, `A's save sent ${c.keys.x}, which A did not change`).not.toContain(c.keys.x);
  } finally {
    const status = await patchApi(a, c.apiPath, c.restore);
    console.log(`#4943 ${c.name}: restore HTTP ${status}`);
    await ctxA.close();
    await ctxB.close();
  }
}

test.describe('Admin edit forms partial save #4943 — more forms (writes to QA entries)', () => {
  test.describe.configure({ mode: 'serial' });
  for (const c of CASES) {
    test(c.name, { tag: ['@SuperAdmin', '@PartialSave4943', '@Mutating'] }, async ({ browser }) => {
      test.setTimeout(420_000);
      await runRace(browser, c);
    });
  }
});

/**
 * Criterion 2 (one session): an emptied field is saved empty. Gesellschaft 9: Registergericht is set
 * through the API first, then emptied in the form and saved; the stored value must be empty.
 */
test.describe('Admin edit forms #4943 criterion 2 — emptied field (write to QA entry)', () => {
  test('AC2: an emptied Registergericht is saved as empty on the Gesellschaft form', { tag: ['@SuperAdmin', '@PartialSave4943', '@Mutating'] }, async ({ browser }) => {
    test.setTimeout(300_000);
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await mintUiSession(page, CREDS);
    const seeded = `Amtsgericht FT4943 ${ts()}`;
    try {
      expect(await patchApi(page, '/entities/9', { registerCourt: seeded })).toBe(200);
      await openEditFromList(page, /Gesellschaften/, /Aktionen für FT4943 Gesellschaft Zwei von B/, 'FT4943');
      await expect(page.getByLabel('Registergericht', { exact: true })).toHaveValue(seeded, { timeout: 60_000 });
      await page.getByLabel('Registergericht', { exact: true }).fill('');
      const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/entities/9'), { timeout: 60_000 });
      await page.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      console.log('#4943 AC2 save HTTP', (await saved).status());
      await page.waitForTimeout(2500);
      const after = await readApi(page, '/entities/9');
      console.log('#4943 AC2 registerCourt after:', JSON.stringify(after.registerCourt ?? null));
      expect(after.registerCourt ?? null, 'the emptied field was not saved empty').toBeNull();
    } finally {
      await patchApi(page, '/entities/9', { registerCourt: null });
      await ctx.close();
    }
  });
});

/**
 * Praxis bearbeiten (practice 153, "FT4943 Praxis Acht von B"): B changes "Praxis Name" and saves;
 * A (stale form) adds a contact under "Kontaktnummern" and saves. Pass = B's name and A's contact
 * both stored, and A's save does not send the practice name it did not change.
 */
test.describe('Admin edit forms #4943 — Praxis bearbeiten (write to QA practice)', () => {
  test('Praxis: B changes Praxis Name, A adds a contact number', { tag: ['@SuperAdmin', '@PartialSave4943', '@Mutating'] }, async ({ browser }) => {
    test.setTimeout(420_000);
    const PRACTICE = 153;
    const ORIGINAL = 'FT4943 Praxis Acht von B';
    const phone = `+49 30 4943${ts()}`;
    const contactName = `FT4943 Kontakt ${ts()}`;
    const nameB = `FT4943 Praxis B ${ts()}`;
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    await mintUiSession(a, CREDS);
    await mintUiSession(b, CREDS);
    const sent: Array<Record<string, unknown>> = [];
    a.on('request', (r) => {
      if (r.method() === 'PATCH' && r.url().includes(`/practices/${PRACTICE}`)) {
        try { sent.push(JSON.parse(r.postData() ?? '{}')); } catch { sent.push({ raw: true }); }
      }
    });
    const open = async (page: Page) => {
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
      await new AppPage(page).navTo(/^Praxis$/);
      await page.waitForTimeout(3000);
      await page.locator('input').filter({ visible: true }).first().fill('FT4943', { timeout: 30_000 });
      await page.keyboard.press('Enter');
      await page.waitForTimeout(4000);
      await page.getByLabel(`Aktionen für ${ORIGINAL}`).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
      await page.waitForTimeout(800);
      await page.getByText('Bearbeiten', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 60_000 });
      await expect(page.getByLabel('Praxis Name', { exact: true })).toBeVisible({ timeout: 60_000 });
    };
    try {
      await open(a);
      await open(b);
      // B renames and saves.
      await b.getByLabel('Praxis Name', { exact: true }).fill(nameB, { timeout: 30_000 });
      const bSaved = b.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/practices/${PRACTICE}`), { timeout: 60_000 });
      await b.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      console.log('#4943 Praxis B save HTTP', (await bSaved).status());
      await b.waitForTimeout(2000);
      // A adds a contact and saves (A's form still holds the old name).
      await a.getByText('+ Kontakt hinzufügen', { exact: true }).click({ force: true, timeout: 30_000 });
      await a.getByPlaceholder('+49 123 456789').last().fill(phone, { timeout: 30_000 });
      await a.getByPlaceholder('z.B. Maria, Empfang').last().fill(contactName, { timeout: 30_000 });
      const aSaved = a.waitForResponse((r) => ['PATCH', 'POST'].includes(r.request().method()) && /\/practices\/153|\/practice_contacts/.test(r.url()), { timeout: 60_000 });
      await a.getByText('Speichern', { exact: true }).filter({ visible: true }).first().click({ force: true, timeout: 30_000 });
      console.log('#4943 Praxis A save HTTP', (await aSaved).status());
      await a.waitForTimeout(3000);
      const token = await apiBearerToken(a, { credentials: CREDS });
      const res = await a.request.get(`${API_BASE}/practices/${PRACTICE}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
      const p = await res.json();
      const contacts: Array<{ id?: number; phoneNumber?: string; number?: string; name?: string; '@id'?: string }> = p.practiceContacts ?? [];
      console.log('#4943 Praxis after name=', JSON.stringify(p.name), 'contacts=', JSON.stringify(contacts.map((c) => c.phoneNumber ?? c.number)));
      console.log('#4943 Praxis A sent keys', JSON.stringify(sent.map((s) => Object.keys(s).sort())));
      expect(p.name, "B's Praxis Name was overwritten by A's stale save").toBe(nameB);
      const hasContact = contacts.some((c) => (c.phoneNumber ?? c.number ?? '').replace(/\s/g, '').includes(phone.replace(/\s/g, '')));
      expect(hasContact, "A's contact number was not saved").toBe(true);
      const last = sent[sent.length - 1] ?? {};
      expect(Object.keys(last), "A's save sent the practice name it did not change").not.toContain('name');
    } finally {
      // Restore the practice name and remove the contact this run added.
      const token = await apiBearerToken(a, { credentials: CREDS });
      const res = await a.request.get(`${API_BASE}/practices/${PRACTICE}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/ld+json' } });
      const p = await res.json();
      for (const c of (p.practiceContacts ?? []) as Array<{ id?: number; phoneNumber?: string; number?: string; '@id'?: string }>) {
        if (((c.phoneNumber ?? c.number ?? '').replace(/\s/g, '')).includes(phone.replace(/\s/g, '')) && c['@id']) {
          const d = await a.request.delete(`${API_BASE}${c['@id']}`, { headers: { Authorization: `Bearer ${token}` } });
          console.log('#4943 Praxis restore: delete contact', c['@id'], d.status());
        }
      }
      const st = await a.request.patch(`${API_BASE}/practices/${PRACTICE}`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/merge-patch+json', Accept: 'application/ld+json' },
        data: { name: ORIGINAL },
      });
      console.log('#4943 Praxis restore name HTTP', st.status());
      await ctxA.close();
      await ctxB.close();
    }
  });
});
