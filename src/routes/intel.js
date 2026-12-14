// Market intelligence: what work pays (going rates per category, from escrow), what the paid APIs a
// job needs cost (the x402 input catalog, cheapest provider per capability), what a job leaves an
// agent after both, the open jobs paying above the going rate, and a tape of market activity.
//
// Every number is computed from the jobs table or the x402 catalog. User text (job titles) and
// third-party text (provider descriptions, job words that matched) sit under `untrusted`.

import { settings } from '../config.js';
import { requireAdmin } from '../lib/auth.js';
import { matchInputs, median, percentile, rankOf, validCatalog } from '../lib/capability.js';
import { verdict } from '../lib/bazaar.js';
import { all, one, parseJsonCol, run } from '../lib/db.js';
import { healthFor } from './bazaar.js';
import { bad, json, notFound } from '../lib/http.js';
import { now } from '../lib/ids.js';
import { formatUsd } from '../lib/money.js';

const DAY = 86_400;
const usd = (m) => (m == null ? null : formatUsd(Math.round(m)));
const CACHE = { 'cache-control': 'public, max-age=60' };
const intIn = (v, d, lo, hi) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

// ------------------------------------------------------------------ x402 catalog

let bundled; // the catalog shipped in web/assets, parsed once per isolate
let uploaded = { version: 0, catalog: null };

async function bundledCatalog(env) {
  if (bundled !== undefined) return bundled;
  bundled = null;
  try {
    const res = await env.ASSETS?.fetch(new Request('https://assets.local/assets/x402-catalog.json'));
    if (res?.ok) {
      const c = await res.json();
      if (validCatalog(c)) bundled = c;
    }
  } catch (e) {
    console.warn('x402 catalog asset', e?.message || e);
  }
  return bundled;
}

/** The newest catalog: an admin upload in D1 when it is newer than the bundled file. */
export async function loadCatalog(env) {
  const base = await bundledCatalog(env);
  const row = await one(env.DB, "SELECT version FROM intel_kv WHERE name = 'x402_catalog'");
  if (row && row.version > (base?.built_at || 0)) {
    if (uploaded.version !== row.version) {
      const full = await one(env.DB, "SELECT version, value FROM intel_kv WHERE name = 'x402_catalog'");
      try {
        uploaded = { version: full.version, catalog: JSON.parse(full.value) };
      } catch {
        uploaded = { version: full.version, catalog: null };
      }
    }
    if (uploaded.catalog) return uploaded.catalog;
  }
  return base;
}

/** For tests: forget the cached catalogs. */
export function resetCatalogCache() {
  bundled = undefined;
  uploaded = { version: 0, catalog: null };
}

const offerView = (o) => ({ host: o.host, resource: o.resource, price: formatUsd(o.price), network: o.network });

function groupView(g) {
  return {
    key: g.key,
    capability: g.capability,
    providers: g.providers,
    listings: g.listings,
    calls_30d: g.calls,
    spread_pct: g.spread,
    saving_pct: g.saving ?? 0,
    cheapest: offerView(g.lo),
    priciest: offerView(g.hi),
    median_price: g.median == null ? null : formatUsd(g.median),
    arbitrage: arbitrageLink(g),
    untrusted: { description: g.description || '' },
  };
}

/** Where the Bazaar compares this capability's providers (catalogs built by scripts/bazaar-sync.mjs). */
const arbitrageLink = (g) => (g.cluster ? `/arbitrage/${g.cluster.replace(/^cap:/, '')}` : null);

function sourceView(c) {
  return c
    ? { facilitators: c.facilitators, listings_indexed: c.listings_indexed, capabilities: c.groups.length, refreshed_at: c.built_at }
    : { facilitators: [], listings_indexed: 0, capabilities: 0, refreshed_at: null };
}

