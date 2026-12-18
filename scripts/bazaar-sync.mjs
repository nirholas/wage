#!/usr/bin/env node
// Wage · built by nirholas (https://github.com/nirholas) · nichxbt (https://x.com/nichxbt) · https://github.com/nirholas/wage
// Refreshes the x402 Bazaar: fetches every public facilitator's /discovery/resources, merges and
// clusters the listings (src/lib/bazaar.js), and writes only what changed to D1
// (src/lib/bazaar-sql.js). Also rewrites web/assets/x402-catalog.json, the input-cost catalog the
// market intelligence routes use, from the same data.
//
//   node scripts/bazaar-sync.mjs --remote                 # fetch, diff against production D1, apply
//   node scripts/bazaar-sync.mjs --local                  # same against `wrangler dev`'s local D1
//   node scripts/bazaar-sync.mjs --sqlite path.db         # a plain SQLite file (migrations applied)
//   node scripts/bazaar-sync.mjs --out dir                # write the SQL only, apply nothing
//
// Options:
//   --budget N        stop writing listings after ~N rows written (D1 free plan: 100,000 a day).
//                     The most used listings go first; the next run carries on. Default: no limit.
//   --raw dir         read facilitator pages saved by --save-raw instead of fetching
//   --save-raw dir    save what was fetched (one JSON file per facilitator)
//   --env name        wrangler environment (e.g. testnet)
//   --upload          also POST the input catalog to WAGE_ORIGIN with ADMIN_TOKEN
//   --no-catalog      leave web/assets/x402-catalog.json alone
//   --catalog-only    only rebuild the input catalog (no D1, no SQL)
//
// Facilitators: src/lib/bazaar.js FACILITATORS, or X402_FACILITATORS (comma-separated base URLs).
// Wrangler runs with your Cloudflare credentials; extra args can go in WRANGLER_ARGS.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildBazaar, FACILITATORS } from '../src/lib/bazaar.js';
import { currentState, planSync, STATE_QUERIES } from '../src/lib/bazaar-sql.js';
import { hostOf } from '../src/lib/capability.js';

