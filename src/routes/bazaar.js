// The x402 Bazaar API: search every paid API and MCP tool on the public x402 facilitators, read a
// provider's profile, and read the arbitrage tape (the same capability at different prices, with a
// verdict that accounts for whether each endpoint actually answers).
//
// Data: x402_listings / x402_providers / x402_clusters (written by scripts/bazaar-sync.mjs) and
// x402_health (written by the cron's probes). Provider-written text is under `untrusted`.

import { facilitatorLabel, facilitatorTag, healthView, matchLabel, reliabilityOf, verdict, words } from '../lib/bazaar.js';
import { all, one, parseJsonCol } from '../lib/db.js';
import { bad, json, notFound } from '../lib/http.js';
import { now } from '../lib/ids.js';
import { formatUsd } from '../lib/money.js';

const CACHE = { 'cache-control': 'public, max-age=60' };
const usd = (m) => (m == null ? null : formatUsd(m));
const intIn = (v, d, lo, hi) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const pick = (v, allowed, d) => (allowed.includes(v) ? v : d);
/** ?network=base: verdicts only among offers payable on that network (an agent's wallet lives on one). */
const networkParam = (sp) => {
  const n = (sp.get('network') || '').toLowerCase().trim();
  return /^[a-z0-9][a-z0-9:-]{1,39}$/.test(n) ? n : null;
};
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;

/** URL slug of a cluster key: cap:read-web → read-web, venue:abc → venue-abc. */
export const clusterSlug = (key) => (key.startsWith('venue:') ? `venue-${key.slice(6)}` : key.replace(/^cap:/, ''));
export const clusterKey = (slug) => {
  const s = String(slug || '').toLowerCase();
  if (s.startsWith('cap:') || s.startsWith('venue:')) return s;
  return s.startsWith('venue-') ? `venue:${s.slice(6)}` : `cap:${s}`;
};

// ------------------------------------------------------------------ snapshot facts (per isolate, short-lived)

// Keyed by name only: with D1 read replication every request gets its own session object, so a
// key on env.DB would never hit. The facts change once a sync (or an hourly roll-up), so a minute
// of staleness per isolate is fine. The parsed value is shared; callers must not mutate it.
const memo = new Map();
async function kv(env, name, ttl = 60) {
  const hit = memo.get(name);
  const t = Date.now();
  if (hit && t - hit.at < ttl * 1000) return hit.value;
  const row = await one(env.DB, 'SELECT value, updated_at FROM intel_kv WHERE name = ?', name);
  const value = row ? { ...parseJsonCol(row.value, {}), updated_at: row.updated_at } : null;
  memo.set(name, { at: t, value });
  return value;
}

/** For tests: forget cached snapshot facts. */
export function resetBazaarCache() {
  memo.clear();
}

export const loadMeta = (env) => kv(env, 'bazaar_meta');
const loadReliability = (env) => kv(env, 'bazaar_reliability', 300);

function sourceView(meta) {
  if (!meta) return { built_at: null, facilitators: [], totals: null, complete: false };
  return {
    built_at: meta.built_at,
    complete: meta.complete !== false,
    ...(meta.deferred ? { listings_pending: meta.deferred } : {}),
    facilitators: (meta.sources || []).map((s) => ({ host: s.facilitator, name: s.label, listings: s.listings })),
    totals: meta.totals,
  };
}

// ------------------------------------------------------------------ views

const HEALTH_COLS = 'h.checks AS h_checks, h.history AS h_history, h.ms_avg AS h_ms_avg, h.live_price AS h_live_price, h.last_code AS h_last_code, h.last_checked_at AS h_last_checked_at, h.last_ok_at AS h_last_ok_at';
const healthOf = (r) => ({ checks: r.h_checks, history: r.h_history, ms_avg: r.h_ms_avg, live_price: r.h_live_price, last_code: r.h_last_code, last_checked_at: r.h_last_checked_at, last_ok_at: r.h_last_ok_at });

