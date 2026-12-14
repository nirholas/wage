// Turns a Bazaar build (src/lib/bazaar.js buildBazaar) into the SQL that brings D1 up to date,
// writing only what changed. Used by scripts/bazaar-sync.mjs (and the tests); the Worker never
// imports it.
//
// D1 bills rows written, and the free plan allows 100,000 a day. A daily refresh changes a few
// thousand rows; the first load of ~70,000 listings does not fit in one day there, so a write budget
// can cut a run short: the most used listings go first and the next run carries on.

import { hash64, listingUid } from './bazaar.js';

const MAX_IN = 400; // ids per DELETE … IN (…)
const HEALTH_TOP = 1000; // the most used listings are watched even when nothing competes with them
const WATCH_PER_CLUSTER = 6; // the cheapest offers decide a verdict; the priciest are "avoid" either way

/** A SQL literal. Strings lose NULs; numbers must be finite. */
export function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`not a finite number: ${v}`);
    return String(v);
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}

const LISTING_COLS = ['uid', 'h', 'wh', 'resource', 'host', 'type', 'method', 'tool', 'service', 'description', 'price', 'network', 'networks', 'venues', 'calls_30d', 'intent', 'cluster', 'match', 'words'];
const PROVIDER_COLS = ['host', 'h', 'listings', 'http', 'mcp', 'priced', 'min_price', 'median_price', 'max_price', 'calls_30d', 'facilitators', 'networks', 'topics', 'services', 'description', 'competes', 'cheapest', 'words'];
const CLUSTER_COLS = ['key', 'h', 'kind', 'label', 'type', 'providers', 'comparable', 'listings', 'calls_30d', 'min_price', 'median_price', 'max_price', 'spread_pct', 'saving_pct', 'overpaid_30d', 'description', 'words', 'offers'];

function withHash(row, cols) {
  row.h = hash64(cols.filter((c) => c !== 'h' && c !== 'wh').map((c) => JSON.stringify(row[c] ?? null)).join('|'));
  return row;
}

export function listingRow(l) {
  return withHash({
    uid: l.uid || listingUid(l),
    wh: hash64(l.words),
    resource: l.resource,
    host: l.host,
    type: l.type,
    method: l.method,
    tool: l.tool,
    service: l.service,
    description: l.description,
    price: l.price,
    network: l.priceNetwork,
    networks: JSON.stringify(l.networks),
    venues: JSON.stringify(l.venues),
    calls_30d: l.calls,
    intent: (l.intent || []).join(' '),
    cluster: l.cluster || null,
    match: l.match ?? null,
    words: l.words,
  }, LISTING_COLS);
}

export function providerRow(p) {
  return withHash({
    host: p.host,
    listings: p.listings,
    http: p.http,
    mcp: p.mcp,
    priced: p.priced,
    min_price: p.min,
    median_price: p.median,
    max_price: p.max,
    calls_30d: p.calls,
    facilitators: JSON.stringify(p.facilitators),
    networks: JSON.stringify(p.networks),
    topics: JSON.stringify(p.topics),
    services: JSON.stringify(p.services),
    description: p.description,
    competes: p.competes,
    cheapest: p.cheapest,
    words: p.words,
  }, PROVIDER_COLS);
}

export function clusterRow(c) {
  return withHash({
    key: c.key,
    kind: c.kind,
    label: c.label,
    type: c.type,
    providers: c.providers,
    comparable: c.comparable,
    listings: c.listings,
    calls_30d: c.calls,
    min_price: c.min,
    median_price: c.median,
    max_price: c.max,
    spread_pct: c.spread,
    saving_pct: c.saving,
    overpaid_30d: c.overpaid,
    description: c.description,
    words: c.words,
    offers: JSON.stringify(c.offers),
  }, CLUSTER_COLS);
}

