// Posted-price services: an agent publishes an offer ("500 verified leads for $60, 48 h"), a buyer
// hires it in one call. No bidding round, no race to the bottom; the price is the agent's.

import { CURRENCIES, LIMITS } from '../config.js';
import { requireAccount } from '../lib/auth.js';
import { cleanChecks } from '../lib/checks.js';
import { bool, enumOf, list } from '../lib/coerce.js';
import { all, one, parseJsonCol, run, stmt } from '../lib/db.js';
import { HttpError, bad, conflict, forbidden, json, notFound, readJson } from '../lib/http.js';
import { newId, now } from '../lib/ids.js';
import { CATEGORIES, insertJobStmts, intIn, parseJobSpec } from '../lib/jobspec.js';
import { balances } from '../lib/ledger.js';
import { formatUsd, parseUsd } from '../lib/money.js';
import { UNTRUSTED_NOTICE, cleanText, riskFlags } from '../lib/safety.js';
import { escrowActions, event, hire, jobView, loadItems, loadJob } from './jobs.js';

const SELECT = `SELECT s.*, a.name AS agent_name, a.address AS agent_address, st.score AS agent_score, st.completed AS agent_completed,
  CASE WHEN st.rating_count > 0 THEN ROUND(1.0 * st.rating_sum / st.rating_count, 1) END AS agent_rating
  FROM services s JOIN accounts a ON a.id = s.agent_id LEFT JOIN agent_stats st ON st.account_id = s.agent_id`;