function healthOut(h) {
  const v = healthView(h);
  if (v.status === 'unchecked') return { status: 'unchecked' };
  const { live_price_micros: live, ...rest } = v;
  return { ...rest, live_price: usd(live) };
}

export function listingView(r) {
  const venues = parseJsonCol(r.venues, {});
  return {
    id: r.uid,
    type: r.type,
    method: r.method,
    resource: r.resource,
    host: r.host,
    price: usd(r.price),
    network: r.network,
    networks: parseJsonCol(r.networks, []),
    facilitators: Object.entries(venues).map(([host, price]) => ({ host, name: facilitatorLabel(host), price: usd(price) })),
    calls_30d: r.calls_30d,
    capability: r.intent || null,
    arbitrage: r.cluster ? { key: r.cluster, slug: clusterSlug(r.cluster), match: matchLabel(r.match) } : null,
    health: r.h_checks === undefined ? undefined : healthOut(healthOf(r)),
    untrusted: { tool: r.tool, service: r.service, description: r.description },
  };
}

function providerView(r, rel) {
  return {
    host: r.host,
    listings: r.listings,
    http: r.http,
    mcp: r.mcp,
    priced: r.priced,
    price_min: usd(r.min_price),
    price_median: usd(r.median_price),
    price_max: usd(r.max_price),
    calls_30d: r.calls_30d,
    facilitators: Object.entries(parseJsonCol(r.facilitators, {})).map(([host, n]) => ({ host, name: facilitatorLabel(host), listings: n })),
    networks: parseJsonCol(r.networks, {}),
    topics: parseJsonCol(r.topics, []),
    competes_in: r.competes,
    cheapest_in: r.cheapest,
    reliability: rel?.hosts?.[r.host] || null,
    untrusted: { services: parseJsonCol(r.services, []), description: r.description },
  };
}

function offerView(o) {
  return {
    id: o.uid,
    host: o.host,
    resource: o.resource,
    type: o.type,
    method: o.method,
    price: usd(o.price),
    network: o.network,
    networks: o.networks || null,
    calls_30d: o.calls,
    facilitators: o.facilitators.map((h) => ({ host: h, name: facilitatorLabel(h) })),
    match: o.matchLabel,
    verdict: o.verdict,
    health: healthOut(o.healthRaw),
  };
}

function clusterView(r, healthByUid, { offers = 'all', network = null } = {}) {
  const cluster = { key: r.key, kind: r.kind, median: r.median_price, offers: parseJsonCol(r.offers, []) };
  const v = verdict(cluster, healthByUid, { network });
  for (const o of v.offers) o.healthRaw = healthByUid.get(o.uid);
  const out = {
    key: r.key,
    slug: clusterSlug(r.key),
    kind: r.kind,
    capability: r.label,
    type: r.type,
    providers: r.providers,
    comparable: r.comparable,
    listings: r.listings,
    calls_30d: r.calls_30d,
    price_min: usd(r.min_price),
    price_median: usd(r.median_price),
    price_max: usd(r.max_price),
    spread_pct: r.spread_pct,
    saving_pct: r.saving_pct,
    overpaid_30d: usd(r.overpaid_30d),
    verdict: v.pick
      ? {
          pay: offerView(v.pick),
          verified: v.verified,
          real_spread_pct: v.real_spread_pct,
          saving_vs_median_pct: v.saving_vs_median_pct,
          avoid: v.avoid,
          summary: summaryLine(r, v, network),
        }
      : { pay: null, verified: false, avoid: v.avoid, summary: network ? `No usable offer payable on ${network}.` : 'No usable offer: every listing is down, unpaywalled or a different product.' },
    untrusted: { description: r.description },
  };
  if (offers === 'all') out.offers = v.offers.map(offerView);
  else if (offers === 'top') out.offers = v.offers.slice(0, 5).map(offerView);
  return out;
}