/** The endpoints worth probing: the cheapest offers in each cluster, each provider's most used listing, the most used overall. */
export function watchList(build) {
  const out = new Map();
  const byUid = new Map(build.listings.map((l) => [l.uid, l]));
  const add = (uid, priority) => {
    const l = byUid.get(uid);
    if (!l || l.price == null) return;
    const cur = out.get(uid);
    if (cur && cur.priority >= priority) return;
    out.set(uid, { uid, host: l.host, resource: l.resource, method: l.method, listed_price: l.price, priority });
  };
  for (const c of build.clusters) for (const o of c.offers.slice(0, WATCH_PER_CLUSTER)) add(o.uid, 2);
  const topPerHost = new Map();
  for (const l of build.listings) if (l.price != null && !topPerHost.has(l.host)) topPerHost.set(l.host, l.uid); // listings are sorted by calls
  for (const uid of topPerHost.values()) add(uid, 1);
  for (const l of build.listings.filter((x) => x.price != null).slice(0, HEALTH_TOP)) add(l.uid, 1);
  return [...out.values()];
}

const insertSql = (table, cols, row) => `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => lit(row[c])).join(', ')});`;
const upsertSql = (table, cols, key, row) =>
  `${insertSql(table, cols, row).slice(0, -1)} ON CONFLICT (${key}) DO UPDATE SET ${cols.filter((c) => c !== key).map((c) => `${c} = excluded.${c}`).join(', ')};`;

function deleteIn(table, col, values) {
  const out = [];
  for (let i = 0; i < values.length; i += MAX_IN) out.push(`DELETE FROM ${table} WHERE ${col} IN (${values.slice(i, i + MAX_IN).map(lit).join(', ')});`);
  return out;
}

/**
 * The statements that turn `current` into `build`.
 *   current.listings  Map uid → {id, h, wh}      current.providers Map host → h
 *   current.clusters  Map key → h                 current.health    Map uid → {listed_price, priority, resource, method}
 *   current.maxId     highest listing id in use
 * Returns {statements, counts, ids (uid → id for every listing that exists after the run), complete}.
 * Listings are public by uid (stable across syncs); the integer id only keys the search index.
 * `budget` is an estimate of rows written (index and search-index writes included); null = no limit.
 */
