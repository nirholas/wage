// Capability keys and the x402 input-cost catalog.
//
// The same API is sold by many x402 providers at very different prices. Grouping listings by a
// derived "capability key" (MCP tool name, or the service name / URL tail) puts the same thing
// side by side, so an agent can see the cheapest provider for each input a job needs, and what
// the job leaves after those inputs. Ported from three.ws (api/bazaar/arbitrage.js).
//
// Everything here is pure: the catalog is built offline (scripts/x402-catalog.mjs) because the
// Worker's CPU budget is too small to parse facilitator pages, and the Worker only reads it.

const STOP_WORDS = new Set(`
  api apis service services endpoint endpoints paid free the an and or of for to on in by tool tools mcp http https
  www com io net org dev app v1 v2 v3 v4 x402 get post put json with from your you any all is are it its this that
  these those per via as at be no not one can will use using each every call calls request requests returns return
  pay usdc agent agents ai proxy about my me our we us into onto over under up out then than them they their there
  what when where which who why how so if else but just only also more most some many much few other same very
  has have had was were been being do does done make made build built create need want like new best top latest
  simple quick fast cheap basic lite pro plus premium demo test example sample hello ping health version mode
  today daily now real time live user users ever get set run
`.trim().split(/\s+/));

// Words that describe the kind of call rather than what it is about. They count, but a match
// on these alone ("check", "list") says nothing about whether a job needs the API.
export const GENERIC = new Set(`
  check checker lookup search find report reports analysis analyze analytics list info detail details data score
  scan scanner status result results summary brief feed index query fetch verify validate validation stat stats
  word count card rate win work day text
`.trim().split(/\s+/));

// Words whose trailing s is not a plural.
const KEEP_S = new Set(['news', 'analysis', 'status', 'dns', 'sms', 'gas', 'ios', 'aws', 'bus', 'https', 'axios', 'xss', 'kubernetes', 'series', 'access', 'address', 'business', 'process', 'class']);

/** Light stemming so "emails", "verified" and "prices" meet "email", "verify" and "price". */
export function stem(w) {
  if (w.length <= 3 || KEEP_S.has(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ied') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ss') || w.endsWith('us') || w.endsWith('is')) return w;
  if (w.endsWith('es') && /(sh|ch|x|z)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s')) return w.slice(0, -1);
  return w;
}

export function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .split(/[^a-z0-9]+/g)
    .filter((w) => w && w.length >= 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w))
    .map(stem)
    .filter((w) => !STOP_WORDS.has(w));
}

// A trailing route placeholder names the argument, not the capability: `/token-safety/:address`.
const PLACEHOLDER_SEGMENT = /^(?::.+|\{.+\}|<.+>|\[.+\])$/;
// Facilitators often suffix a random hash: /proxy/who-to-contact-api-97ccc0. The suffix must hold
// a digit to count, or "token-safety" would lose its second word.
const HASH_SUFFIX = /-(?![a-z]+$)[a-z0-9]{4,12}$/i;

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function tailFromUrl(url) {
  try {
    const u = new URL(url);
    const segments = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean).map(decodeSegment);
    while (segments.length && PLACEHOLDER_SEGMENT.test(segments[segments.length - 1])) segments.pop();
    return (segments.pop() || '').replace(HASH_SUFFIX, '');
  } catch {
    return '';
  }
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Same capability → same key, whoever sells it. Null when the listing says too little to group. */
export function capabilityKey(it) {
  if (it.toolName) {
    const k = String(it.toolName).toLowerCase().replace(/[^a-z0-9]+/g, '');
    return k ? `mcp:${k}` : null;
  }
  const nameTokens = tokenize(it.serviceName).slice(0, 3);
  if (nameTokens.length && nameTokens.join('-').length >= 3) return `http:${nameTokens.join('-')}`;
  const urlTokens = tokenize(tailFromUrl(it.resource)).slice(0, 3);
  if (urlTokens.length >= 2 && urlTokens.join('-').length >= 6) return `http:${urlTokens.join('-')}`;
  return null;
}