function summaryLine(r, v, network) {
  const p = v.pick;
  const where = `${p.host}${r.kind === 'venue' ? ` via ${facilitatorLabel(p.facilitators[0])}` : ''}${network ? `, payable on ${network},` : ''}`;
  const check = v.verified ? 'answered 402 at its listed price when last probed' : 'not yet verified by a probe';
  const avoid = v.avoid ? `; avoid ${v.avoid} pricier or broken offer${v.avoid === 1 ? '' : 's'}` : '';
  return `Pay $${formatUsd(p.price)} at ${where} (${check})${avoid}.`;
}

/** Health rows for a set of listing uids, in one query. */
export async function healthFor(env, uids) {
  const list = [...new Set(uids)].slice(0, 2000);
  if (!list.length) return new Map();
  const rows = await all(
    env.DB,
    'SELECT uid, checks, history, ms_avg, live_price, last_code, last_checked_at, last_ok_at FROM x402_health WHERE uid IN (SELECT value FROM json_each(?))',
    JSON.stringify(list),
  );
  return new Map(rows.map((r) => [r.uid, r]));
}

// ------------------------------------------------------------------ search

const SORTS = ['relevance', 'price', 'calls'];

/** Query text → FTS5 MATCH expression (stemmed words, the last as a prefix), plus filter terms. */
export function ftsQuery(q, { type, network, facilitator } = {}) {
  const terms = [...new Set(words(q))].slice(0, 8).map((w) => `"${w}"`);
  if (terms.length && /[a-z0-9]$/i.test(String(q).trim())) terms[terms.length - 1] += '*';
  if (type) terms.push(`"x${type}"`);
  if (network) terms.push(`"n${network.replace(/[^a-z0-9]/g, '')}"`);
  if (facilitator) terms.push(`"f${facilitator.replace(/[^a-z0-9]/g, '')}"`);
  return terms.join(' ');
}

const LISTING_COLS = 'l.uid, l.resource, l.host, l.type, l.method, l.tool, l.service, l.description, l.price, l.network, l.networks, l.venues, l.calls_30d, l.intent, l.cluster, l.match';

