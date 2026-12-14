// The x402 Bazaar: every paid API and MCP tool listed on any public x402 facilitator, merged into
// one catalog, grouped into provider profiles, and clustered by intent so the same capability sold
// at different prices sits side by side (the arbitrage tape).
//
// Everything here is pure. scripts/bazaar-sync.mjs fetches the facilitators, calls buildBazaar() and
// writes the result to D1 (only rows that changed); the Worker reads those tables, and the cron
// probes endpoints (src/lib/probe.js) so a price comes with evidence that the endpoint answers.
//
// Facilitator, provider and listing text is third-party: it is stored as-is and every API response
// puts it under `untrusted`. Derived values (capability words, hosts, prices) are top-level.

import { GENERIC, hostOf, median, stem, tokenize, usdcPrice } from './capability.js';

/** Public facilitators that publish /discovery/resources. Override with X402_FACILITATORS. */
export const FACILITATORS = [
  { url: 'https://api.cdp.coinbase.com/platform/v2/x402', label: 'Coinbase CDP', tag: 'cdp' },
  { url: 'https://facilitator.payai.network', label: 'PayAI', tag: 'payai' },
  { url: 'https://facilitator.ultravioletadao.xyz', label: 'Ultravioleta DAO', tag: 'uvd' },
  { url: 'https://x402.dexter.cash', label: 'Dexter', tag: 'dexter' },
  { url: 'https://facilitator.kobaru.io', label: 'Kobaru', tag: 'kobaru' },
  { url: 'https://facilitator.openx402.ai', label: 'OpenX402', tag: 'openx402' },
];

const FAC_BY_HOST = new Map(FACILITATORS.map((f) => [hostOf(f.url), f]));
export const facilitatorLabel = (host) => FAC_BY_HOST.get(host)?.label || host;
/** Short alphanumeric tag for a facilitator host (used as an FTS filter term). */
export const facilitatorTag = (host) => FAC_BY_HOST.get(host)?.tag || String(host).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 24);

/** Above this a call is not an API input; such listings are kept in the catalog but never priced against others. */
export const ARB_MAX_PRICE = 100_000_000;
/** An offer within this factor of the best price is "fair"; above it, "avoid". */
export const FAIR_FACTOR = 1.25;
/** Offers kept per cluster (cheapest per host). */
export const MAX_OFFERS = 40;

// ------------------------------------------------------------------ hashing

/** FNV-1a 64-bit, base36. Stable ids and change hashes without crypto (sync runs in Node, tests too). */
export function hash64(s) {
  let h = 0xcbf29ce484222325n;
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(36);
}

// ------------------------------------------------------------------ words

// Canonical forms after stemming, so "verification", "verified" and "verify" meet.
const SYNONYMS = new Map(Object.entries({
  verification: 'verify', verified: 'verify', verifier: 'verify', validate: 'verify', validation: 'verify', validator: 'verify', valid: 'verify',
  img: 'image', imag: 'image', picture: 'image', pic: 'image', photo: 'image',
  txt: 'text',
  generation: 'generate', generator: 'generate', gen: 'generate', generat: 'generate',
  summary: 'summarize', summarization: 'summarize', summarizer: 'summarize', summarise: 'summarize', summariz: 'summarize', summ: 'summarize',
  translation: 'translate', translator: 'translate', translat: 'translate',
  transcription: 'transcribe', transcript: 'transcribe', transcrib: 'transcribe', stt: 'transcribe',
  tts: 'speech',
  scraper: 'scrape', scrap: 'scrape',
  pricing: 'price',
  embedding: 'embed',
  geocoding: 'geocode', geocod: 'geocode',
  screenshotting: 'screenshot',
  sentimental: 'sentiment',
}));

/** Split camelCase and snake_case, then the shared tokenizer, then canonical synonyms. */
export function words(s) {
  const spaced = String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return tokenize(spaced).map((w) => SYNONYMS.get(w) || SYNONYMS.get(stem(w)) || w);
}

const SKIP_SEGMENT = /^(api|apis|v\d+(\.\d+)?|x402|mcp|tools?|proxy|paid|public|rest|endpoint|service|services|call|run|invoke|exec|index\.html?)$/i;
const PLACEHOLDER = /^(?::.+|\{.+\}|<.+>|\[.+\])$/;
const VALUE_SEGMENT = /^(0x[0-9a-f]{6,}|\d+(\.\d+)?|[0-9a-f-]{16,}|[1-9A-HJ-NP-Za-km-z]{32,44}|[A-Za-z0-9_-]{40,})$/i;
const HASH_SUFFIX = /-(?![a-z]+$)[a-z0-9]{4,12}$/i;

