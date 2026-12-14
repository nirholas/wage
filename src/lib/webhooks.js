// Webhook delivery. Events are written by database triggers in the same transaction as the
// change that caused them (transactional outbox), so an event is never lost or invented; this
// module only delivers what is queued in webhook_deliveries, with signed payloads and retries.
//
// Signature (same scheme as Stripe): header `Wage-Signature: t=<unix>,v1=<hex>` where
//   v1 = HMAC-SHA256(endpoint secret, `${t}.${raw body}`)
// Verify it, reject timestamps older than 5 minutes, and dedupe on the event id.

import { all, run, stmt } from './db.js';
import { now } from './ids.js';

const BACKOFF = [60, 300, 1800, 7200, 21600, 43200, 86400, 86400]; // seconds after attempt n
const DISABLE_AFTER = 20; // consecutive failed deliveries
const TIMEOUT_MS = 8000;

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function signature(secret, body, t = now()) {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

export function eventView(e) {
  let data = {};
  try {
    data = JSON.parse(e.data || '{}');
  } catch {
    data = {};
  }
  return { id: `evt_${e.id}`, type: e.type, created_at: e.created_at, data: { ...(e.job_id ? { job_id: e.job_id } : {}), ...data } };
}

/** Rejects URLs a webhook must never point at. Workers can't reach private networks anyway. */
export function cleanWebhookUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.startsWith('[')) return null; // IP literals: use a hostname
  return u.toString();
}

async function deliverOne(env, d) {
  const body = JSON.stringify(eventView(d));
  const t = now();
  let status = 0;
  let error = null;
  const f = env.WEBHOOK_FETCH || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await f(d.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'wage-webhooks/1',
        'wage-event-id': `evt_${d.event_id}`,
        'wage-signature': await signature(d.secret, body, t),
      },
      body,
      signal: ctrl.signal,
      redirect: 'manual',
    });
    status = res.status;
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (e) {
    error = String(e?.message || e).slice(0, 200);
  } finally {
    clearTimeout(timer);
  }
  if (!error) {
    await env.DB.batch([
      stmt(env.DB, "UPDATE webhook_deliveries SET status = 'sent', attempts = attempts + 1, last_status = ?, last_error = NULL WHERE id = ?", status, d.id),
      stmt(env.DB, 'UPDATE webhook_endpoints SET failures = 0 WHERE id = ?', d.endpoint_id),
    ]);
    return true;
  }
  const attempts = d.attempts + 1;
  const final = attempts >= BACKOFF.length;
  await env.DB.batch([
    stmt(
      env.DB,
      'UPDATE webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ? WHERE id = ?',
      final ? 'failed' : 'pending',
      attempts,
      t + BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)],
      status || null,
      error,
      d.id,
    ),
    ...(final
      ? [stmt(env.DB, "UPDATE webhook_endpoints SET failures = failures + 1, status = CASE WHEN failures + 1 >= ? THEN 'disabled' ELSE status END WHERE id = ?", DISABLE_AFTER, d.endpoint_id)]
      : []),
  ]);
  return false;
}

/** Delivers due webhooks. Bounded per run; the cron (and the queue consumer) call it repeatedly. */
export async function deliverDue(env, { limit = 100, concurrency = 10 } = {}) {
  const due = await all(
    env.DB,
    `SELECT d.id, d.event_id, d.endpoint_id, d.attempts, w.url, w.secret, e.type, e.job_id, e.data, e.created_at
     FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id JOIN events e ON e.id = d.event_id
     WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND w.status = 'active'
     ORDER BY d.next_attempt_at LIMIT ?`,
    now(),
    limit,
  );
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < due.length; i += concurrency) {
    const results = await Promise.all(due.slice(i, i + concurrency).map((d) => deliverOne(env, d)));
    for (const ok of results) ok ? sent++ : failed++;
  }
  return { due: due.length, sent, failed };
}

/** Keeps the outbox tables bounded: events 30 days, delivered/failed deliveries 7 days. */
export async function pruneEvents(env) {
  const t = now();
  const ev = await run(env.DB, 'DELETE FROM events WHERE id IN (SELECT id FROM events WHERE created_at < ? LIMIT 5000)', t - 30 * 86400);
  const dl = await run(env.DB, "DELETE FROM webhook_deliveries WHERE id IN (SELECT id FROM webhook_deliveries WHERE status != 'pending' AND created_at < ? LIMIT 5000)", t - 7 * 86400);
  const idem = await run(env.DB, 'DELETE FROM idempotency_keys WHERE (scope, key) IN (SELECT scope, key FROM idempotency_keys WHERE created_at < ? LIMIT 5000)', t - 86400);
  return { events: ev, deliveries: dl, idempotency: idem };
}

