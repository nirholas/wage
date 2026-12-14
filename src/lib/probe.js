// Reliability probes for x402 endpoints. One unpaid request, the way any x402 client starts: a live
// endpoint answers 402 with its payment terms (v2: the PAYMENT-REQUIRED header, base64 JSON; v1: a
// JSON body with `accepts`). The probe never pays and never sends credentials or user data.
//
// The cron (src/cron.js) probes a few due endpoints a minute and keeps a rolling history per
// endpoint in x402_health, which the Bazaar turns into uptime, latency and price-drift signals.

import { usdcPrice } from './capability.js';
import { reliabilityOf } from './bazaar.js';
import { now } from './ids.js';
import { all, run } from './db.js';

const TIMEOUT_MS = 8000;
const MAX_BODY = 64 * 1024;
const HISTORY = 48;
const HOUR = 3600;
const UA = 'WageBazaarProbe/1 (+https://github.com/nirholas/wage; one unpaid request to read x402 terms)';

/** Hosts a probe must never reach: IP literals, localhost, private and link-local names. */
export function probeAllowed(resource) {
  let u;
  try {
    u = new URL(resource);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  // A trailing dot is the same host ('localhost.' is localhost): drop it before the checks.
  const h = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[')) return false;
  return !/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|arpa)$/.test(h);
}

async function readCapped(res) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < MAX_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(Math.min(size, MAX_BODY));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, buf.length - off);
    buf.set(c.subarray(0, take), off);
    off += take;
    if (off >= buf.length) break;
  }
  return new TextDecoder().decode(buf);
}

function b64json(s) {
  try {
    const bin = atob(s.trim().replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

/** The payment terms of a 402 response: the v2 header first, then a v1 JSON body. */
export function parseTerms(headers, body) {
  const header = headers.get('payment-required') || headers.get('x-payment-required');
  const fromHeader = header ? b64json(header) : null;
  if (Array.isArray(fromHeader?.accepts)) return fromHeader;
  try {
    const j = JSON.parse(body);
    if (Array.isArray(j?.accepts)) return j;
  } catch {}
  return null;
}

/**
 * One probe. Returns {outcome, code, ms, price}: outcome is the history character
 *   o 402 at the listed price · d 402 at another price · u 402 without readable terms
 *   r answered without asking for payment · g 404 or 410: the endpoint is gone · x error, timeout or 5xx
 */
export async function probe({ resource, method, listed_price: listed }, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!probeAllowed(resource)) return { outcome: 'x', code: null, ms: null, price: null, error: 'not probed: host not allowed' };
  const post = method && method !== 'GET' && method !== 'HEAD';
  const started = Date.now();
  let res;
  try {
    // Redirects are followed by hand so every hop passes the same host check as the listing.
    const signal = AbortSignal.timeout(timeoutMs);
    let url = resource;
    let usePost = post;
    for (let hop = 0; ; hop++) {
      res = await fetchImpl(url, {
        method: usePost ? method : 'GET',
        headers: { accept: 'application/json', 'user-agent': UA, ...(usePost ? { 'content-type': 'application/json' } : {}) },
        body: usePost ? '{}' : undefined,
        redirect: 'manual',
        signal,
      });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) break;
      res.body?.cancel().catch(() => {});
      const next = new URL(location, url).href;
      if (hop >= 3 || !probeAllowed(next)) return { outcome: 'x', code: res.status, ms: Date.now() - started, price: null, error: 'redirect not followed' };
      if (res.status !== 307 && res.status !== 308) usePost = false;
      url = next;
    }
  } catch (e) {
    return { outcome: 'x', code: null, ms: Date.now() - started, price: null, error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.message || e).slice(0, 120) };
  }
  const ms = Date.now() - started;
  if (res.status !== 402) {
    res.body?.cancel().catch(() => {});
    return { outcome: res.status >= 500 ? 'x' : res.status === 404 || res.status === 410 ? 'g' : 'r', code: res.status, ms, price: null };
  }
  const terms = parseTerms(res.headers, await readCapped(res).catch(() => ''));
  const price = terms ? usdcPrice(terms.accepts)?.micros ?? null : null;
  if (!terms || price == null) return { outcome: 'u', code: 402, ms, price: null };
  // Within 1% (or a micro-dollar) is the same price: rounding differs between facilitators.
  const same = listed == null || Math.abs(price - listed) <= Math.max(1, listed * 0.01);
  return { outcome: same ? 'o' : 'd', code: 402, ms, price };
}