function decode(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/** The literal path segments that name the capability, last first: /v1/fx/rates/{date} → [rates, fx]. */
export function pathNames(url) {
  let segments;
  try {
    segments = new URL(url).pathname.split('/').filter(Boolean).map(decode);
  } catch {
    return [];
  }
  const out = [];
  for (let i = segments.length - 1; i >= 0 && out.length < 3; i--) {
    const s = segments[i];
    if (PLACEHOLDER.test(s) || VALUE_SEGMENT.test(s) || SKIP_SEGMENT.test(s)) continue;
    out.push(s.replace(HASH_SUFFIX, '').replace(/\.(json|xml|csv|txt)$/i, ''));
  }
  return out;
}

/**
 * The words that say what a listing does, in order: the MCP tool name; else the service name when
 * it names one endpoint (a name the host repeats over many endpoints is a brand, not a capability);
 * else the last literal URL segment, plus the one before it when the last says too little.
 */
export function intentWords(l, brandNames) {
  if (l.tool) {
    const w = words(l.tool);
    if (w.length) return w;
  }
  if (l.service && !brandNames?.has(`${siteOf(l.host)}|${l.service}`)) {
    const w = words(l.service);
    if (w.length && w.some((x) => !GENERIC.has(x))) return w;
  }
  const names = pathNames(l.resource);
  let w = words(names[0] || '');
  if (w.length < 2 && names[1]) w = [...words(names[1]), ...w];
  return w;
}

// Intents that are amounts, not capabilities: a $1 and a $5 top-up are not one product at two prices.
const NOT_A_CAPABILITY = new Set(['credit', 'deposit', 'topup', 'donate', 'donation', 'tip', 'fund', 'purchase', 'buy', 'subscription', 'subscribe', 'membership', 'payment', 'invoice', 'checkout', 'pay', 'bounty', 'escrow', 'stake', 'bet', 'wager', 'raffle', 'ticket', 'lottery', 'mint']);
export const isCommodity = (sig) => !!sig && !sig.split('-').some((w) => NOT_A_CAPABILITY.has(w));

/** example.co.uk → example.co.uk, api.x.paywithlocus.com → paywithlocus.com (close enough to eTLD+1 for grouping). */
export function siteOf(host) {
  const parts = String(host).split('.');
  if (parts.length <= 2) return host;
  const two = parts.slice(-2);
  return two[1].length === 2 && /^(co|com|org|net|ac|gov|edu|ne|or)$/.test(two[0]) ? parts.slice(-3).join('.') : two.join('.');
}

/** Order-free key for an intent: "verify-email" and "email_verify" give the same signature. */
export function signature(ws) {
  const uniq = [...new Set(ws)].slice(0, 4);
  if (!uniq.length || uniq.every((w) => GENERIC.has(w)) || uniq.join('').length < 4) return null;
  return [...uniq].sort().join('-');
}

const NETWORK_NAMES = {
  'eip155:8453': 'base', 'eip155:84532': 'base-sepolia', 'eip155:42161': 'arbitrum', 'eip155:137': 'polygon', 'eip155:10': 'optimism',
  'eip155:1': 'ethereum', 'eip155:43114': 'avalanche', 'eip155:56': 'bsc', 'eip155:2741': 'abstract', 'eip155:1329': 'sei',
  'eip155:4689': 'iotex', 'eip155:143': 'monad', 'eip155:42220': 'celo', 'eip155:57073': 'ink', 'eip155:8217': 'kaia', 'eip155:100': 'gnosis', 'eip155:324': 'zksync', 'eip155:59144': 'linea', 'eip155:130': 'unichain', 'eip155:747474': 'katana',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'solana', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'solana-devnet',
  'arbitrum-one': 'arbitrum',
};
export const networkName = (n) => NETWORK_NAMES[n] || String(n || '').toLowerCase().replace(/[^a-z0-9:-]/g, '').slice(0, 40);

const clip = (s, n) => {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// ------------------------------------------------------------------ one facilitator item

/** A facilitator discovery item (v1 or v2, any facilitator's flavour) → flat listing, or null. */
export function normalizeItem(item, facilitator) {
  if (!item || typeof item !== 'object') return null;
  const resource = typeof item.resource === 'string' ? item.resource : typeof item.url === 'string' ? item.url : null;
  if (!resource || resource.length > 2000 || !/^https:\/\//i.test(resource)) return null;
  const host = hostOf(resource).toLowerCase();
  if (!host) return null;
  const accepts = Array.isArray(item.accepts) ? item.accepts : [];
  const info = item.extensions?.bazaar?.info?.input || {};
  const first = accepts[0] || {};
  const tool = [info.toolName, item.toolName, item.metadata?.toolName].find((x) => typeof x === 'string' && x.trim()) || null;
  const service = [item.metadata?.serviceName, item.metadata?.name, item.serviceName].find((x) => typeof x === 'string' && x.trim()) || null;
  const method = [item.method, info.method, first.outputSchema?.input?.method].find((x) => typeof x === 'string' && /^[a-z]{3,7}$/i.test(x)) || null;
  const price = usdcPrice(accepts);
  const networks = [...new Set(accepts.map((a) => networkName(a?.network)).filter(Boolean))].slice(0, 12);
  return {
    resource,
    host,
    type: tool || item.type === 'mcp' ? 'mcp' : 'http',
    method: method ? method.toUpperCase() : null,
    tool: tool ? clip(tool, 120) : null,
    service: service ? clip(service, 120) : null,
    description: clip(item.description || item.metadata?.description || first.description || first.extra?.description || '', 300),
    price: price ? price.micros : null,
    priceNetwork: price ? price.network : null,
    networks,
    calls: Math.max(0, Math.floor(Number(item.quality?.l30DaysTotalCalls) || 0)),
    payers: Math.max(0, Math.floor(Number(item.quality?.l30DaysUniquePayers) || 0)),
    facilitator,
  };
}

/** Same endpoint (resource + MCP tool) listed on several facilitators → one listing. */
export const listingUid = (l) => hash64(`${l.resource.toLowerCase()}#${(l.tool || '').toLowerCase()}`);

export function mergeListings(items) {
  const byUid = new Map();
  for (const l of items) {
    if (!l) continue;
    const uid = listingUid(l);
    let m = byUid.get(uid);
    if (!m) {
      m = { ...l, uid, venues: {}, networks: [...l.networks] };
      delete m.facilitator;
      byUid.set(uid, m);
    } else {
      if (l.price != null && (m.price == null || l.price < m.price)) Object.assign(m, { price: l.price, priceNetwork: l.priceNetwork });
      if (l.description.length > m.description.length) m.description = l.description;
      m.service ||= l.service;
      m.method ||= l.method;
      m.calls = Math.max(m.calls, l.calls);
      m.payers = Math.max(m.payers, l.payers);
      for (const n of l.networks) if (!m.networks.includes(n)) m.networks.push(n);
    }
    // What each facilitator quotes (null = listed without a USDC price).
    const prev = m.venues[l.facilitator];
    m.venues[l.facilitator] = prev == null ? l.price : l.price == null ? prev : Math.min(prev, l.price);
  }
  return [...byUid.values()];
}

/** Two significant digits, so day-to-day noise in call counts does not rewrite every row. */
export function roundCalls(n) {
  if (!n) return 0;
  const p = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return Math.round(n / p) * p;
}

/** Search words for a listing: what it does, who sells it, plus filter terms (xmcp, nbase, fcdp). */
export function searchWords(l) {
  const hostWords = l.host.split('.').filter((p) => p.length > 2 && !/^(www|com|net|org|dev|app|xyz|workers|vercel|onrender|io|ai)$/.test(p));
  const w = new Set([...words(l.tool), ...words(l.service), ...words(l.description).slice(0, 40), ...pathNames(l.resource).flatMap(words), ...hostWords.flatMap(words)]);
  w.add(`x${l.type}`);
  for (const n of l.networks) w.add(`n${n.replace(/[^a-z0-9]/g, '')}`);
  for (const f of Object.keys(l.venues || {})) w.add(`f${facilitatorTag(f)}`);
  return [...w].join(' ');
}

// ------------------------------------------------------------------ the whole build

function priceStats(prices) {
  const s = [...prices].sort((a, b) => a - b);
  return { min: s[0] ?? null, median: median(s), max: s[s.length - 1] ?? null };
}

/**
 * How well each offer's description agrees with the rest of its cluster. The words most offers
 * share (not counting the capability's own name) are the consensus; an offer that shares none of
 * them probably sells something else under the same name. null = too little text to say.
 */
export function matchScores(offers, sigWords) {
  const sets = offers.map((o) => new Set(words(o.description).filter((w) => !sigWords.has(w) && !GENERIC.has(w))));
  const df = new Map();
  for (const s of sets) for (const w of s) df.set(w, (df.get(w) || 0) + 1);
  const floor = Math.max(2, Math.ceil(offers.length * 0.3));
  const consensus = [...df.entries()].filter(([, n]) => n >= floor).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w]) => w);
  return sets.map((s) => {
    if (!consensus.length || s.size < 2) return null;
    const hits = consensus.filter((w) => s.has(w)).length;
    return Math.round(Math.min(1, hits / Math.min(consensus.length, 6)) * 100) / 100;
  });
}

