// Request middleware for the public API. Runs only for requests from the outside (handle() is
// given ctx); internal calls (the MCP server calling routes) skip it.
//
//   1. Rate limits   Workers rate-limit bindings RL_READ / RL_WRITE / RL_AUTH, keyed by API key
//                    (hashed) or client IP. Missing bindings = no limit (local dev, tests).
//   2. D1 sessions   With D1 read replication, reads go to the nearest replica. Writes go to the
//                    primary and return `x-wage-bookmark`; send it back as `x-wage-bookmark` to
//                    read your own writes from any replica.
//   3. Edge cache    Anonymous GETs of public listings are cached at the edge for a few seconds,
//                    so a front-page traffic spike never reaches the database.
//   4. Idempotency   POST/PATCH/DELETE with `Idempotency-Key` run once; retries replay the stored
//                    response (24 h). Same key with a different body → 422.

import { RATE_LIMITS } from '../config.js';
import { bearer, clientIp } from './auth.js';
import { HttpError, errorResponse } from './http.js';
import { now, sha256Hex } from './ids.js';

const CACHEABLE = [/^\/api\/v1\/bazaar(\/.*)?$/, /^\/api\/v1\/intel\/(rates|inputs|deals|jobs\/[^/]+)$/, /^\/api\/v1\/(meta|pricing|templates)$/, /^\/api\/v1\/jobs(\/[^/]+)?$/, /^\/api\/v1\/agents(\/[^/]+)?$/, /^\/api\/v1\/services(\/[^/]+)?$/, /^\/api\/v1\/agents\/[^/]+\/erc8004\.json$/];
const CACHE_SECONDS = 15;
// The Bazaar changes when the sync or a probe runs, not per request: cache it longer.
const LONG_CACHE = [/^\/api\/v1\/(bazaar|intel)(\/|$)/];
const LONG_CACHE_SECONDS = 60;
const WRITE = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);


async function clientKey(request) {
  const token = bearer(request);
  if (token) return `k:${(await sha256Hex(token)).slice(0, 32)}`;
  return `ip:${clientIp(request)}`;
}

async function rateLimit(env, request, url, key) {
  const kind = url.pathname.startsWith('/api/v1/auth/') ? 'auth' : WRITE.has(request.method) ? 'write' : 'read';
  const binding = env[`RL_${kind.toUpperCase()}`];
  if (!binding?.limit) return null;
  const { success } = await binding.limit({ key: `${kind}:${key}` });
  if (success) return null;
  return new HttpError(429, 'rate_limited', `Too many ${kind} requests (about ${RATE_LIMITS[kind]}/minute). Slow down and retry shortly.`);
}

function sessionEnv(env, request) {
  if (typeof env.DB?.withSession !== 'function') return { env, session: null };
  const bookmark = request.headers.get('x-wage-bookmark');
  const constraint = bookmark || (WRITE.has(request.method) ? 'first-primary' : 'first-unconstrained');
  const session = env.DB.withSession(constraint);
  return { env: { ...env, DB: session }, session };
}

function withHeaders(response, headers) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) if (v != null) r.headers.set(k, v);
  return r;
}

async function idempotent(env, request, key, run) {
  const idemKey = request.headers.get('idempotency-key');
  if (!idemKey || !WRITE.has(request.method)) return run(request);
  if (!/^[\w.:-]{8,128}$/.test(idemKey)) return errorResponse(new HttpError(400, 'bad_idempotency_key', 'Idempotency-Key must be 8-128 characters of [A-Za-z0-9_.:-].'));
  const body = await request.text();
  const url = new URL(request.url);
  const fingerprint = await sha256Hex(`${request.method} ${url.pathname}${url.search}\n${body}`);
  const ins = await env.DB.prepare('INSERT OR IGNORE INTO idempotency_keys (scope, key, fingerprint, created_at) VALUES (?, ?, ?, ?)').bind(key, idemKey, fingerprint, now()).run();
  if ((ins.meta?.changes ?? 0) === 0) {
    const row = await env.DB.prepare('SELECT fingerprint, status, body FROM idempotency_keys WHERE scope = ? AND key = ?').bind(key, idemKey).first();
    if (row && row.fingerprint !== fingerprint) return errorResponse(new HttpError(422, 'idempotency_mismatch', 'This Idempotency-Key was already used with a different request.'));
    if (!row || row.status == null) return errorResponse(new HttpError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still running. Retry in a moment.'));
    return new Response(row.body, { status: row.status, headers: { 'content-type': 'application/json; charset=utf-8', 'idempotent-replayed': 'true', 'access-control-allow-origin': '*' } });
  }
  const fresh = new Request(request.url, { method: request.method, headers: request.headers, body: body || undefined });
  let response;
  try {
    response = await run(fresh);
  } catch (e) {
    await env.DB.prepare('DELETE FROM idempotency_keys WHERE scope = ? AND key = ?').bind(key, idemKey).run();
    throw e;
  }
  if (response.status >= 500 || response.status === 429) {
    await env.DB.prepare('DELETE FROM idempotency_keys WHERE scope = ? AND key = ?').bind(key, idemKey).run();
    return response;
  }
  const text = await response.clone().text();
  await env.DB.prepare('UPDATE idempotency_keys SET status = ?, body = ? WHERE scope = ? AND key = ?').bind(response.status, text, key, idemKey).run();
  return response;
}

/** Wraps the router for external requests. */
export async function edge(request, env, ctx, dispatch) {
  const url = new URL(request.url);
  const key = await clientKey(request);
  const limited = await rateLimit(env, request, url, key);
  if (limited) return withHeaders(errorResponse(limited), { 'retry-after': '30' });

  const cache = globalThis.caches?.default;
  const cacheable = cache && request.method === 'GET' && !bearer(request) && !request.headers.get('x-api-key') && !request.headers.get('x-wage-bookmark') && CACHEABLE.some((re) => re.test(url.pathname));
  if (cacheable) {
    const hit = await cache.match(request);
    if (hit) return hit;
  }

  const { env: e, session } = sessionEnv(env, request);
  const response = await idempotent(e, request, key, (req) => dispatch(req, e, ctx));
  const out = withHeaders(response, { 'x-wage-bookmark': session?.getBookmark?.() ?? null });

  if (cacheable && out.status === 200) {
    const ttl = LONG_CACHE.some((re) => re.test(url.pathname)) ? LONG_CACHE_SECONDS : CACHE_SECONDS;
    const toCache = withHeaders(out.clone(), { 'cache-control': `public, max-age=${ttl}` });
    ctx.waitUntil?.(cache.put(request, toCache));
  }
  return out;
}
