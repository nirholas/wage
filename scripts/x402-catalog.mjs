#!/usr/bin/env node
// Builds the x402 input-cost catalog: pages through facilitator /discovery/resources, groups the
// listings by capability (src/lib/capability.js) and writes web/assets/x402-catalog.json, which the
// Worker serves and reads. Optionally uploads it to a running Wage so it refreshes without a deploy.
//
//   node scripts/x402-catalog.mjs                      # write web/assets/x402-catalog.json
//   node scripts/x402-catalog.mjs --pages 20           # more listings (1,000 per page)
//   WAGE_ORIGIN=https://… ADMIN_TOKEN=… node scripts/x402-catalog.mjs --upload
//
// Facilitators are public, read-only and need no key. Override with X402_FACILITATORS (comma list).

import { writeFile, rename } from 'node:fs/promises';
import { buildCatalog, normalizeListing } from '../src/lib/capability.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const PAGES = Math.min(60, Math.max(1, Number(flag('pages', 12))));
const PAGE = 1000;
const OUT = new URL('../web/assets/x402-catalog.json', import.meta.url);
const FACILITATORS = (process.env.X402_FACILITATORS || 'https://api.cdp.coinbase.com/platform/v2/x402,https://facilitator.payai.network')
  .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);

async function page(base, offset) {
  const url = `${base}/discovery/resources?limit=${PAGE}&offset=${offset}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'wage-x402-catalog/1' }, signal: AbortSignal.timeout(45_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      return { items: Array.isArray(body.items) ? body.items : [], total: body.pagination?.total ?? null };
    } catch (e) {
      if (attempt === 3) throw new Error(`${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

const listings = [];
const used = [];
for (const base of FACILITATORS) {
  const host = new URL(base).host;
  let count = 0;
  try {
    for (let p = 0; p < PAGES; p++) {
      const { items, total } = await page(base, p * PAGE);
      for (const it of items) {
        const l = normalizeListing(it, host);
        if (l) listings.push(l);
      }
      count += items.length;
      process.stderr.write(`\r${host}: ${count}${total ? ` of ${total}` : ''} listings`);
      if (items.length < PAGE) break;
    }
    used.push(host);
  } catch (e) {
    process.stderr.write(`\n${host}: ${e.message} (skipped)`);
  }
  process.stderr.write('\n');
}
if (!listings.length) {
  console.error('No listings fetched; the catalog was not changed.');
  process.exit(1);
}

const catalog = buildCatalog(listings, { facilitators: used });
const json = JSON.stringify(catalog);
const tmp = new URL(`${OUT.href}.tmp`);
await writeFile(tmp, json);
await rename(tmp, OUT); // atomic: a reader never sees half a file
const arb = catalog.groups.filter((g) => g.providers > 1);
console.log(`${catalog.listings_indexed} priced listings → ${catalog.groups.length} capabilities (${arb.length} sold by 2+ providers), ${(json.length / 1024).toFixed(0)} KB → web/assets/x402-catalog.json`);

if (args.includes('--upload')) {
  const origin = process.env.WAGE_ORIGIN;
  const token = process.env.ADMIN_TOKEN;
  if (!origin || !token) {
    console.error('--upload needs WAGE_ORIGIN and ADMIN_TOKEN.');
    process.exit(1);
  }
  const res = await fetch(`${origin.replace(/\/$/, '')}/api/v1/admin/intel/catalog`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: json,
  });
  console.log(`upload: ${res.status} ${await res.text()}`);
  if (!res.ok) process.exit(1);
}
