import { test, expect, type APIRequestContext } from '../../fixtures/session';

/**
 * RC 3.15 #3730 (commit f472ab9c6fe) on PRODUCTION — the nightly Monday.com facility sync must keep the
 * FIRST item when two or more Monday items share a station code, and report every later one.
 *
 * STRICTLY READ-ONLY: GETs plus login. The sync is a console command and is never run here; what it
 * leaves behind — one report per run at `/sync_facility_reports`, with its CSV behind
 * `/{id}/signed-url` → `contentUrl` — is read instead.
 *
 * DEPLOYMENT IS IN THE CSV HEADER, not in a count. The fix added a `board` column (8 columns), and the
 * `duplicate_station_code` category only appears when Monday actually HAS a duplicate. The summary's
 * "Duplicate station codes" count (AC5) is printed to the console and NOT stored: the report entity
 * keeps matched/created/mismatch/gap only. So a report that carries `board` and no duplicate row is a
 * fixed run on data with no duplicate — not an undeployed one. (The staging spec once called #3730
 * "not deployed" for want of a count or a duplicate row; the header is what answers that.)
 */

const API = 'https://api.app.therapios.de';
const SA = { username: 'sa.jhen@gmail.com', password: 'thera.rocks' };
const NEW_HEADER = ['category', 'echId', 'flow_name', 'monday_name', 'address', 'monday_item_id', 'board', 'reason'];

async function api(request: APIRequestContext) {
  let token = '';
  for (let i = 0; i < 4 && !token; i++) {
    const r = await request.post(`${API}/auth`, { data: SA, timeout: 60_000 }).catch(() => null);
    if (r?.ok()) token = (await r.json()).token; else await new Promise((z) => setTimeout(z, 6_000));
  }
  return async (path: string, accept = 'application/ld+json'): Promise<any> => {
    for (let i = 0; ; i++) {
      const r = await request.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, timeout: 120_000 }).catch(() => null);
      if ((!r || r.status() >= 500) && i < 3) { await new Promise((z) => setTimeout(z, 3_000 * (i + 1))); continue; }
      expect(r!.status(), `GET ${path}`).toBe(200);
      return r!.json();
    }
  };
}

/** Quote-aware CSV (the production report is COMMA-delimited and `reason` carries commas). */
function parseCsv(t: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let f = ''; let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"' && t[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; } else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.length > 1);
}

test('#3730 — production runs the fixed sync; every duplicate is reported against the kept item, and none exists today', {
  tag: ['@SuperAdmin', '@ProdMondayDuplicates', '@ReadOnly'],
}, async ({ request }) => {
  test.setTimeout(300_000);
  const get = await api(request);
  const total = (await get('/sync_facility_reports?itemsPerPage=1')).totalItems;
  // `order[id]=desc` is rejected on this collection, so the newest run is reached by paging to the end.
  const tail = (await get(`/sync_facility_reports?itemsPerPage=10&page=${Math.ceil(total / 10)}`)).member;
  const prev = total > 10 ? (await get(`/sync_facility_reports?itemsPerPage=10&page=${Math.ceil(total / 10) - 1}`)).member : [];
  const runs = [...prev, ...tail].sort((a: any, b: any) => a.id - b.id);
  const newest = runs.at(-1);
  const ageH = (Date.now() - Date.parse(newest.createdAt)) / 3_600_000;
  console.log(`  ${total} runs; newest #${newest.id} at ${newest.createdAt} (${ageH.toFixed(1)} h old)`);
  expect(ageH, 'control: the nightly sync is running, so "no duplicate" is not "no run"').toBeLessThan(36);

  let firstFixed: any = null;
  for (const run of runs) {
    const { contentUrl } = await get(`/sync_facility_reports/${run.id}/signed-url`, 'application/json');
    const rows = parseCsv((await (await request.get(contentUrl, { timeout: 120_000 })).text()).replace(/^﻿/, ''));
    const [header, ...body] = rows;
    const fixed = header.includes('board');
    const at = Object.fromEntries(header.map((h, i) => [h, i]));
    const dups = body.filter((r) => r[at.category] === 'duplicate_station_code');
    const applied = body.filter((r) => ['matched', 'created', 'name_updated'].includes(r[at.category]));
    // Count DISTINCT Monday items per code: one renamed facility writes both a `matched` and a
    // `name_updated` row for the SAME item (pre-fix run #154, E23), which is not a duplicate.
    const perCode = new Map<string, Set<string>>();
    for (const r of applied) perCode.set(r[at.echId], (perCode.get(r[at.echId]) ?? new Set()).add(r[at.monday_item_id]));
    const twice = [...perCode].filter(([, items]) => items.size > 1).map(([c]) => c);
    console.log(`  #${run.id} ${run.createdAt.slice(0, 16)}: ${header.length} columns${fixed ? ' (with board)' : ''}, ${body.length} rows, duplicates ${dups.length}, codes applied twice ${twice.length}`);
    if (!fixed) continue;
    firstFixed ??= run;
    expect(header, 'the fixed CSV header').toEqual(NEW_HEADER);
    // AC1/AC3: a station code is APPLIED at most once per run — the second item never overwrites the first.
    expect(twice, `#${run.id}: no station code applied twice`).toEqual([]);
    // AC1/AC2/AC4 (armed): every duplicate row names its own item, its board and the item that was kept,
    // and that kept item is one the run actually applied.
    for (const d of dups) {
      expect(d[at.monday_name], 'AC4: the conflicting item').toBeTruthy();
      expect(d[at.board], 'AC4: the board it came from').toBeTruthy();
      expect(d[at.flow_name], 'AC4: the item whose data was kept').toBeTruthy();
      expect(applied.some((a) => a[at.echId] === d[at.echId]), 'AC1: the code was applied once, from the first item').toBe(true);
    }
  }
  expect(firstFixed, 'production has run the fixed sync at least once').toBeTruthy();
  console.log(`  first fixed run on production: #${firstFixed.id} (${firstFixed.createdAt})`);

  // The ticket's own case: ST2 kept its own Renningen address instead of Hannover's.
  const homes: any[] = [];
  for (let p = 1; p < 10; p++) {
    const b = await get(`/elderly_care_homes?itemsPerPage=100&page=${p}`);
    homes.push(...b.member);
    if (homes.length >= b.totalItems || !b.member.length) break;
  }
  const st2 = homes.find((h) => h.echId === 'ST2');
  console.log(`  ST2: ${st2?.name} — ${st2?.address}`);
  expect(st2?.address, 'ST2 carries its own Renningen address').toContain('Renningen');
  const byCode = new Map<string, number>();
  for (const h of homes) if (h.echId) byCode.set(h.echId, (byCode.get(h.echId) ?? 0) + 1);
  expect([...byCode].filter(([, n]) => n > 1), 'no Einrichtungs-ID is held by two facilities').toEqual([]);
});