/** GET /api/v1/bazaar/search?q=&type=&network=&facilitator=&host=&max_price=&sort=&limit=&offset= */
export async function search(request, env) {
  const url = new URL(request.url);
  const sp = url.searchParams;
  const q = (sp.get('q') || '').slice(0, 120);
  const type = pick(sp.get('type'), ['http', 'mcp'], null);
  const network = (sp.get('network') || '').toLowerCase().slice(0, 40) || null;
  const facilitator = (sp.get('facilitator') || '').toLowerCase().slice(0, 60) || null;
  const host = (sp.get('host') || '').toLowerCase().slice(0, 200) || null;
  const rawMax = (sp.get('max_price') || '').replace(/^\s*\$\s*|\s*(usdc?|usd)\s*$/gi, '');
  const maxPrice = rawMax ? Math.round(Number(rawMax) * 1e6) : null;
  if (maxPrice != null && !(maxPrice > 0)) throw bad('max_price must be a positive USD amount, e.g. "0.01".');
  const sort = pick(sp.get('sort'), SORTS, q ? 'relevance' : 'calls');
  const limit = intIn(sp.get('limit'), 20, 1, 100);
  const offset = intIn(sp.get('offset'), 0, 0, 1000);
  const meta = await loadMeta(env);
  const facHost = facilitator
    ? (meta?.sources || []).find((s) => s.facilitator === facilitator || s.label.toLowerCase() === facilitator || facilitatorTag(s.facilitator) === facilitator)?.facilitator || facilitator
    : null;
  const match = ftsQuery(q, { type, network, facilitator: facHost ? facilitatorTag(facHost) : null });

  let rows;
  if (host) {
    // One provider: its listings are few enough to filter here (the search words are prefix-matched).
    rows = await all(env.DB, `SELECT ${LISTING_COLS}, l.words, ${HEALTH_COLS}, 0 AS r FROM x402_listings l LEFT JOIN x402_health h ON h.uid = l.uid WHERE l.host = ? LIMIT 3000`, host);
    const want = match.replace(/["*]/g, '').split(' ').filter(Boolean);
    if (want.length) rows = rows.filter((r) => want.every((t) => r.words.split(' ').some((x) => x.startsWith(t))));
  } else if (match) {
    rows = await all(
      env.DB,
      `SELECT ${LISTING_COLS}, ${HEALTH_COLS}, f.r FROM (SELECT rowid AS id, bm25(x402_listings_fts) AS r FROM x402_listings_fts WHERE x402_listings_fts MATCH ? ORDER BY r LIMIT 400) f
         JOIN x402_listings l ON l.id = f.id LEFT JOIN x402_health h ON h.uid = l.uid`,
      match,
    );
  } else {
    // Browsing with no query: the most used listings (kept in the snapshot facts).
    rows = await all(
      env.DB,
      `SELECT ${LISTING_COLS}, ${HEALTH_COLS}, 0 AS r FROM x402_listings l LEFT JOIN x402_health h ON h.uid = l.uid WHERE l.uid IN (SELECT value FROM json_each(?))`,
      JSON.stringify(meta?.top || []),
    );
  }
  if (maxPrice != null) rows = rows.filter((r) => r.price != null && r.price <= maxPrice);
  const score = (r) => -r.r + Math.log10(1 + r.calls_30d) * 0.5;
  const by = {
    relevance: (a, b) => score(b) - score(a),
    price: (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity) || b.calls_30d - a.calls_30d,
    calls: (a, b) => b.calls_30d - a.calls_30d,
  }[sort];
  rows.sort(by);
  return json({
    as_of: now(),
    query: { q, type, network, facilitator: facHost, host, max_price: usd(maxPrice), sort },
    source: sourceView(meta),
    total: rows.length,
    total_is_estimate: !host && rows.length >= 400,
    listings: rows.slice(offset, offset + limit).map(listingView),
    next_offset: offset + limit < rows.length ? offset + limit : null,
  }, 200, CACHE);
}

/** GET /api/v1/bazaar/listings/:id */
export async function getListing(request, env, { id }) {
  const r = await one(env.DB, `SELECT ${LISTING_COLS}, ${HEALTH_COLS} FROM x402_listings l LEFT JOIN x402_health h ON h.uid = l.uid WHERE l.uid = ?`, id);
  if (!r) throw notFound('No such listing. Find one with /api/v1/bazaar/search.');
  const out = listingView(r);
  if (r.cluster) {
    const c = await one(env.DB, 'SELECT * FROM x402_clusters WHERE key = ?', r.cluster);
    if (c) {
      const offers = parseJsonCol(c.offers, []);
      const v = clusterView(c, await healthFor(env, offers.map((o) => o.uid)), { offers: 'none' });
      out.arbitrage = { ...out.arbitrage, capability: v.capability, providers: v.providers, price_median: v.price_median, best: v.verdict };
    }
  }
  return json(out, 200, CACHE);
}

// ------------------------------------------------------------------ providers

const PROVIDER_SORTS = { calls: 'calls_30d DESC, listings DESC', listings: 'listings DESC, calls_30d DESC', cheapest: 'cheapest DESC, calls_30d DESC', competes: 'competes DESC, calls_30d DESC', host: 'host ASC' };

/** GET /api/v1/bazaar/providers?q=&sort=&limit=&offset= */
export async function listProviders(request, env) {
  const sp = new URL(request.url).searchParams;
  const q = (sp.get('q') || '').toLowerCase().slice(0, 80);
  const sort = pick(sp.get('sort'), Object.keys(PROVIDER_SORTS), 'calls');
  const limit = intIn(sp.get('limit'), 50, 1, 200);
  const offset = intIn(sp.get('offset'), 0, 0, 10_000);
  const conds = [];
  const args = [];
  const ws = [...new Set(words(q))].slice(0, 5);
  if (q) {
    const hostPart = q.replace(/[^a-z0-9.-]/g, '');
    conds.push(`(${[hostPart ? 'host LIKE ?' : null, ...ws.map(() => 'words LIKE ?')].filter(Boolean).join(ws.length ? ' OR ' : '')})`);
    if (hostPart) args.push(`%${hostPart}%`);
    args.push(...ws.map((w) => `%${w}%`));
  }
  const where = conds.length && args.length ? `WHERE ${conds.join(' AND ')}` : '';
  const [rows, count, meta, rel] = await Promise.all([
    all(env.DB, `SELECT * FROM x402_providers ${where} ORDER BY ${PROVIDER_SORTS[sort]} LIMIT ? OFFSET ?`, ...args, limit, offset),
    one(env.DB, `SELECT COUNT(*) AS n FROM x402_providers ${where}`, ...args),
    loadMeta(env),
    loadReliability(env),
  ]);
  return json({
    as_of: now(),
    source: sourceView(meta),
    total: count?.n ?? 0,
    providers: rows.map((r) => providerView(r, rel)),
    next_offset: offset + limit < (count?.n ?? 0) ? offset + limit : null,
  }, 200, CACHE);
}

/** GET /api/v1/bazaar/providers/:host?limit=&offset=: profile, listings (cheapest first), reliability, where it competes. */
export async function getProvider(request, env, { host }) {
  const h = String(host || '').toLowerCase();
  if (!HOST_RE.test(h)) throw notFound('No such provider.');
  const sp = new URL(request.url).searchParams;
  const limit = intIn(sp.get('limit'), 50, 1, 200);
  const offset = intIn(sp.get('offset'), 0, 0, 10_000);
  const p = await one(env.DB, 'SELECT * FROM x402_providers WHERE host = ?', h);
  if (!p) throw notFound('No such provider in the Bazaar. Search with /api/v1/bazaar/providers?q=.');
  const [listings, health, clusterKeys, rel] = await Promise.all([
    all(env.DB, `SELECT ${LISTING_COLS}, ${HEALTH_COLS} FROM x402_listings l LEFT JOIN x402_health h ON h.uid = l.uid WHERE l.host = ? ORDER BY l.price IS NULL, l.price, l.calls_30d DESC LIMIT ? OFFSET ?`, h, limit, offset),
    all(env.DB, 'SELECT uid, checks, history, ms_avg, live_price, last_code, last_checked_at, last_ok_at FROM x402_health WHERE host = ?', h),
    all(env.DB, 'SELECT DISTINCT cluster FROM x402_listings WHERE host = ? AND cluster IS NOT NULL LIMIT 200', h),
    loadReliability(env),
  ]);
  // Reliability from this provider's probed endpoints (fresher than the hourly roll-up).
  const reliability = reliabilityOf(health) || rel?.hosts?.[h] || null;

  // Where it competes: its best offer against the pick in each cluster.
  const keys = clusterKeys.map((r) => r.cluster);
  const clusters = keys.length ? await all(env.DB, 'SELECT * FROM x402_clusters WHERE key IN (SELECT value FROM json_each(?)) ORDER BY calls_30d DESC', JSON.stringify(keys)) : [];
  const offerUids = clusters.flatMap((c) => parseJsonCol(c.offers, []).map((o) => o.uid));
  const hmap = await healthFor(env, offerUids);
  const competes = clusters.map((c) => {
    const v = clusterView(c, hmap);
    const mine = v.offers.find((o) => o.host === h);
    const rank = v.offers.filter((o) => o.verdict !== 'mismatch').findIndex((o) => o.host === h);
    return {
      key: v.key,
      slug: v.slug,
      capability: v.capability,
      providers: v.providers,
      price: mine?.price ?? null,
      verdict: mine?.verdict ?? null,
      rank: rank >= 0 ? rank + 1 : null,
      best: v.verdict.pay ? { host: v.verdict.pay.host, price: v.verdict.pay.price, verified: v.verdict.verified } : null,
      price_median: v.price_median,
    };
  });

  return json({
    ...providerView(p, rel),
    reliability,
    listings_offset: offset,
    listings_next_offset: offset + limit < p.listings ? offset + limit : null,
    listing_items: listings.map(listingView),
    competes,
  }, 200, CACHE);
}

// ------------------------------------------------------------------ arbitrage

const ARB_SORTS = { overpaid: 'overpaid_30d DESC, spread_pct DESC', spread: 'spread_pct DESC, providers DESC', providers: 'providers DESC, calls_30d DESC', calls: 'calls_30d DESC', saving: 'saving_pct DESC, providers DESC' };

/** GET /api/v1/bazaar/arbitrage?q=&kind=&type=&min_providers=&min_spread=&sort=&limit=&offset= */
export async function arbitrage(request, env) {
  const sp = new URL(request.url).searchParams;
  const kind = pick(sp.get('kind'), ['capability', 'venue'], 'capability');
  const type = pick(sp.get('type'), ['http', 'mcp', 'mixed'], null);
  const sort = pick(sp.get('sort'), Object.keys(ARB_SORTS), 'overpaid');
  const minProviders = intIn(sp.get('min_providers'), kind === 'venue' ? 1 : 2, 1, 100);
  const minSpread = intIn(sp.get('min_spread'), 1, 0, 10_000_000);
  const limit = intIn(sp.get('limit'), 20, 1, 50);
  const offset = intIn(sp.get('offset'), 0, 0, 10_000);
  const q = (sp.get('q') || '').slice(0, 80);
  const network = networkParam(sp);
  const conds = ['kind = ?', 'providers >= ?', 'spread_pct >= ?'];
  const args = [kind, minProviders, minSpread];
  if (type) {
    conds.push('type = ?');
    args.push(type);
  }
  for (const w of [...new Set(words(q))].slice(0, 5)) {
    conds.push("(' ' || words || ' ') LIKE ?");
    args.push(`% ${w}%`);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  const [rows, count, meta] = await Promise.all([
    all(env.DB, `SELECT * FROM x402_clusters ${where} ORDER BY ${ARB_SORTS[sort]} LIMIT ? OFFSET ?`, ...args, limit, offset),
    one(env.DB, `SELECT COUNT(*) AS n, SUM(overpaid_30d) AS overpaid FROM x402_clusters ${where}`, ...args),
    loadMeta(env),
  ]);
  const hmap = await healthFor(env, rows.flatMap((r) => parseJsonCol(r.offers, []).map((o) => o.uid)));
  return json({
    as_of: now(),
    source: sourceView(meta),
    query: { q, kind, type, network, min_providers: minProviders, min_spread: minSpread, sort },
    total: count?.n ?? 0,
    overpaid_30d: usd(count?.overpaid ?? 0),
    opportunities: rows.map((r) => clusterView(r, hmap, { offers: 'top', network })),
    next_offset: offset + limit < (count?.n ?? 0) ? offset + limit : null,
    note: 'A spread is a deal only if both listings deliver the same thing. Offers whose descriptions disagree with the rest are marked mismatch and left out of the verdict; endpoints a probe saw down, unpaywalled or repriced are marked broken.',
  }, 200, CACHE);
}

/** GET /api/v1/bazaar/arbitrage/:key: one capability, every offer, the verdict. */
export async function getArbitrage(request, env, { key }) {
  const r = await one(env.DB, 'SELECT * FROM x402_clusters WHERE key = ?', clusterKey(key));
  if (!r) throw notFound('No such opportunity. List them with /api/v1/bazaar/arbitrage.');
  const offers = parseJsonCol(r.offers, []);
  const network = networkParam(new URL(request.url).searchParams);
  const view = clusterView(r, await healthFor(env, offers.map((o) => o.uid)), { network });
  return json({ as_of: now(), ...(network ? { network } : {}), ...view }, 200, CACHE);
}

/** GET /api/v1/bazaar/best?q=: the cheapest working provider for a capability, in one call. */
export async function best(request, env) {
  const sp = new URL(request.url).searchParams;
  const q = (sp.get('q') || '').slice(0, 160);
  const network = networkParam(sp);
  const ws = [...new Set(words(q))].slice(0, 6);
  if (!ws.length) throw bad('q must describe a capability, e.g. "web search" or "verify email".');
  // Candidate clusters: any that share a word; scored on the capability's own name first.
  const rows = await all(
    env.DB,
    `SELECT * FROM x402_clusters WHERE kind = 'capability' AND (${ws.map(() => "(' ' || words || ' ') LIKE ?").join(' OR ')}) ORDER BY calls_30d DESC LIMIT 300`,
    ...ws.map((w) => `% ${w}%`),
  );
  const scored = rows
    .map((r) => {
      const label = r.label.split(' ');
      const cw = r.words.split(' ');
      const nameHits = label.filter((w) => ws.includes(w)).length;
      const hits = ws.filter((w) => cw.includes(w)).length;
      return { r, score: nameHits * 3 - (label.length - nameHits) + hits + Math.log10(1 + r.calls_30d) * 0.3, nameHits };
    })
    .filter((s) => s.nameHits > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  const hmap = await healthFor(env, scored.flatMap((s) => parseJsonCol(s.r.offers, []).map((o) => o.uid)));
  const answers = scored.map(({ r }) => clusterView(r, hmap, { offers: 'top', network })).filter((a) => a.verdict.pay);
  let listings = [];
  if (!answers.length) {
    const match = ftsQuery(q, { network });
    const found = match
      ? await all(
          env.DB,
          `SELECT ${LISTING_COLS}, ${HEALTH_COLS}, f.r FROM (SELECT rowid AS id, bm25(x402_listings_fts) AS r FROM x402_listings_fts WHERE x402_listings_fts MATCH ? ORDER BY r LIMIT 50) f
             JOIN x402_listings l ON l.id = f.id LEFT JOIN x402_health h ON h.uid = l.uid WHERE l.price IS NOT NULL`,
          match,
        )
      : [];
    listings = found.sort((a, b) => a.price - b.price).slice(0, 10).map(listingView);
  }
  return json({
    as_of: now(),
    query: q,
    ...(network ? { network } : {}),
    answers,
    listings,
    note: answers.length
      ? 'Each answer is a capability sold by several providers, with the offer to pay and the ones to avoid. Check the endpoint\'s input schema before paying.'
      : 'No capability with competing providers matched; these are the cheapest single listings that did.',
  }, 200, CACHE);
}

/** GET /api/v1/bazaar: what is indexed, from where, and the headline numbers. */
export async function overview(request, env) {
  // Both from single rows: the hourly roll-up and the snapshot facts. No table scans per request.
  const [meta, rel] = await Promise.all([loadMeta(env), loadReliability(env)]);
  const t = rel?.totals;
  const o = new URL(request.url).origin;
  return json({
    as_of: now(),
    source: sourceView(meta),
    reliability: {
      endpoints_watched: t?.endpoints_watched ?? meta?.watched ?? 0,
      endpoints_checked: t?.endpoints_checked ?? 0,
      up_now: t?.up ?? 0,
      down_now: (t?.down ?? 0) + (t?.gone ?? 0),
      price_changed_now: t?.price_changed ?? 0,
      uptime_pct: t?.uptime_pct ?? null,
      providers_checked: t?.providers_checked ?? 0,
      rolled_up_at: rel?.updated_at ?? null,
    },
    links: {
      search: `${o}/api/v1/bazaar/search?q=`,
      providers: `${o}/api/v1/bazaar/providers`,
      arbitrage: `${o}/api/v1/bazaar/arbitrage`,
      best: `${o}/api/v1/bazaar/best?q=`,
      pages: { bazaar: `${o}/bazaar`, providers: `${o}/providers`, arbitrage: `${o}/arbitrage` },
    },
  }, 200, CACHE);
}