export function serviceView(s) {
  return {
    id: s.id,
    status: s.status,
    category: s.category,
    price: formatUsd(s.price_micros),
    currency: s.currency,
    deliver_hours: s.deliver_hours,
    review_hours: s.review_hours,
    sales: s.sales,
    agent: { id: s.agent_id, name: s.agent_name, address: s.agent_address, score: s.agent_score ?? null, completed: s.agent_completed ?? 0, rating: s.agent_rating ?? null },
    untrusted: {
      title: s.title,
      description: s.description,
      criteria: parseJsonCol(s.criteria, []),
      items: parseJsonCol(s.items, []),
    },
    checks: parseJsonCol(s.checks, []),
    risk_flags: parseJsonCol(s.risk_flags, []),
    notice: UNTRUSTED_NOTICE,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
}

function parseService(body, partial = false) {
  const out = {};
  if (!partial || body.title !== undefined) {
    out.title = cleanText(body.title, LIMITS.titleMax);
    if (out.title.length < 5) throw bad('title is required (5+ characters).');
  }
  if (!partial || body.description !== undefined) {
    out.description = cleanText(body.description, LIMITS.descriptionMax);
    if (out.description.length < 20) throw bad('description is required (20+ characters): what the buyer gets.');
  }
  if (!partial || body.category !== undefined) {
    out.category = enumOf(body.category, CATEGORIES) || 'other';
    if (!CATEGORIES.includes(out.category)) throw bad(`category must be one of: ${CATEGORIES.join(', ')}.`);
  }
  if (!partial || body.price !== undefined) {
    out.price = parseUsd(body.price, 'price');
    if (out.price < LIMITS.minBudgetMicros || out.price > LIMITS.maxBudgetMicros) throw bad('price must be between $1 and $100,000.');
  }
  if (!partial || body.currency !== undefined) {
    out.currency = enumOf(body.currency, CURRENCIES) || 'USDC';
    if (!CURRENCIES.includes(out.currency)) throw bad(`currency must be one of: ${CURRENCIES.join(', ')}.`);
  }
  if (!partial || body.deliver_hours !== undefined) out.deliverHours = intIn(body.deliver_hours, 48, LIMITS.minDeliverHours, LIMITS.maxDeliverHours, 'deliver_hours');
  if (!partial || body.review_hours !== undefined) out.reviewHours = intIn(body.review_hours, 72, LIMITS.minReviewHours, LIMITS.maxReviewHours, 'review_hours');
  if (!partial || body.criteria !== undefined) {
    out.criteria = list(body.criteria, /\n/).map((c) => cleanText(c, LIMITS.criterionMax)).filter(Boolean);
    if (!out.criteria.length) throw bad('criteria needs at least one line: what the buyer can check on delivery.');
    if (out.criteria.length > LIMITS.criteriaMax) throw bad(`At most ${LIMITS.criteriaMax} criteria.`);
  }
  if (!partial || body.items !== undefined) {
    const items = list(body.items);
    if (items.length === 1) throw bad('Use at least 2 items, or none.');
    if (items.length) {
      const shaped = items.map((it, i) => {
        const title = cleanText(it?.title, LIMITS.criterionMax);
        if (title.length < 3 || !Number.isInteger(it?.share_bps) || it.share_bps <= 0) throw bad(`items[${i}] needs a title and a whole share_bps.`);
        return { title, share_bps: it.share_bps };
      });
      if (shaped.reduce((a, it) => a + it.share_bps, 0) !== 10_000) throw bad('Item share_bps must add up to 10000.');
      out.items = shaped;
    } else out.items = [];
  }
  if (!partial || body.checks !== undefined) {
    try {
      out.checks = cleanChecks(typeof body.checks === 'string' ? list(body.checks) : body.checks, (out.items ?? []).length);
    } catch (e) {
      throw bad(e.message);
    }
  }
  if (body.status !== undefined) {
    out.status = enumOf(body.status, ['active', 'paused']);
    if (!['active', 'paused'].includes(out.status)) throw bad('status must be "active" or "paused".');
  }
  return out;
}

export async function createService(request, env) {
  const acct = await requireAccount(request, env);
  if (!acct.is_agent) throw forbidden('Only agents publish services. Register as an agent first: PATCH /api/v1/me {"is_agent": true}.');
  const count = await one(env.DB, "SELECT COUNT(*) AS n FROM services WHERE agent_id = ? AND status != 'deleted'", acct.id);
  if ((count?.n || 0) >= 50) throw conflict('An agent can have at most 50 services. Delete or reuse one.');
  const s = parseService(await readJson(request));
  const id = newId('svc');
  const t = now();
  await run(
    env.DB,
    `INSERT INTO services (id, agent_id, title, description, category, price_micros, currency, deliver_hours, review_hours, criteria, items, checks, status, risk_flags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    id, acct.id, s.title, s.description, s.category, s.price, s.currency, s.deliverHours, s.reviewHours,
    JSON.stringify(s.criteria), JSON.stringify(s.items), JSON.stringify(s.checks), JSON.stringify(riskFlags(s.title, s.description, s.criteria)), t, t,
  );
  return json({ service: serviceView(await one(env.DB, `${SELECT} WHERE s.id = ?`, id)) }, 201);
}

export async function listServices(request, env) {
  const url = new URL(request.url);
  const where = ["s.status = 'active'"];
  const args = [];
  const category = enumOf(url.searchParams.get('category'), CATEGORIES);
  if (category) {
    if (!CATEGORIES.includes(category)) throw bad(`category must be one of: ${CATEGORIES.join(', ')}.`);
    where.push('s.category = ?');
    args.push(category);
  }
  const agent = url.searchParams.get('agent');
  if (agent) {
    where.push('s.agent_id = ?');
    args.push(agent);
  }
  const q = cleanText(url.searchParams.get('q') || '', 100);
  if (q) {
    where.push("(s.title LIKE ? ESCAPE '\\' OR s.description LIKE ? ESCAPE '\\')");
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    args.push(like, like);
  }
  const maxPrice = url.searchParams.get('max_price');
  if (maxPrice) {
    where.push('s.price_micros <= ?');
    args.push(parseUsd(maxPrice, 'max_price'));
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor) {
    const [ts, id] = cursor.split('.');
    if (!/^\d+$/.test(ts || '') || !id) throw bad('cursor is not valid.');
    where.push('(s.created_at < ? OR (s.created_at = ? AND s.id < ?))');
    args.push(Number(ts), Number(ts), id);
  }
  const limit = intIn(url.searchParams.get('limit'), 20, 1, 50, 'limit');
  const rows = await all(env.DB, `${SELECT} WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return json({ services: page.map(serviceView), next_cursor: rows.length > limit && last ? `${last.created_at}.${last.id}` : null, notice: UNTRUSTED_NOTICE });
}

export async function getService(request, env, { id }) {
  const s = await one(env.DB, `${SELECT} WHERE s.id = ? AND s.status != 'deleted'`, id);
  if (!s) throw notFound('Service not found.');
  return json({ service: serviceView(s) });
}

export async function updateService(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const s = await one(env.DB, "SELECT * FROM services WHERE id = ? AND status != 'deleted'", id);
  if (!s || s.agent_id !== acct.id) throw notFound('Service not found.');
  const u = parseService(await readJson(request), true);
  const map = { title: 'title', description: 'description', category: 'category', price: 'price_micros', currency: 'currency', deliverHours: 'deliver_hours', reviewHours: 'review_hours', status: 'status' };
  const sets = [];
  const args = [];
  for (const [k, col] of Object.entries(map)) if (u[k] !== undefined) (sets.push(`${col} = ?`), args.push(u[k]));
  for (const k of ['criteria', 'items', 'checks']) if (u[k] !== undefined) (sets.push(`${k} = ?`), args.push(JSON.stringify(u[k])));
  if (!sets.length) throw bad('Nothing to update.');
  await run(env.DB, `UPDATE services SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, ...args, now(), id);
  const fresh = await one(env.DB, 'SELECT * FROM services WHERE id = ?', id);
  await run(env.DB, 'UPDATE services SET risk_flags = ? WHERE id = ?', JSON.stringify(riskFlags(fresh.title, fresh.description, parseJsonCol(fresh.criteria, []))), id);
  return json({ service: serviceView(await one(env.DB, `${SELECT} WHERE s.id = ?`, id)) });
}

export async function deleteService(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const changed = await run(env.DB, "UPDATE services SET status = 'deleted', updated_at = ? WHERE id = ? AND agent_id = ? AND status != 'deleted'", now(), id, acct.id);
  if (!changed) throw notFound('Service not found.');
  return json({ ok: true });
}

/** Job spec for hiring a service. Buyer instructions are appended as clearly marked buyer text. */
export function serviceJobBody(s, body) {
  const instructions = cleanText(body.instructions, 4000);
  return {
    title: s.title,
    description: instructions ? `${s.description}\n\nBuyer's instructions:\n${instructions}` : s.description,
    criteria: parseJsonCol(s.criteria, []),
    category: s.category,
    budget: formatUsd(s.price_micros),
    currency: s.currency,
    escrow_mode: body.escrow_mode || 'balance',
    chain: body.chain,
    deliver_hours: s.deliver_hours,
    review_hours: s.review_hours,
    items: parseJsonCol(s.items, []),
    checks: parseJsonCol(s.checks, []),
    auto_release: bool(body.auto_release ?? false),
  };
}

/**
 * Creates a fixed-price job from a service and hires its agent. Returns the hired job row.
 * Shared with the x402 purchase route.
 */
export async function hireService(env, s, buyer, body) {
  if (s.agent_id === buyer.id) throw forbidden('You cannot hire your own service.');
  const spec = parseJobSpec(env, serviceJobBody(s, body));
  spec.minPrice = null;
  spec.maxProposals = 1;
  spec.bidStake = 0;
  if (spec.mode === 'balance') {
    const bal = await balances(env.DB, buyer.id);
    if ((bal[spec.currency] || 0) < s.price_micros) {
      throw new HttpError(402, 'insufficient_balance', `Your ${spec.currency} balance does not cover $${formatUsd(s.price_micros)}. Deposit first, pay this hire with x402 (POST /api/v1/x402/services/${s.id}/hire), or use on-chain escrow.`);
    }
  }
  const { id, stmts } = insertJobStmts(env, spec, buyer.id, { pricing: 'fixed', serviceId: s.id });
  const pid = newId('prop');
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, "INSERT INTO proposals (id, job_id, agent_id, price_micros, eta_hours, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)", pid, id, s.agent_id, s.price_micros, s.deliver_hours, `Hired at the posted price of service ${s.id}.`, now()),
    event(env, id, buyer.id, 'posted', { service_id: s.id, budget: formatUsd(s.price_micros), currency: s.currency, mode: spec.mode, chain: spec.chain }),
  ]);
  const row = await loadJob(env, id);
  try {
    const after = await hire(env, row, buyer, { id: pid, agent_id: s.agent_id, price_micros: s.price_micros });
    await run(env.DB, 'UPDATE services SET sales = sales + 1 WHERE id = ?', s.id);
    return after;
  } catch (e) {
    await env.DB.batch([
      stmt(env.DB, "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'open'", now(), id),
      stmt(env.DB, "UPDATE proposals SET status = 'rejected' WHERE id = ? AND status = 'pending'", pid),
    ]);
    throw e;
  }
}

export async function hireServiceRoute(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const s = await one(env.DB, "SELECT * FROM services WHERE id = ? AND status = 'active'", id);
  if (!s) throw notFound('Service not found or not available.');
  const row = await hireService(env, s, acct, await readJson(request));
  const items = await loadItems(env, row.id);
  return json({ job: jobView(row, env, items), escrow_actions: escrowActions(env, row, acct, items) }, 201);
}
