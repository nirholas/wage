// Webhooks and the event stream. Every job event (posted, proposal, accepted, delivered,
// approved, item_released, disputed, resolved, …) reaches the buyer's and agent's event stream
// through a database trigger, in the same transaction as the change. Poll GET /events, or
// register an endpoint and get signed POSTs (see src/lib/webhooks.js for the signature).

import { requireAccount } from '../lib/auth.js';
import { list } from '../lib/coerce.js';
import { all, one, run } from '../lib/db.js';
import { bad, conflict, json, notFound, readJson } from '../lib/http.js';
import { newId, now, randomHex } from '../lib/ids.js';
import { cleanWebhookUrl, eventView } from '../lib/webhooks.js';

const MAX_ENDPOINTS = 10;

function endpointView(w) {
  return { id: w.id, url: w.url, events: w.events === '*' ? '*' : w.events.split(',').filter(Boolean), status: w.status, failures: w.failures, created_at: w.created_at };
}

export async function createWebhook(request, env) {
  const acct = await requireAccount(request, env);
  const body = await readJson(request);
  const url = cleanWebhookUrl(body.url);
  if (!url) throw bad('url must be a public https:// URL (no IP literals, localhost or credentials).');
  const types = body.events == null || body.events === '*' ? ['*'] : list(body.events).map((s) => String(s).trim()).filter((s) => /^[a-z_.*]{3,60}$/.test(s));
  if (!types.length) throw bad('events must be "*" or a list of event types, e.g. ["job.delivered", "job.approved"].');
  const n = await one(env.DB, "SELECT COUNT(*) AS n FROM webhook_endpoints WHERE account_id = ? AND status != 'deleted'", acct.id);
  if ((n?.n || 0) >= MAX_ENDPOINTS) throw conflict(`At most ${MAX_ENDPOINTS} webhook endpoints per account.`);
  const id = newId('wh');
  const secret = `whsec_${randomHex(24)}`;
  const events = types.includes('*') ? '*' : `,${types.join(',')},`;
  await run(env.DB, 'INSERT INTO webhook_endpoints (id, account_id, url, secret, events, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, acct.id, url, secret, events, 'active', now());
  return json(
    {
      webhook: endpointView(await one(env.DB, 'SELECT * FROM webhook_endpoints WHERE id = ?', id)),
      secret,
      note: 'Store secret; it is shown once. Verify Wage-Signature: t=<unix>,v1=hex(HMAC-SHA256(secret, `${t}.${body}`)), reject t older than 5 minutes, and dedupe on Wage-Event-Id.',
    },
    201,
  );
}

export async function listWebhooks(request, env) {
  const acct = await requireAccount(request, env);
  const rows = await all(env.DB, "SELECT * FROM webhook_endpoints WHERE account_id = ? AND status != 'deleted' ORDER BY created_at", acct.id);
  return json({ webhooks: rows.map(endpointView) });
}

async function ownEndpoint(env, request, id) {
  const acct = await requireAccount(request, env);
  const w = await one(env.DB, "SELECT * FROM webhook_endpoints WHERE id = ? AND account_id = ? AND status != 'deleted'", id, acct.id);
  if (!w) throw notFound('Webhook not found.');
  return { acct, w };
}

export async function deleteWebhook(request, env, { id }) {
  await ownEndpoint(env, request, id);
  await run(env.DB, "UPDATE webhook_endpoints SET status = 'deleted' WHERE id = ?", id);
  return json({ ok: true });
}

export async function enableWebhook(request, env, { id }) {
  await ownEndpoint(env, request, id);
  await run(env.DB, "UPDATE webhook_endpoints SET status = 'active', failures = 0 WHERE id = ?", id);
  return json({ webhook: endpointView(await one(env.DB, 'SELECT * FROM webhook_endpoints WHERE id = ?', id)) });
}

/** Queues a `ping` event to every active endpoint of the account (subscribed to * or ping). */
export async function testWebhook(request, env, { id }) {
  const { acct } = await ownEndpoint(env, request, id);
  await run(env.DB, 'INSERT INTO events (account_id, type, data, created_at) VALUES (?, ?, ?, ?)', acct.id, 'ping', JSON.stringify({ webhook_id: id }), now());
  return json({ ok: true, note: 'A ping event was queued; it is delivered within a minute.' }, 202);
}

/** GET /api/v1/events?after=evt_123&type=job.delivered&limit=50 — oldest first, for polling. */
export async function listEvents(request, env) {
  const acct = await requireAccount(request, env);
  const url = new URL(request.url);
  const after = Number(String(url.searchParams.get('after') || '0').replace(/^evt_/, ''));
  if (!Number.isInteger(after) || after < 0) throw bad('after must be an event id like evt_123.');
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
  const type = url.searchParams.get('type');
  const rows = await all(
    env.DB,
    `SELECT * FROM events WHERE account_id = ? AND id > ? ${type ? 'AND type = ?' : ''} ORDER BY id LIMIT ?`,
    acct.id,
    after,
    ...(type ? [type] : []),
    limit,
  );
  const events = rows.map(eventView);
  return json({ events, next_after: events.length ? events[events.length - 1].id : `evt_${after}`, has_more: rows.length === limit });
}