export const matchLabel = (m) => (m == null ? 'name_only' : m >= 0.5 ? 'strong' : m >= 0.2 ? 'partial' : 'weak');

/**
 * Raw facilitator pages → the catalog:
 *   listings  one per endpoint, merged across facilitators, with its cluster and match score
 *   clusters  capabilities sold by 2+ hosts (kind 'capability'), and endpoints quoted at different
 *             prices by different facilitators (kind 'venue'); offers = cheapest listing per host
 *   providers one profile per host
 *   catalog   the version-1 input-cost catalog used by /api/v1/intel (src/lib/capability.js format)
 */
export function buildBazaar(itemsByFacilitator, { now = Math.floor(Date.now() / 1000), maxCatalogGroups = 700 } = {}) {
  const raw = [];
  const sources = [];
  for (const [fac, items] of Object.entries(itemsByFacilitator)) {
    let n = 0;
    for (const it of items || []) {
      const l = normalizeItem(it, fac);
      if (l) {
        raw.push(l);
        n++;
      }
    }
    sources.push({ facilitator: fac, label: facilitatorLabel(fac), items: (items || []).length, listings: n });
  }
  const listings = mergeListings(raw);

  // Service names a site reuses across 3+ endpoints (or subdomains) are brands.
  const nameUse = new Map();
  for (const l of listings) {
    if (!l.service) continue;
    const k = `${siteOf(l.host)}|${l.service}`;
    nameUse.set(k, (nameUse.get(k) || 0) + 1);
  }
  const brandNames = new Set([...nameUse].filter(([, n]) => n >= 3).map(([k]) => k));

  const groups = new Map();
  for (const l of listings) {
    l.calls = roundCalls(l.calls);
    l.intent = intentWords(l, brandNames);
    l.sig = signature(l.intent);
    l.words = searchWords(l);
    if (!l.sig || l.price == null || l.price > ARB_MAX_PRICE) continue;
    if (!groups.has(l.sig)) groups.set(l.sig, []);
    groups.get(l.sig).push(l);
  }

  const clusters = [];
  const catalogGroups = [];
  for (const [sig, members] of groups) {
    // One offer per host: its cheapest listing (most used on a tie).
    const perHost = new Map();
    for (const l of members) {
      const cur = perHost.get(l.host);
      if (!cur || l.price < cur.price || (l.price === cur.price && l.calls > cur.calls)) perHost.set(l.host, l);
    }
    const offers = [...perHost.values()].sort((a, b) => a.price - b.price || b.calls - a.calls);
    const calls = members.reduce((s, l) => s + l.calls, 0);
    const label = sig.replace(/-/g, ' ');
    const top = [...members].sort((a, b) => b.calls - a.calls)[0];
    const stats = priceStats(offers.map((o) => o.price));
    catalogGroups.push({
      key: `http:${sig}`,
      capability: label,
      providers: offers.length,
      listings: members.length,
      calls,
      spread: offers.length > 1 && stats.min > 0 ? Math.round((stats.max / stats.min - 1) * 100) : 0,
      saving: offers.length > 1 && stats.median > 0 ? Math.round((1 - stats.min / stats.median) * 100) : 0,
      lo: { host: offers[0].host, resource: offers[0].resource, price: offers[0].price, network: offers[0].priceNetwork },
      hi: { host: offers[offers.length - 1].host, resource: offers[offers.length - 1].resource, price: offers[offers.length - 1].price, network: offers[offers.length - 1].priceNetwork },
      median: stats.median,
      description: top.description.slice(0, 160),
      words: [...new Set([...label.split(' '), ...words(`${top.service || ''} ${top.description}`)])].slice(0, 16),
      cluster: offers.length > 1 ? `cap:${sig}` : null,
    });
    if (offers.length < 2 || !isCommodity(sig)) continue;

    const sigWords = new Set(sig.split('-'));
    const scores = matchScores(offers, sigWords);
    offers.forEach((o, i) => {
      o.match = scores[i];
    });
    // A one-word name ("price", "token") says little: there, only descriptions that agree count.
    const oneWord = sigWords.size === 1;
    const comparable = offers.filter((o) => (oneWord ? o.match != null && o.match >= 0.2 : matchLabel(o.match) !== 'weak'));
    if (oneWord && comparable.length < 2) continue;
    if (oneWord) for (const o of offers) if (o.match == null) o.match = 0;
    const pool = comparable.length >= 2 ? comparable : offers;
    const cmp = priceStats(pool.map((o) => o.price));
    const best = pool[0];
    // What buyers paid above the best comparable offer over the last 30 days, by listed calls.
    const overpaid = pool.reduce((s, o) => s + o.calls * (o.price - best.price), 0);
    const key = `cap:${sig}`;
    for (const l of members) l.cluster = key;
    offers.forEach((o) => {
      o.inCluster = key;
    });
    clusters.push({
      key,
      kind: 'capability',
      label,
      type: offers.every((o) => o.type === 'mcp') ? 'mcp' : offers.every((o) => o.type === 'http') ? 'http' : 'mixed',
      providers: offers.length,
      comparable: comparable.length,
      listings: members.length,
      calls,
      min: cmp.min,
      median: cmp.median,
      max: cmp.max,
      spread: cmp.min > 0 ? Math.round((cmp.max / cmp.min - 1) * 100) : 0,
      saving: cmp.median > 0 ? Math.round((1 - cmp.min / cmp.median) * 100) : 0,
      overpaid,
      description: top.description,
      words: [...new Set([...sig.split('-'), ...words(top.description).slice(0, 20)])].join(' '),
      offers: offers.slice(0, MAX_OFFERS).map((o) => ({
        uid: o.uid, host: o.host, resource: o.resource, type: o.type, method: o.method, price: o.price, network: o.priceNetwork,
        calls: o.calls, match: o.match, facilitators: Object.keys(o.venues), networks: o.networks,
      })),
    });
  }

  // The same endpoint quoted at different prices by different facilitators.
  for (const l of listings) {
    const quotes = Object.entries(l.venues).filter(([, p]) => p != null && p <= ARB_MAX_PRICE);
    if (quotes.length < 2) continue;
    const prices = quotes.map(([, p]) => p);
    const lo = Math.min(...prices);
    const hi = Math.max(...prices);
    if (hi === lo) continue;
    clusters.push({
      key: `venue:${l.uid}`,
      kind: 'venue',
      label: l.intent.join(' ') || l.host,
      type: l.type,
      providers: 1,
      comparable: quotes.length,
      listings: 1,
      calls: l.calls,
      min: lo,
      median: median(prices),
      max: hi,
      spread: lo > 0 ? Math.round((hi / lo - 1) * 100) : 0,
      saving: 0,
      overpaid: 0,
      description: l.description,
      words: l.intent.join(' '),
      offers: quotes.sort((a, b) => a[1] - b[1]).map(([fac, price]) => ({
        uid: l.uid, host: l.host, resource: l.resource, type: l.type, method: l.method, price, network: l.priceNetwork,
        calls: l.calls, match: null, facilitators: [fac], networks: l.networks,
      })),
    });
  }
  clusters.sort((a, b) => b.overpaid - a.overpaid || b.spread - a.spread || b.calls - a.calls);

  // Providers.
  const byHost = new Map();
  for (const l of listings) {
    if (!byHost.has(l.host)) byHost.set(l.host, []);
    byHost.get(l.host).push(l);
  }
  const competes = new Map();
  const cheapest = new Map();
  for (const c of clusters) {
    if (c.kind !== 'capability') continue;
    for (const o of c.offers) competes.set(o.host, (competes.get(o.host) || 0) + 1);
    const first = c.offers.find((o) => matchLabel(o.match) !== 'weak') || c.offers[0];
    cheapest.set(first.host, (cheapest.get(first.host) || 0) + 1);
  }
  const providers = [];
  for (const [host, ls] of byHost) {
    const priced = ls.filter((l) => l.price != null);
    const stats = priceStats(priced.map((l) => l.price));
    const facs = {};
    const nets = {};
    const wf = new Map();
    const hostTokens = new Set(host.split(/[^a-z0-9]+/));
    for (const l of ls) {
      for (const f of Object.keys(l.venues)) facs[f] = (facs[f] || 0) + 1;
      for (const n of l.networks) nets[n] = (nets[n] || 0) + 1;
      for (const w of new Set(l.intent)) if (!hostTokens.has(w) && !GENERIC.has(w)) wf.set(w, (wf.get(w) || 0) + 1);
    }
    const top = [...ls].sort((a, b) => b.calls - a.calls || (b.description.length - a.description.length))[0];
    const services = [...new Set(ls.map((l) => l.service).filter(Boolean))].slice(0, 5);
    providers.push({
      host,
      listings: ls.length,
      http: ls.filter((l) => l.type === 'http').length,
      mcp: ls.filter((l) => l.type === 'mcp').length,
      priced: priced.length,
      min: stats.min,
      median: stats.median,
      max: stats.max,
      calls: ls.reduce((s, l) => s + l.calls, 0),
      facilitators: facs,
      networks: Object.fromEntries(Object.entries(nets).sort((a, b) => b[1] - a[1]).slice(0, 10)),
      topics: [...wf.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([w]) => w),
      services,
      description: top.description,
      competes: competes.get(host) || 0,
      cheapest: cheapest.get(host) || 0,
      words: [...new Set([...host.split(/[^a-z0-9]+/).filter((p) => p.length > 2), ...[...wf.keys()].slice(0, 30), ...services.flatMap((s) => words(s))])].join(' '),
    });
  }
  providers.sort((a, b) => b.calls - a.calls || b.listings - a.listings);

  // The input-cost catalog for /api/v1/intel (most used capabilities first).
  catalogGroups.sort((a, b) => b.calls - a.calls || b.providers - a.providers);
  const catalog = {
    version: 1,
    built_at: now,
    facilitators: sources.filter((s) => s.items > 0).map((s) => s.facilitator),
    listings_indexed: listings.filter((l) => l.price != null).length,
    groups: catalogGroups.slice(0, maxCatalogGroups),
  };

  listings.sort((a, b) => b.calls - a.calls || a.uid.localeCompare(b.uid));
  const capClusters = clusters.filter((c) => c.kind === 'capability');
  const meta = {
    built_at: now,
    sources,
    totals: {
      listings: listings.length,
      priced: listings.filter((l) => l.price != null).length,
      http: listings.filter((l) => l.type === 'http').length,
      mcp: listings.filter((l) => l.type === 'mcp').length,
      providers: providers.length,
      facilitators: sources.filter((s) => s.listings > 0).length,
      clusters: capClusters.length,
      venue_gaps: clusters.length - capClusters.length,
      calls_30d: listings.reduce((s, l) => s + l.calls, 0),
      overpaid_30d: capClusters.reduce((s, c) => s + c.overpaid, 0),
    },
  };
  return { listings, clusters, providers, catalog, meta };
}