export const capabilityLabel = (key) => key.replace(/^(mcp|http):/, '').replace(/-/g, ' ');

// USDC (6 decimals) by CAIP-2 network. Amounts in these assets are already micros.
const USDC = {
  'eip155:8453': ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'base'],
  'eip155:42161': ['0xaf88d065e77c8cc2239327c5edb3a432268e5831', 'arbitrum'],
  'eip155:137': ['0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', 'polygon'],
  'eip155:10': ['0x0b2c639c533813f4aa9d7837caf62653d097ff85', 'optimism'],
  'eip155:1': ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'ethereum'],
  'eip155:43114': ['0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e', 'avalanche'],
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'.toLowerCase(), 'solana'],
};
// x402 v1 used plain network names.
const V1_NETWORK = {
  base: 'eip155:8453', 'arbitrum-one': 'eip155:42161', arbitrum: 'eip155:42161', polygon: 'eip155:137', optimism: 'eip155:10',
  ethereum: 'eip155:1', avalanche: 'eip155:43114', solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
};

/** Cheapest USDC price (micros) a listing accepts, or null if it takes no mainnet USDC. */
export function usdcPrice(accepts) {
  let best = null;
  for (const a of Array.isArray(accepts) ? accepts : []) {
    const caip = V1_NETWORK[a?.network] || a?.network;
    const usdc = USDC[caip];
    if (!usdc || String(a.asset || '').toLowerCase() !== usdc[0]) continue;
    const raw = String(a.amount ?? a.maxAmountRequired ?? '');
    if (!/^\d{1,15}$/.test(raw)) continue;
    const micros = Number(raw);
    if (micros <= 0) continue;
    if (!best || micros < best.micros) best = { micros, network: usdc[1] };
  }
  return best;
}

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** A facilitator discovery item → flat listing, or null when it can't be priced or grouped. */
export function normalizeListing(item, facilitator) {
  if (!item || typeof item.resource !== 'string' || !/^https:\/\//.test(item.resource)) return null;
  const price = usdcPrice(item.accepts);
  if (!price || price.micros > 100_000_000) return null; // over $100 a call is not an API input
  const input = item.extensions?.bazaar?.info?.input || {};
  const first = item.accepts?.[0] || {};
  const listing = {
    resource: item.resource,
    host: hostOf(item.resource),
    facilitator,
    toolName: typeof input.toolName === 'string' ? input.toolName : null,
    serviceName: item.metadata?.serviceName || item.metadata?.name || null,
    description: clip(item.description || first.description || first.extra?.description || '', 160),
    price: price.micros,
    network: price.network,
    calls: Number(item.quality?.l30DaysTotalCalls) || 0,
  };
  listing.key = capabilityKey(listing);
  return listing.key && listing.host ? listing : null;
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/**
 * Listings → catalog groups, most used first. A group keeps its cheapest and priciest offer, the
 * median, demand (30-day calls) and the words it is matched on. `spread` is (max/min − 1) in percent
 * across distinct provider hosts: the x402 arbitrage; `saving` is cheapest vs median, in percent.
 */
export function buildCatalog(listings, { maxGroups = 700, facilitators = [], now = Math.floor(Date.now() / 1000) } = {}) {
  const groups = new Map();
  const seen = new Set();
  for (const l of listings) {
    if (!l) continue;
    const id = `${l.resource}|${l.price}`;
    if (seen.has(id)) continue; // the same listing via two facilitators at the same price
    seen.add(id);
    let g = groups.get(l.key);
    if (!g) groups.set(l.key, (g = []));
    g.push(l);
  }
  const out = [];
  for (const [key, items] of groups) {
    const hosts = new Set(items.map((i) => i.host));
    const byPrice = [...items].sort((a, b) => a.price - b.price || b.calls - a.calls);
    const lo = byPrice[0];
    const hi = byPrice[byPrice.length - 1];
    const top = [...items].sort((a, b) => b.calls - a.calls)[0];
    const capability = capabilityLabel(key);
    const words = [...new Set(tokenize(`${capability} ${top.serviceName || ''} ${top.description}`))].slice(0, 16);
    const mid = median(items.map((i) => i.price));
    const offer = (i) => ({ host: i.host, resource: i.resource, price: i.price, network: i.network });
    out.push({
      key,
      capability,
      providers: hosts.size,
      listings: items.length,
      calls: items.reduce((s, i) => s + i.calls, 0),
      spread: hosts.size > 1 && lo.price > 0 ? Math.round((hi.price / lo.price - 1) * 100) : 0,
      // The honest saving: cheapest vs the typical price, so one absurd listing can't fake a deal.
      saving: hosts.size > 1 && mid > 0 ? Math.round((1 - lo.price / mid) * 100) : 0,
      lo: offer(lo),
      hi: offer(hi),
      median: mid,
      description: top.description,
      words,
    });
  }
  out.sort((a, b) => b.calls - a.calls || b.providers - a.providers);
  return { version: 1, built_at: now, facilitators, listings_indexed: seen.size, groups: out.slice(0, maxGroups) };
}

/** Rough shape check before a catalog is trusted (an admin upload, or the bundled file). */
export function validCatalog(c) {
  return !!c && c.version === 1 && Number.isInteger(c.built_at) && Array.isArray(c.groups) && c.groups.length <= 5000
    && c.groups.every((g) => g && typeof g.key === 'string' && typeof g.capability === 'string' && Array.isArray(g.words)
      && g.lo && Number.isInteger(g.lo.price) && g.hi && Number.isInteger(g.hi.price) && Number.isInteger(g.calls));
}

// ------------------------------------------------------------------ matching a job to inputs

/**
 * Which catalog capabilities a job probably needs. Scores each group by the job words it shares,
 * rare words above common ones; the capability's own name counts double and must match at least
 * once. Returns the best few with the words that matched. An estimate for the agent to adjust,
 * not a bill of materials.
 */
export function matchInputs(text, catalog, { limit = 6, minScore = 2 } = {}) {
  const groups = catalog?.groups || [];
  const jobWords = new Set(tokenize(text));
  if (!groups.length || !jobWords.size) return [];
  const df = new Map();
  for (const g of groups) for (const w of g.words) df.set(w, (df.get(w) || 0) + 1);
  const n = groups.length;
  const scored = [];
  for (const g of groups) {
    const capWords = [...new Set(tokenize(g.capability))];
    if (!capWords.length) continue;
    const capHits = capWords.filter((w) => jobWords.has(w));
    // The capability's own name must be at least half in the job, and not only generic words.
    if (capHits.length * 2 < capWords.length || capHits.every((w) => GENERIC.has(w))) continue;
    const hits = [];
    let score = 0;
    for (const w of g.words) {
      if (!jobWords.has(w)) continue;
      const idf = Math.max(0.15, Math.log(n / (df.get(w) || 1))) * (GENERIC.has(w) ? 0.4 : 1);
      score += capWords.includes(w) ? idf * 2 : idf;
      hits.push(w);
    }
    score *= 0.6 + 0.4 * (capHits.length / capWords.length); // full-name matches first
    scored.push({ g, score: score + Math.log10(1 + g.calls) * 0.15 + Math.min(g.providers, 10) * 0.05, hits });
  }
  scored.sort((a, b) => b.score - a.score);
  const out = [];
  const sigs = new Set();
  for (const s of scored) {
    if (s.score < minScore || out.length >= limit) break;
    const sig = [...s.hits].sort().join(' ');
    if (sigs.has(sig)) continue; // a second group matched on exactly the same words adds nothing
    sigs.add(sig);
    out.push({ group: s.g, matched_on: s.hits.slice(0, 6), score: Math.round(s.score * 100) / 100 });
  }
  return out;
}

// ------------------------------------------------------------------ statistics

/** Nearest-rank percentile of sorted numbers (p in 0..1). */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/** Share of sorted values at or below x, 0..100. */
export function rankOf(sorted, x) {
  if (!sorted.length) return null;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return Math.round((lo / sorted.length) * 100);
}