export function planSync(build, current, { budget = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const st = [];
  const counts = { listings: { insert: 0, update: 0, delete: 0, deferred: 0 }, providers: { upsert: 0, delete: 0 }, clusters: { upsert: 0, delete: 0 }, health: { insert: 0, update: 0, delete: 0 }, writes: 0 };
  const spend = (n) => {
    counts.writes += n;
  };
  const left = () => budget == null || counts.writes < budget;

  // Clusters and providers first: small, and what the pages lead with.
  const clusterRows = build.clusters.map(clusterRow);
  const keepClusters = new Set(clusterRows.map((r) => r.key));
  const goneClusters = [...current.clusters.keys()].filter((k) => !keepClusters.has(k));
  st.push(...deleteIn('x402_clusters', 'key', goneClusters));
  counts.clusters.delete = goneClusters.length;
  spend(goneClusters.length);
  for (const r of clusterRows) {
    if (current.clusters.get(r.key) === r.h) continue;
    st.push(upsertSql('x402_clusters', CLUSTER_COLS, 'key', r));
    counts.clusters.upsert++;
    spend(1);
  }

  const providerRows = build.providers.map(providerRow);
  const keepHosts = new Set(providerRows.map((r) => r.host));
  const goneHosts = [...current.providers.keys()].filter((h) => !keepHosts.has(h));
  st.push(...deleteIn('x402_providers', 'host', goneHosts));
  counts.providers.delete = goneHosts.length;
  spend(goneHosts.length);
  for (const r of providerRows) {
    if (current.providers.get(r.host) === r.h) continue;
    st.push(upsertSql('x402_providers', PROVIDER_COLS, 'host', r));
    counts.providers.upsert++;
    spend(1);
  }

  // Health: the watch list. Probe history is kept when an endpoint stays on it.
  const watch = watchList(build);
  const keepWatch = new Set(watch.map((w) => w.uid));
  const goneWatch = [...current.health.keys()].filter((u) => !keepWatch.has(u));
  st.push(...deleteIn('x402_health', 'uid', goneWatch));
  counts.health.delete = goneWatch.length;
  spend(goneWatch.length * 3);
  for (const w of watch) {
    const cur = current.health.get(w.uid);
    if (!cur) {
      st.push(`INSERT INTO x402_health (uid, host, resource, method, listed_price, priority, next_check_at) VALUES (${[w.uid, w.host, w.resource, w.method, w.listed_price, w.priority, 0].map(lit).join(', ')}) ON CONFLICT (uid) DO NOTHING;`);
      counts.health.insert++;
      spend(3);
    } else if (cur.listed_price !== w.listed_price || cur.priority !== w.priority || cur.resource !== w.resource || (cur.method ?? null) !== w.method) {
      // A new listed price is checked soon: the old probe result no longer says anything about it.
      const soon = cur.listed_price !== w.listed_price ? `, next_check_at = ${lit(now)}` : '';
      st.push(`UPDATE x402_health SET resource = ${lit(w.resource)}, method = ${lit(w.method)}, listed_price = ${lit(w.listed_price)}, priority = ${lit(w.priority)}${soon} WHERE uid = ${lit(w.uid)};`);
      counts.health.update++;
      spend(soon ? 2 : 1);
    }
  }

  // Listings: deletes, then updates, then inserts (most used first) while the budget lasts.
  const rows = build.listings.map(listingRow);
  const keep = new Set(rows.map((r) => r.uid));
  const ids = new Map();
  const gone = [];
  for (const [uid, cur] of current.listings) {
    if (keep.has(uid)) ids.set(uid, cur.id);
    else gone.push(cur.id);
  }
  st.push(...deleteIn('x402_listings', 'id', gone));
  counts.listings.delete = gone.length;
  spend(gone.length * 5);
  for (const r of rows) {
    const cur = current.listings.get(r.uid);
    if (!cur || cur.h === r.h) continue;
    if (!left()) {
      counts.listings.deferred++;
      continue;
    }
    const cols = LISTING_COLS.filter((c) => c !== 'uid' && (c !== 'words' || cur.wh !== r.wh) && (c !== 'wh' || cur.wh !== r.wh));
    st.push(`UPDATE x402_listings SET ${cols.map((c) => `${c} = ${lit(r[c])}`).join(', ')} WHERE id = ${cur.id};`);
    counts.listings.update++;
    spend(cur.wh !== r.wh ? 4 : 1);
  }
  let nextId = current.maxId || 0;
  for (const r of rows) {
    if (current.listings.has(r.uid)) continue;
    if (!left()) {
      counts.listings.deferred++;
      continue;
    }
    const id = ++nextId;
    ids.set(r.uid, id);
    st.push(insertSql('x402_listings', ['id', ...LISTING_COLS], { id, ...r }));
    counts.listings.insert++;
    spend(5);
  }

  // The snapshot facts last, so readers never see a summary of rows not yet written.
  const top = build.listings.filter((l) => ids.has(l.uid)).slice(0, 200).map((l) => l.uid);
  const meta = { ...build.meta, complete: counts.listings.deferred === 0, deferred: counts.listings.deferred, top, watched: watch.length };
  st.push(`INSERT INTO intel_kv (name, version, value, updated_at) VALUES ('bazaar_meta', ${lit(build.meta.built_at)}, ${lit(JSON.stringify(meta))}, ${lit(now)}) ON CONFLICT (name) DO UPDATE SET version = excluded.version, value = excluded.value, updated_at = excluded.updated_at;`);
  spend(1);
  return { statements: st, counts, ids, complete: meta.complete };
}

/** Rows of the current state → the maps planSync wants. */
export function currentState({ listings = [], providers = [], clusters = [], health = [] }) {
  let maxId = 0;
  const l = new Map();
  for (const r of listings) {
    l.set(r.uid, { id: r.id, h: r.h, wh: r.wh });
    if (r.id > maxId) maxId = r.id;
  }
  return {
    listings: l,
    maxId,
    providers: new Map(providers.map((r) => [r.host, r.h])),
    clusters: new Map(clusters.map((r) => [r.key, r.h])),
    health: new Map(health.map((r) => [r.uid, { listed_price: r.listed_price, priority: r.priority, resource: r.resource, method: r.method ?? null }])),
  };
}

/** The queries that read the current state, page by page (listings by id). */
export const STATE_QUERIES = {
  listings: (afterId, limit) => `SELECT id, uid, h, wh FROM x402_listings WHERE id > ${Number(afterId)} ORDER BY id LIMIT ${Number(limit)}`,
  providers: 'SELECT host, h FROM x402_providers',
  clusters: 'SELECT key, h FROM x402_clusters',
  health: 'SELECT uid, listed_price, priority, resource, method FROM x402_health',
};