const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
const opt = (f, d) => {
  const i = args.indexOf(`--${f}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const log = (...a) => console.error(...a);
const ROOT = new URL('..', import.meta.url).pathname;

const facilitators = process.env.X402_FACILITATORS
  ? process.env.X402_FACILITATORS.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
  : FACILITATORS.map((f) => f.url);

// ------------------------------------------------------------------ fetch

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'wage-bazaar-sync/1' }, signal: AbortSignal.timeout(60_000) });
      if (res.status === 400 || res.status === 422) return { status: res.status };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { status: 200, body: await res.json() };
    } catch (e) {
      if (attempt >= 4) throw new Error(`${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

/** Every page of one facilitator. Page size starts at 1,000 and halves when a facilitator refuses it. */
async function fetchFacilitator(base) {
  const host = hostOf(base);
  const items = [];
  let size = 1000;
  let offset = 0;
  for (let page = 0; page < 200; page++) {
    const r = await getJson(`${base}/discovery/resources?limit=${size}&offset=${offset}`);
    if (r.status !== 200) {
      if (size <= 10) throw new Error(`${host}: refuses every page size`);
      size = Math.max(10, Math.floor(size / 4));
      page--;
      continue;
    }
    const got = Array.isArray(r.body.items) ? r.body.items : [];
    items.push(...got);
    offset += got.length;
    const total = r.body.pagination?.total;
    process.stderr.write(`\r${host}: ${items.length}${total != null ? ` of ${total}` : ''}`);
    if (!got.length || (total != null && offset >= total) || (total == null && got.length < size)) break;
  }
  process.stderr.write('\n');
  return items;
}

async function fetchAll() {
  const out = {};
  const results = await Promise.allSettled(facilitators.map(async (base) => [hostOf(base), await fetchFacilitator(base)]));
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') out[r.value[0]] = r.value[1];
    else log(`${hostOf(facilitators[i])}: ${r.reason?.message || r.reason} (skipped)`);
  });
  return out;
}

// ------------------------------------------------------------------ targets

function wranglerTarget(mode) {
  const bin = join(ROOT, 'node_modules/.bin/wrangler');
  const base = ['d1', 'execute', 'wage', mode, ...(opt('env') ? ['--env', opt('env')] : []), ...(process.env.WRANGLER_ARGS ? process.env.WRANGLER_ARGS.split(' ').filter(Boolean) : [])];
  const run = (extra) => execFileSync(bin, [...base, ...extra], { cwd: ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  return {
    name: `wrangler ${mode}`,
    query(sql) {
      const out = run(['--json', '--command', sql]);
      const parsed = JSON.parse(out.slice(out.indexOf('[')));
      return parsed.flatMap((p) => p.results || []);
    },
    apply(file) {
      run(['--yes', '--file', file]);
    },
  };
}

async function sqliteTarget(path) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  const hasTables = db.prepare("SELECT name FROM sqlite_master WHERE name = 'x402_listings'").get();
  if (!hasTables) {
    log(`${path}: applying migrations`);
    for (const f of readdirSync(join(ROOT, 'migrations')).filter((n) => n.endsWith('.sql')).sort()) db.exec(readFileSync(join(ROOT, 'migrations', f), 'utf8'));
  }
  return {
    name: `sqlite ${path}`,
    query: (sql) => db.prepare(sql).all().map((r) => ({ ...r })),
    apply(file) {
      db.exec('BEGIN');
      try {
        db.exec(readFileSync(file, 'utf8'));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function readState(target) {
  if (!target) return currentState({});
  const listings = [];
  for (let after = 0; ;) {
    const page = target.query(STATE_QUERIES.listings(after, 20_000));
    listings.push(...page);
    if (page.length < 20_000) break;
    after = page[page.length - 1].id;
  }
  return currentState({
    listings,
    providers: target.query(STATE_QUERIES.providers),
    clusters: target.query(STATE_QUERIES.clusters),
    health: target.query(STATE_QUERIES.health),
  });
}

/** Statements → files of at most ~8 MB (D1 imports a file at a time). */
function writeChunks(dir, statements) {
  mkdirSync(dir, { recursive: true });
  const files = [];
  let buf = [];
  let size = 0;
  const flush = () => {
    if (!buf.length) return;
    const f = join(dir, `bazaar-${String(files.length + 1).padStart(3, '0')}.sql`);
    writeFileSync(f, `${buf.join('\n')}\n`);
    files.push(f);
    buf = [];
    size = 0;
  };
  for (const s of statements) {
    if (size + s.length > 8_000_000) flush();
    buf.push(s);
    size += s.length + 1;
  }
  flush();
  return files;
}

// ------------------------------------------------------------------ main

const started = Date.now();
let raw;
if (opt('raw')) {
  raw = {};
  const dir = resolve(opt('raw'));
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) raw[f.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  log(`read ${Object.keys(raw).length} facilitators from ${dir}`);
} else {
  raw = await fetchAll();
  if (opt('save-raw')) {
    const dir = resolve(opt('save-raw'));
    mkdirSync(dir, { recursive: true });
    for (const [host, items] of Object.entries(raw)) writeFileSync(join(dir, `${host}.json`), JSON.stringify(items));
  }
}
if (!Object.values(raw).some((items) => items.length)) {
  log('No listings fetched; nothing changed.');
  process.exit(1);
}

const build = buildBazaar(raw);
const t = build.meta.totals;
log(`${t.listings} listings (${t.mcp} MCP) from ${t.providers} providers on ${t.facilitators} facilitators → ${t.clusters} capability clusters, ${t.venue_gaps} venue gaps`);

let plan = { complete: true };
let outDir = null;
const target = has('catalog-only') ? null : has('remote') ? wranglerTarget('--remote') : has('local') ? wranglerTarget('--local') : opt('sqlite') ? await sqliteTarget(resolve(opt('sqlite'))) : null;
if (!has('catalog-only')) {
  const state = readState(target);
  if (target) log(`${target.name}: ${state.listings.size} listings, ${state.providers.size} providers, ${state.clusters.size} clusters, ${state.health.size} watched endpoints`);
  const budget = opt('budget') ? Number(opt('budget')) : null;
  if (budget != null && !(budget > 0)) throw new Error('--budget must be a positive number of rows');
  plan = planSync(build, state, { budget });
  const c = plan.counts;
  log(`plan: listings +${c.listings.insert} ~${c.listings.update} -${c.listings.delete}${c.listings.deferred ? ` (${c.listings.deferred} deferred by --budget)` : ''}; providers ~${c.providers.upsert} -${c.providers.delete}; clusters ~${c.clusters.upsert} -${c.clusters.delete}; watched +${c.health.insert} ~${c.health.update} -${c.health.delete}; ≈${c.writes} rows written`);

  outDir = resolve(opt('out', join(tmpdir(), `wage-bazaar-${process.pid}`)));
  const files = writeChunks(outDir, plan.statements);
  if (target) {
    for (const [i, f] of files.entries()) {
      log(`applying ${i + 1}/${files.length}: ${f}`);
      target.apply(f);
    }
  } else {
    log(`SQL written to ${outDir} (${files.length} file${files.length === 1 ? '' : 's'}); nothing applied (use --remote, --local or --sqlite).`);
  }
}

if (!has('no-catalog')) {
  const json = JSON.stringify(build.catalog);
  const out = join(ROOT, 'web/assets/x402-catalog.json');
  writeFileSync(`${out}.tmp`, json);
  renameSync(`${out}.tmp`, out);
  log(`input catalog: ${build.catalog.groups.length} capabilities, ${(json.length / 1024).toFixed(0)} KB → web/assets/x402-catalog.json`);
  if (has('upload')) {
    const origin = process.env.WAGE_ORIGIN;
    const token = process.env.ADMIN_TOKEN;
    if (!origin || !token) throw new Error('--upload needs WAGE_ORIGIN and ADMIN_TOKEN');
    const res = await fetch(`${origin.replace(/\/$/, '')}/api/v1/admin/intel/catalog`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: json });
    log(`catalog upload: ${res.status} ${await res.text()}`);
  }
}
log(`done in ${((Date.now() - started) / 1000).toFixed(0)} s${plan.complete ? '' : ' (incomplete: run again to write the deferred listings)'}`);
if (outDir && existsSync(outDir) && !opt('out') && target) log(`(SQL kept in ${outDir})`);
