#!/usr/bin/env node
// Superseded by scripts/bazaar-sync.mjs, which fetches every facilitator once and builds both the x402
// Bazaar and this input-cost catalog (web/assets/x402-catalog.json) with the same clustering. Kept so
// existing commands still work:
//
//   node scripts/x402-catalog.mjs             → node scripts/bazaar-sync.mjs --catalog-only
//   node scripts/x402-catalog.mjs --upload    → … --catalog-only --upload (WAGE_ORIGIN, ADMIN_TOKEN)

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2).filter((a, i, all) => a !== '--pages' && all[i - 1] !== '--pages'); // --pages: every page is fetched now
const sync = fileURLToPath(new URL('./bazaar-sync.mjs', import.meta.url));
const r = spawnSync(process.execPath, [sync, '--catalog-only', ...args], { stdio: 'inherit' });
process.exit(r.status ?? 1);