// ------------------------------------------------------------------ reliability and verdicts

/**
 * Probe outcomes, one character each, newest last (x402_health.history):
 *   o  answered 402 with terms at the listed price     d  answered 402 at a different price
 *   u  answered 402, terms unreadable                  r  answered without asking for payment
 *   g  404 or 410: the endpoint is gone                x  error, timeout or 5xx
 */
export function healthView(h) {
  if (!h || !h.checks) return { status: 'unchecked', checks: 0 };
  const hist = String(h.history || '');
  const paywalled = [...hist].filter((c) => c === 'o' || c === 'd' || c === 'u').length;
  const last = hist.slice(-1);
  const recent = hist.slice(-3);
  let status = 'up';
  if (last === 'x') status = [...recent].filter((c) => c === 'x').length >= 2 || hist.length === 1 ? 'down' : 'flaky';
  else if (last === 'g') status = 'gone';
  else if (last === 'r') status = 'no_paywall';
  else if (last === 'd') status = 'price_changed';
  return {
    status,
    checks: h.checks,
    uptime_pct: hist.length ? Math.round((paywalled / hist.length) * 100) : null,
    latency_ms: h.ms_avg ?? null,
    live_price_micros: h.live_price ?? null,
    last_code: h.last_code ?? null,
    last_checked_at: h.last_checked_at ?? null,
    last_ok_at: h.last_ok_at ?? null,
    history: hist.slice(-24),
  };
}