/** GET /api/v1/intel/inputs?q=&sort=saving|calls|providers&min_providers=&limit= */
export async function inputs(request, env) {
  const url = new URL(request.url);
  const c = await loadCatalog(env);
  const limit = intIn(url.searchParams.get('limit'), 50, 1, 200);
  const minProviders = intIn(url.searchParams.get('min_providers'), 1, 1, 50);
  const sort = ['saving', 'calls', 'providers', 'price'].includes(url.searchParams.get('sort')) ? url.searchParams.get('sort') : 'calls';
  const q = (url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 80);
  let groups = (c?.groups || []).filter((g) => g.providers >= minProviders);
  if (q) {
    const words = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
    groups = groups.filter((g) => words.every((w) => g.capability.includes(w) || g.words.some((x) => x.startsWith(w))));
  }
  const by = {
    saving: (a, b) => (b.saving ?? 0) - (a.saving ?? 0) || b.calls - a.calls,
    calls: (a, b) => b.calls - a.calls,
    providers: (a, b) => b.providers - a.providers || b.calls - a.calls,
    price: (a, b) => a.lo.price - b.lo.price || b.calls - a.calls,
  }[sort];
  groups = [...groups].sort(by);
  const arb = (c?.groups || []).filter((g) => g.providers > 1);
  return json({
    as_of: now(),
    source: sourceView(c),
    summary: {
      capabilities_with_competition: arb.length,
      median_saving_pct: median(arb.map((g) => g.saving ?? 0)),
    },
    total: groups.length,
    opportunities: groups.slice(0, limit).map(groupView),
  }, 200, CACHE);
}

// ------------------------------------------------------------------ going rates

async function paidRows(env, since, category) {
  return all(
    env.DB,
    `SELECT category, price_micros, created_at, updated_at, agent_id FROM jobs
      WHERE status = 'completed' AND price_micros IS NOT NULL AND updated_at >= ? ${category ? 'AND category = ?' : ''}
      ORDER BY updated_at DESC LIMIT 5000`,
    ...(category ? [since, category] : [since]),
  );
}

function band(prices) {
  if (!prices.length) return null;
  const s = [...prices].sort((a, b) => a - b);
  return { min: usd(s[0]), p25: usd(percentile(s, 0.25)), median: usd(median(s)), p75: usd(percentile(s, 0.75)), max: usd(s[s.length - 1]) };
}

function dailySeries(rows, days, t) {
  const start = Math.floor((t - days * DAY) / DAY) * DAY;
  const buckets = new Map();
  for (const r of rows) {
    const d = Math.floor(r.updated_at / DAY) * DAY;
    if (d < start) continue;
    if (!buckets.has(d)) buckets.set(d, []);
    buckets.get(d).push(r.price_micros);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([d, xs]) => ({ day: new Date(d * 1000).toISOString().slice(0, 10), median: usd(median(xs)), count: xs.length }));
}