/**
 * When to look again: competing offers every two days, the rest weekly; failures and price changes
 * sooner. ~17,000 watched endpoints at these intervals need about 5 probes a minute (BAZAAR_PROBES).
 */
export function nextCheck(row, outcome, t) {
  const base = row.priority >= 2 ? 48 * HOUR : 168 * HOUR;
  const wait = outcome === 'x' ? 6 * HOUR : outcome === 'd' ? 12 * HOUR : outcome === 'g' ? Math.max(base, 168 * HOUR) : base;
  // Jitter (±10%) so a batch inserted together does not stay together.
  const jitter = Math.floor((hashInt(row.uid) % 2001) / 10000 * wait) - Math.floor(wait / 10);
  return t + wait + jitter;
}

function hashInt(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Probe up to `limit` due endpoints and record the results. At most one request per host per run,
 * so a provider with hundreds of listings is never hit in parallel. Returns a report for the cron log.
 */
export async function probeDue(env, { limit = 4, fetchImpl = fetch } = {}) {
  if (limit <= 0) return { probed: 0 };
  const t = now();
  const candidates = await all(
    env.DB,
    'SELECT uid, host, resource, method, listed_price, priority, checks, history, ms_avg, last_ok_at FROM x402_health WHERE next_check_at <= ? ORDER BY next_check_at LIMIT ?',
    t, limit * 5,
  );
  const hosts = new Set();
  const due = [];
  for (const row of candidates) {
    if (due.length >= limit || hosts.has(row.host)) continue;
    hosts.add(row.host);
    due.push(row);
  }
  if (!due.length) return { probed: 0 };
  const results = await Promise.all(due.map((row) => probe(row, { fetchImpl }).catch((e) => ({ outcome: 'x', code: null, ms: null, price: null, error: String(e?.message || e) }))));
  const stmts = due.map((row, i) => {
    const r = results[i];
    const history = `${row.history || ''}${r.outcome}`.slice(-HISTORY);
    const ok = r.outcome === 'o' || r.outcome === 'd' || r.outcome === 'u';
    const msAvg = r.ms == null || !ok ? row.ms_avg : row.ms_avg == null ? r.ms : Math.round(row.ms_avg * 0.7 + r.ms * 0.3);
    return env.DB.prepare(
      `UPDATE x402_health SET checks = checks + 1, history = ?, last_code = ?, last_ms = ?, ms_avg = ?, live_price = COALESCE(?, live_price),
         last_checked_at = ?, last_ok_at = ?, next_check_at = ? WHERE uid = ?`,
    ).bind(history, r.code, r.ms, msAvg ?? null, r.price, t, ok ? t : row.last_ok_at ?? null, nextCheck(row, r.outcome, t), row.uid);
  });
  await env.DB.batch(stmts);
  const report = { probed: due.length };
  for (const r of results) report[r.outcome] = (report[r.outcome] || 0) + 1;
  return report;
}

/**
 * Hourly: reliability per provider and for the whole watch list, from x402_health, stored as one
 * row ({hosts: {host: reliability}, totals}) so list pages and the overview never scan the table.
 */
export async function rollupReliability(env) {
  const rows = await all(env.DB, 'SELECT host, history, ms_avg FROM x402_health');
  const byHost = new Map();
  for (const r of rows) {
    if (!byHost.has(r.host)) byHost.set(r.host, []);
    byHost.get(r.host).push(r);
  }
  const hosts = {};
  for (const [host, list] of byHost) {
    const rel = reliabilityOf(list);
    if (rel) hosts[host] = rel;
  }
  const all_ = reliabilityOf(rows);
  const totals = { endpoints_watched: rows.length, providers_watched: byHost.size, providers_checked: Object.keys(hosts).length, ...(all_ || { endpoints_checked: 0 }) };
  const t = now();
  await run(
    env.DB,
    "INSERT INTO intel_kv (name, version, value, updated_at) VALUES ('bazaar_reliability', ?, ?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version, value = excluded.value, updated_at = excluded.updated_at",
    t, JSON.stringify({ hosts, totals }), t,
  );
  return { hosts: Object.keys(hosts).length, checked: totals.endpoints_checked };
}