const PAYWALLED = new Set(['o', 'd', 'u']);

/**
 * Reliability of a set of endpoints (x402_health rows: history, ms_avg). One definition for the
 * hourly per-provider roll-up and the provider page, so the two never disagree.
 * uptime_pct = share of all probes that were answered with a paywall.
 */
export function reliabilityOf(rows) {
  let probes = 0;
  let paywalled = 0;
  const out = { endpoints_checked: 0, uptime_pct: null, up: 0, down: 0, gone: 0, price_changed: 0, no_paywall: 0, latency_ms: null };
  const ms = [];
  for (const r of rows) {
    const hist = String(r.history || '');
    if (!hist) continue;
    out.endpoints_checked++;
    probes += hist.length;
    for (const c of hist) if (PAYWALLED.has(c)) paywalled++;
    const status = healthView({ checks: hist.length, history: hist }).status;
    if (status === 'up') out.up++;
    if (status === 'down') out.down++;
    if (status === 'gone') out.gone++;
    if (status === 'price_changed') out.price_changed++;
    if (status === 'no_paywall') out.no_paywall++;
    if (r.ms_avg != null) ms.push(r.ms_avg);
  }
  if (!out.endpoints_checked) return null;
  out.uptime_pct = Math.round((paywalled / probes) * 100);
  ms.sort((a, b) => a - b);
  out.latency_ms = ms.length ? ms[ms.length >> 1] : null;
  return out;
}