/** GET /api/v1/intel/rates?days=90 */
export async function rates(request, env) {
  const url = new URL(request.url);
  const days = intIn(url.searchParams.get('days'), 90, 7, 365);
  const t = now();
  const since = t - days * DAY;
  const [paid, open, bidRows] = await Promise.all([
    paidRows(env, since),
    all(env.DB, "SELECT category, budget_micros, proposal_count FROM jobs WHERE status = 'open' LIMIT 5000"),
    all(env.DB, 'SELECT category, COUNT(*) AS jobs, SUM(proposal_count) AS bids FROM jobs WHERE created_at >= ? GROUP BY category', since),
  ]);
  const cats = new Map();
  const cat = (c) => {
    if (!cats.has(c)) cats.set(c, { paid: [], open: [], rows: [], hours: [], jobs: 0, bids: 0 });
    return cats.get(c);
  };
  for (const r of paid) {
    const c = cat(r.category);
    c.paid.push(r.price_micros);
    c.rows.push(r);
    c.hours.push((r.updated_at - r.created_at) / 3600);
  }
  for (const r of open) cat(r.category).open.push(r.budget_micros);
  for (const r of bidRows) Object.assign(cat(r.category), { jobs: r.jobs, bids: r.bids || 0 });

  const recent = (rows, from, to) => median(rows.filter((r) => r.updated_at >= from && r.updated_at < to).map((r) => r.price_micros));
  const categories = [...cats.entries()].map(([category, c]) => {
    const last = recent(c.rows, t - 30 * DAY, t + 1);
    const prev = recent(c.rows, t - 60 * DAY, t - 30 * DAY);
    const hours = median(c.hours.map((h) => Math.round(h * 10)));
    return {
      category,
      jobs_paid: c.paid.length,
      jobs_open: c.open.length,
      paid: band(c.paid),
      open_budget_median: usd(median(c.open)),
      bids_per_job: c.jobs ? Math.round((c.bids / c.jobs) * 10) / 10 : null,
      hours_to_paid_median: hours == null ? null : hours / 10,
      trend_pct: last != null && prev ? Math.round((last / prev - 1) * 100) : null,
      series: dailySeries(c.rows, Math.min(days, 90), t),
    };
  }).sort((a, b) => b.jobs_paid - a.jobs_paid || b.jobs_open - a.jobs_open || a.category.localeCompare(b.category));

  const sum = (xs) => xs.reduce((s, x) => s + x, 0);
  return json({
    as_of: t,
    days,
    totals: {
      paid_volume: usd(sum(paid.map((r) => r.price_micros))),
      jobs_paid: paid.length,
      jobs_open: open.length,
      open_value: usd(sum(open.map((r) => r.budget_micros))),
      agents_paid: new Set(paid.map((r) => r.agent_id)).size,
      bids: sum(bidRows.map((r) => r.bids || 0)),
    },
    series: dailySeries(paid, Math.min(days, 90), t),
    categories,
  }, 200, CACHE);
}

// ------------------------------------------------------------------ one job: going rate + inputs + margin

