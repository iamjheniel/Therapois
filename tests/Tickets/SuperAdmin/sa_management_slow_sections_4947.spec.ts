import { test, expect, type Page } from '../../fixtures/session';
import { AppPage } from '../../../Pages/base/app.page';
import { FlowBoardsSessionStatePage, DEFAULT_SLICE } from '../../../Pages/superadmin/sa.flow-boards-session-state.page';

/**
 * Issue therapios/monorepo#4947 — Management board: the three slow sections load within 10 s.
 * READ-ONLY. Each case opens the Management board in a fresh context on a selection and a random
 * period anchor, so the server's saved copy (keyed by the filters and the as-of day) is cold.
 * Measures the three reads the ticket names, and checks no section ends in the load error.
 */

const SECTION_READS = {
  notValidated: /\/kpis\/management\/not-validated-vos/,
  therapists: /\/kpis\/management\/therapists/,
  teams: /\/kpis\/management\/teams/,
};
const LIMIT_MS = 10_000;
const ERROR_TEXT = 'Daten konnten nicht geladen werden.';

type Case = { name: string; patientType: string; level: 'tag' | 'woche' | 'monat' };

const CASES: Case[] = [
  { name: 'Alle Patienten, Woche (fresh)', patientType: 'all', level: 'woche' },
  { name: 'GKV, Woche (fresh)', patientType: 'gkv', level: 'woche' },
  { name: 'PKV, Monat (fresh)', patientType: 'pkv', level: 'monat' },
];

function randomAnchor(): string {
  // A random day in 2026-09 … 2026-12: a day nobody has read, so the as-of key is new.
  const start = Date.UTC(2026, 8, 1);
  const span = Date.UTC(2026, 11, 20) - start;
  return new Date(start + Math.floor(Math.random() * span)).toISOString().slice(0, 10);
}

async function timeReads(page: Page, run: () => Promise<void>) {
  const started = new Map<string, number>();
  const timings: Record<string, number> = {};
  const urls: Record<string, string> = {};
  page.on('request', (r) => {
    for (const [k, re] of Object.entries(SECTION_READS)) if (re.test(r.url())) { started.set(k, Date.now()); urls[k] = r.url(); }
  });
  page.on('response', (r) => {
    for (const [k, re] of Object.entries(SECTION_READS)) {
      if (re.test(r.url()) && started.has(k) && timings[k] === undefined) timings[k] = Date.now() - (started.get(k) as number);
    }
  });
  await run();
  return { timings, urls };
}

test.describe('Management board slow sections #4947 (read-only)', () => {
  test.describe.configure({ mode: 'serial' });

  for (const c of CASES) {
    test(`AC1/AC2: ${c.name}`, { tag: ['@SuperAdmin', '@ManagementSlow4947', '@ReadOnly'] }, async ({ page }) => {
      test.setTimeout(240_000);
      const session = new FlowBoardsSessionStatePage(page);
      await session.seedSession({ email: process.env.THERAPIOS_SA_EMAIL ?? '', password: process.env.THERAPIOS_SA_PASSWORD ?? '' });
      const anchor = randomAnchor();
      const slice = { ...DEFAULT_SLICE, patientType: c.patientType, level: c.level, periodAnchor: anchor };
      await session.seedStorage({
        'flowBoards.selectedTab': JSON.stringify('management'),
        'flowBoards.filtersByTab': JSON.stringify({ management: slice }),
      });

      const { timings, urls } = await timeReads(page, async () => {
        await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
        await new AppPage(page).navTo(/Flow Boards/);
        await expect(page.getByText('Privatpatient:innen').first()).toBeVisible({ timeout: 90_000 });
        // Let the three sections answer or show their error before reading the timings.
        await page.waitForTimeout(25_000);
      });

      console.log(`#4947 ${c.name} anchor=${anchor}`);
      for (const k of Object.keys(SECTION_READS)) {
        console.log(`  ${k}: ${timings[k] ?? 'NOT SEEN'} ms  ${urls[k] ?? ''}`);
      }
      const errorShown = await page.getByText(ERROR_TEXT).count();
      console.log(`  error text count: ${errorShown}`);

      expect(errorShown, 'a section ended in the load error').toBe(0);
      for (const k of Object.keys(SECTION_READS)) {
        expect(timings[k], `${k} was not requested`).toBeDefined();
        expect(timings[k], `${k} took longer than 10 s`).toBeLessThan(LIMIT_MS);
      }
    });
  }
});