const USABLE = new Set(['up', 'unchecked', 'flaky']);

/**
 * Pay-cheapest-avoid-the-rest, honestly: the pick is the cheapest offer that matches the cluster
 * and is not known to be broken, preferring offers a probe has seen answer 402. Each offer gets
 *   pay        the pick
 *   fair       usable and within FAIR_FACTOR of the pick's price
 *   avoid      usable but pricier than that
 *   broken     down, gone, answering without a paywall, or quoting a different price than listed
 *   mismatch   its description shares nothing with the others: probably a different product
 *   other_network  (only with `network`) it does not accept payment on that network
 */
export function verdict(cluster, healthByUid = new Map(), { network = null } = {}) {
  const offers = cluster.offers.map((o) => {
    const health = healthView(healthByUid.get(o.uid));
    const match = cluster.kind === 'venue' ? 'same_endpoint' : matchLabel(o.match);
    // Offers written before networks were recorded carry none: they are not ruled out.
    const payable = !network || !Array.isArray(o.networks) || o.networks.includes(network);
    return { ...o, health, matchLabel: match, payable };
  });
  const usable = offers.filter((o) => o.payable && o.matchLabel !== 'weak' && USABLE.has(o.health.status));
  const verified = usable.filter((o) => o.health.status === 'up');
  const pick = verified[0] && (!usable[0] || verified[0].price <= usable[0].price * FAIR_FACTOR) ? verified[0] : usable[0] || null;
  for (const o of offers) {
    if (!o.payable) o.verdict = 'other_network';
    else if (o.matchLabel === 'weak') o.verdict = 'mismatch';
    else if (!USABLE.has(o.health.status)) o.verdict = 'broken';
    else if (pick && o === pick) o.verdict = 'pay';
    else if (pick && o.price <= pick.price * FAIR_FACTOR) o.verdict = 'fair';
    else o.verdict = 'avoid';
    delete o.payable;
  }
  const priced = offers.filter((o) => o.verdict !== 'mismatch' && o.verdict !== 'other_network');
  const worst = priced.length ? Math.max(...priced.map((o) => o.price)) : null;
  const avoid = offers.filter((o) => o.verdict === 'avoid' || o.verdict === 'broken').length;
  return {
    offers,
    pick: pick || null,
    verified: !!pick && pick.health.status === 'up',
    avoid,
    real_spread_pct: pick && worst && pick.price > 0 ? Math.round((worst / pick.price - 1) * 100) : 0,
    saving_vs_median_pct: pick && cluster.median > 0 ? Math.max(0, Math.round((1 - pick.price / cluster.median) * 100)) : 0,
  };
}