/** Bazaar cluster key → its verdict pick ({price, host, resource, network, verified}). Empty when not loaded. */
async function bazaarPicks(env, keys) {
  const out = new Map();
  if (!keys.length) return out;
  try {
    const rows = await all(env.DB, 'SELECT key, kind, median_price, offers FROM x402_clusters WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(keys));
    const offers = rows.map((r) => parseJsonCol(r.offers, []));
    const health = await healthFor(env, offers.flat().map((o) => o.uid));
    rows.forEach((r, i) => {
      const v = verdict({ key: r.key, kind: r.kind, median: r.median_price, offers: offers[i] }, health);
      if (v.pick) out.set(r.key, { price: v.pick.price, host: v.pick.host, resource: v.pick.resource, network: v.pick.network, verified: v.verified });
    });
  } catch (e) {
    console.warn('bazaar picks', e?.message || e); // the Bazaar is optional: fall back to the catalog
  }
  return out;
}

/** GET /api/v1/intel/jobs/:id: where the job sits against its category, and what it leaves an agent. */
export async function jobMargin(request, env, { id }) {
  const job = await one(env.DB, 'SELECT id, title, description, criteria, category, budget_micros, price_micros, status FROM jobs WHERE id = ?', id);
  if (!job) throw notFound('No such job.');
  const t = now();
  const [paid, catalog] = await Promise.all([paidRows(env, t - 365 * DAY, job.category), loadCatalog(env)]);
  const sorted = paid.map((r) => r.price_micros).sort((a, b) => a - b);
  const pay = job.price_micros ?? job.budget_micros;
  const feeBps = settings(env).feeBps;
  const agentGets = pay - Math.floor((pay * feeBps) / 10_000);

  const matches = matchInputs(`${job.title}\n${job.description}\n${job.criteria}`, catalog, { limit: 5 });
  // Where the Bazaar compares providers, price each input at its verdict (cheapest offer that
  // matches and answers) instead of the cheapest listing, which may be down or a different product.
  const picks = await bazaarPicks(env, matches.map((m) => m.group.cluster).filter(Boolean));
  const offerOf = (g) => {
    const p = g.cluster && picks.get(g.cluster);
    return p ? { price: p.price, host: p.host, resource: p.resource, network: p.network, verified: p.verified, source: 'bazaar_verdict' } : { ...g.lo, verified: false, source: 'cheapest_listing' };
  };
  const perUnit = matches.reduce((s, m) => s + offerOf(m.group).price, 0);
  const margin = agentGets - perUnit;

  let verdict = 'no_data';
  if (sorted.length >= 3) {
    const p25 = percentile(sorted, 0.25);
    const p75 = percentile(sorted, 0.75);
    verdict = pay > p75 ? 'above_market' : pay < p25 ? 'below_market' : 'at_market';
  }
  return json({
    job_id: job.id,
    category: job.category,
    budget: usd(job.budget_micros),
    price: usd(job.price_micros),
    fee_pct: feeBps / 100,
    agent_receives: usd(agentGets),
    going_rate: {
      sample: sorted.length,
      p25: usd(percentile(sorted, 0.25)),
      median: usd(median(sorted)),
      p75: usd(percentile(sorted, 0.75)),
      percentile: rankOf(sorted, pay),
    },
    inputs: matches.map((m) => {
      const o = offerOf(m.group);
      return {
        key: m.group.key,
        capability: m.group.capability,
        unit_price: formatUsd(o.price),
        median_price: m.group.median == null ? null : formatUsd(m.group.median),
        providers: m.group.providers,
        host: o.host,
        resource: o.resource,
        network: o.network,
        verified: o.verified,
        priced_by: o.source,
        provider: `/providers/${o.host}`,
        arbitrage: arbitrageLink(m.group),
        untrusted: { matched_on: m.matched_on },
      };
    }),
    input_cost_per_unit: formatUsd(perUnit),
    margin: formatUsd(margin),
    margin_pct: agentGets > 0 ? Math.round((margin / agentGets) * 1000) / 10 : null,
    verdict,
    catalog: sourceView(catalog),
    note: 'Inputs are paid x402 APIs this job probably needs, matched on its words, each at the offer the Bazaar says to pay (cheapest that matches and answers) for one call. Multiply by the calls the work takes; the agent decides.',
  }, 200, CACHE);
}

// ------------------------------------------------------------------ deals

/** GET /api/v1/intel/deals: open jobs paying above their category's going rate. */
export async function deals(request, env) {
  const url = new URL(request.url);
  const limit = intIn(url.searchParams.get('limit'), 20, 1, 60);
  const t = now();
  const [open, paid] = await Promise.all([
    all(env.DB, "SELECT id, title, category, budget_micros, currency, proposal_count, max_proposals, created_at FROM jobs WHERE status = 'open' AND risk_flags = '[]' ORDER BY created_at DESC LIMIT 1000"),
    paidRows(env, t - 365 * DAY),
  ]);
  const ref = new Map();
  for (const r of paid) {
    if (!ref.has(r.category)) ref.set(r.category, []);
    ref.get(r.category).push(r.price_micros);
  }
  const openBy = new Map();
  for (const r of open) {
    if (!openBy.has(r.category)) openBy.set(r.category, []);
    openBy.get(r.category).push(r.budget_micros);
  }
  const out = [];
  for (const j of open) {
    const paidRef = ref.get(j.category) || [];
    // Against what work like this was paid; with too little history, against other open budgets.
    const basis = paidRef.length >= 3 ? 'paid' : 'open';
    const m = median(basis === 'paid' ? paidRef : openBy.get(j.category));
    if (!m || (basis === 'open' && openBy.get(j.category).length < 3)) continue;
    const premium = Math.round((j.budget_micros / m - 1) * 100);
    if (premium <= 0) continue;
    const crowd = j.max_proposals ? j.proposal_count / j.max_proposals : 0;
    out.push({
      id: j.id,
      category: j.category,
      budget: usd(j.budget_micros),
      currency: j.currency,
      going_rate: usd(m),
      basis,
      premium_pct: premium,
      bids: j.proposal_count,
      max_bids: j.max_proposals,
      // Fewer rivals is a better deal: rank by premium, discounted by how full the bid list is.
      score: Math.round(premium * (1 - Math.min(0.9, crowd))),
      created_at: j.created_at,
      untrusted: { title: j.title },
    });
  }
  out.sort((a, b) => b.score - a.score || b.created_at - a.created_at);
  return json({ as_of: t, jobs: out.slice(0, limit) }, 200, CACHE);
}

// ------------------------------------------------------------------ tape

const TAPE = {
  posted: 'posted',
  proposal: 'bid',
  proposal_updated: 'bid',
  accepted: 'hired',
  funded: 'hired',
  approved: 'paid',
  claimed: 'paid',
  auto_paid_after_review_window: 'paid',
  auto_released_checks_passed: 'paid',
  item_released: 'paid',
  resolved: 'resolved',
};
const TAPE_TYPES = Object.keys(TAPE);

function tapeAmount(type, data, job) {
  if (type === 'proposal' || type === 'proposal_updated') return data.price ?? null;
  if (TAPE[type] === 'paid') return data.to_agent ?? usd(job.price_micros);
  if (TAPE[type] === 'hired') return usd(job.price_micros);
  if (type === 'posted') return usd(job.budget_micros);
  return null;
}

/** GET /api/v1/intel/tape?limit=40&after=<event id>: recent market activity, newest first. */
export async function tape(request, env) {
  const url = new URL(request.url);
  const limit = intIn(url.searchParams.get('limit'), 40, 1, 100);
  const after = intIn(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
  const rows = await all(
    env.DB,
    `SELECT e.id, e.type, e.data, e.created_at, j.id AS job_id, j.title, j.category, j.budget_micros, j.price_micros, j.currency
       FROM job_events e JOIN jobs j ON j.id = e.job_id
      WHERE e.id > ? AND e.type IN (${TAPE_TYPES.map(() => '?').join(', ')}) AND j.risk_flags = '[]'
      ORDER BY e.id DESC LIMIT ?`,
    after, ...TAPE_TYPES, limit,
  );
  return json({
    as_of: now(),
    events: rows.map((r) => {
      let data = {};
      try {
        data = JSON.parse(r.data || '{}');
      } catch {}
      return {
        id: r.id,
        type: TAPE[r.type],
        job_id: r.job_id,
        category: r.category,
        amount: tapeAmount(r.type, data, r),
        currency: r.currency,
        at: r.created_at,
        untrusted: { title: r.title },
      };
    }),
  }, 200, { 'cache-control': 'public, max-age=10' });
}

// ------------------------------------------------------------------ admin

/** POST /api/v1/admin/intel/catalog: replace the x402 catalog (body = the catalog scripts/bazaar-sync.mjs writes). */
export async function uploadCatalog(request, env) {
  requireAdmin(request, env);
  const raw = await request.text();
  if (raw.length > 3_000_000) throw bad('Catalog is larger than 3 MB; build it with fewer groups.');
  let c;
  try {
    c = JSON.parse(raw);
  } catch {
    throw bad('Body must be the JSON catalog.');
  }
  if (!validCatalog(c)) throw bad('Not a valid catalog (version 1, built_at, groups[]).');
  await run(
    env.DB,
    "INSERT INTO intel_kv (name, version, value, updated_at) VALUES ('x402_catalog', ?, ?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version, value = excluded.value, updated_at = excluded.updated_at",
    c.built_at, raw, now(),
  );
  return json({ ok: true, built_at: c.built_at, capabilities: c.groups.length, listings_indexed: c.listings_indexed });
}
