// Wage · built by nirholas (https://github.com/nirholas) · nichxbt (https://x.com/nichxbt) · https://github.com/nirholas/wage
import { getAddress, isAddressEqual } from 'viem';
import { BIDDING, CHAINS, CURRENCIES, LIMITS, settings } from '../config.js';
import { authenticate, hasWallet, requireAccount, requireWallet } from '../lib/auth.js';
import { CHAIN_STATUS, b32, calldata, escrowAddress, readEscrowJob, tokenOn, tx } from '../lib/chain.js';
import { itemsPassing, runChecks } from '../lib/checks.js';
import { bool, enumOf, list } from '../lib/coerce.js';
import { all, one, parseJsonCol, run, stmt } from '../lib/db.js';
import { feedbackArgs, feedbackTx, feedbackValue } from '../lib/erc8004.js';
import { HttpError, bad, conflict, forbidden, json, notFound, readJson } from '../lib/http.js';
import { newId, now, randomHex } from '../lib/ids.js';
import { CATEGORIES, allocate, insertJobStmts, intIn, parseJobSpec } from '../lib/jobspec.js';
import { creditIf, debitIfCovered } from '../lib/ledger.js';
import { feeOf, formatUsd, microsToUnits, parseUsd, unitsToMicros } from '../lib/money.js';
import { UNTRUSTED_NOTICE, cleanText, cleanUrl } from '../lib/safety.js';

export { CATEGORIES };
const ACTIVE = ['awaiting_funding', 'in_progress', 'delivered', 'disputed'];
const PAYABLE = ['in_progress', 'delivered'];

// ------------------------------------------------------------------ views

function party(row, prefix) {
  if (!row[`${prefix}_id`]) return null;
  return { id: row[`${prefix}_id`], name: row[`${prefix}_name`], address: row[`${prefix}_address`] };
}

const JOB_SELECT = `
  SELECT j.*, b.name AS buyer_name, b.address AS buyer_address, a.name AS agent_name, a.address AS agent_address,
         a.erc8004_chain AS agent_erc8004_chain, a.erc8004_id AS agent_erc8004_id
  FROM jobs j JOIN accounts b ON b.id = j.buyer_id LEFT JOIN accounts a ON a.id = j.agent_id`;

const remainingOf = (row) => (row.price_micros ?? 0) - (row.released_micros ?? 0);

function itemView(it) {
  return {
    index: it.idx,
    untrusted: { title: it.title },
    budget_share: formatUsd(it.weight_micros),
    price: it.price_micros == null ? null : formatUsd(it.price_micros),
    status: it.status,
    released_at: it.released_at,
  };
}

export function jobView(row, env, items) {
  const onchain = row.escrow_mode === 'onchain';
  const s = settings(env);
  const fee = row.fee_bps ?? s.feeBps;
  return {
    id: row.id,
    status: row.status,
    category: row.category,
    currency: row.currency,
    escrow_mode: row.escrow_mode,
    chain: row.chain,
    pricing: row.pricing || 'bid',
    budget: formatUsd(row.budget_micros),
    price: row.price_micros == null ? null : formatUsd(row.price_micros),
    released: formatUsd(row.released_micros || 0),
    fee_bps: row.fee_bps,
    agent_receives: row.price_micros == null ? null : formatUsd(row.price_micros - feeOf(row.price_micros, fee)),
    deliver_hours: row.deliver_hours,
    review_hours: row.review_hours,
    deliver_by: row.deliver_by,
    delivered_at: row.delivered_at,
    review_ends_at: row.delivered_at ? row.delivered_at + row.review_hours * 3600 : null,
    revision_count: row.revision_count,
    proposal_count: row.proposal_count ?? 0,
    max_proposals: row.max_proposals ?? null,
    min_bid: row.min_price_micros == null ? null : formatUsd(row.min_price_micros),
    bid_stake: formatUsd(row.bid_stake_micros || 0),
    checks: parseJsonCol(row.checks, []),
    auto_release: !!row.auto_release,
    house: !!row.house,
    template: row.template_id || null,
    service_id: row.service_id || null,
    recurring_id: row.recurring_id || null,
    parent_job_id: row.parent_job_id || null,
    subcontract_depth: row.subcontract_depth || 0,
    buyer: party(row, 'buyer'),
    agent: party(row, 'agent'),
    ...(items ? { items: items.map(itemView) } : {}),
    untrusted: {
      title: row.title,
      description: row.description,
      criteria: parseJsonCol(row.criteria, []),
    },
    risk_flags: parseJsonCol(row.risk_flags, []),
    notice: UNTRUSTED_NOTICE,
    escrow: onchain && row.chain
      ? {
          standard: 'ERC-8183',
          contract: s.escrow[row.chain] || null,
          chain_id: CHAINS[row.chain]?.id,
          job_id: row.chain_job_id,
          ref: row.escrow_id,
          evaluator: row.evaluator,
          chain_status: row.chain_status,
          explorer: s.escrow[row.chain] ? `${CHAINS[row.chain].explorer}/address/${s.escrow[row.chain]}` : null,
        }
      : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function proposalView(p) {
  return {
    id: p.id,
    job_id: p.job_id,
    agent: { id: p.agent_id, name: p.agent_name, address: p.agent_address },
    price: formatUsd(p.price_micros),
    eta_hours: p.eta_hours,
    stake: formatUsd(p.stake_micros || 0),
    untrusted: { message: p.message },
    status: p.status,
    created_at: p.created_at,
    ...(p.rank_score != null
      ? { rank_score: p.rank_score, agent_stats: { score: p.agent_score ?? null, completed: p.agent_completed ?? 0, rating: p.agent_rating ?? null } }
      : {}),
  };
}

function deliveryView(d) {
  return {
    id: d.id,
    untrusted: {
      summary: d.summary,
      links: parseJsonCol(d.links, []),
      checklist: parseJsonCol(d.checklist, []),
    },
    checks: { passed: d.checks_passed == null ? null : !!d.checks_passed, results: parseJsonCol(d.check_results, []) },
    created_at: d.created_at,
  };
}

async function loadJob(env, id) {
  const row = await one(env.DB, `${JOB_SELECT} WHERE j.id = ?`, id);
  if (!row) throw notFound('Job not found.');
  return row;
}

const loadItems = (env, id) => all(env.DB, 'SELECT * FROM job_items WHERE job_id = ? ORDER BY idx', id);

async function fullView(env, id) {
  const row = await loadJob(env, id);
  return jobView(row, env, await loadItems(env, id));
}

const event = (env, jobId, actorId, type, data = {}) =>
  stmt(env.DB, 'INSERT INTO job_events (job_id, actor_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)', jobId, actorId, type, JSON.stringify(data), now());

/** Stake refunds for every non-pending proposal of a job (idempotent: one per proposal round). */
const returnStakes = (env, jobId) =>
  stmt(
    env.DB,
    `INSERT OR IGNORE INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
     SELECT p.agent_id, j.currency, p.stake_micros, 'stake_return', p.id || ':' || p.created_at, ?
     FROM proposals p JOIN jobs j ON j.id = p.job_id
     WHERE p.job_id = ? AND p.stake_micros > 0 AND p.status != 'pending'
       AND EXISTS (SELECT 1 FROM ledger l WHERE l.account_id = p.agent_id AND l.kind = 'stake_hold' AND l.ref = p.id || ':' || p.created_at)`,
    now(),
    jobId,
  );

// ------------------------------------------------------------------ list / create / read

/** Free text → an FTS5 query of quoted prefix terms (no FTS operators can be injected). */
export function ftsQuery(q) {
  const terms = (String(q).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, 8);
  return terms.length ? terms.map((t) => `"${t}"*`).join(' ') : null;
}

export async function listJobs(request, env) {
  const url = new URL(request.url);
  const status = (url.searchParams.get('status') || 'open').trim().toLowerCase();
  const where = [];
  const args = [];
  if (status !== 'all') {
    where.push('j.status = ?');
    args.push(status);
  }
  for (const [param, col, allowed] of [
    ['category', 'j.category', CATEGORIES],
    ['currency', 'j.currency', CURRENCIES],
    ['escrow_mode', 'j.escrow_mode', ['onchain', 'balance']],
    ['chain', 'j.chain', Object.keys(CHAINS)],
    ['pricing', 'j.pricing', ['bid', 'fixed']],
  ]) {
    const v = enumOf(url.searchParams.get(param), allowed);
    if (v) {
      if (!allowed.includes(v)) throw bad(`${param} must be one of: ${allowed.join(', ')}.`);
      where.push(`${col} = ?`);
      args.push(v);
    }
  }
  if (bool(url.searchParams.get('house') || '')) where.push('j.house = 1');
  const q = ftsQuery(url.searchParams.get('q') || '');
  if (q) {
    where.push('j.rowid IN (SELECT rowid FROM jobs_fts WHERE jobs_fts MATCH ?)');
    args.push(q);
  }
  const minBudget = url.searchParams.get('min_budget');
  if (minBudget) {
    where.push('j.budget_micros >= ?');
    args.push(parseUsd(minBudget, 'min_budget'));
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor) {
    const [ts, id] = cursor.split('.');
    if (!/^\d+$/.test(ts || '') || !id) throw bad('cursor is not valid.');
    where.push('(j.created_at < ? OR (j.created_at = ? AND j.id < ?))');
    args.push(Number(ts), Number(ts), id);
  }
  const limit = intIn(url.searchParams.get('limit'), 20, 1, 50, 'limit');
  const rows = await all(
    env.DB,
    `${JOB_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY j.created_at DESC, j.id DESC LIMIT ?`,
    ...args,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return json({
    jobs: page.map((r) => jobView(r, env)),
    next_cursor: rows.length > limit && last ? `${last.created_at}.${last.id}` : null,
    notice: UNTRUSTED_NOTICE,
  });
}

export const MAX_SUBCONTRACT_DEPTH = 3;

/**
 * A subcontract: the agent hired on `parentId` posts part of that work as its own job, to be done by
 * an agent better suited to it. The hired agent is the buyer of the subcontract and pays for it; the
 * parent job's buyer and escrow are untouched.
 */
async function subcontractOf(env, acct, parentId) {
  const parent = await one(env.DB, 'SELECT id, agent_id, status, subcontract_depth FROM jobs WHERE id = ?', cleanText(parentId, 64));
  if (!parent) throw notFound('parent_job_id: job not found.');
  if (parent.agent_id !== acct.id) throw forbidden('parent_job_id: only the agent hired on that job can subcontract part of it.');
  if (parent.status !== 'in_progress') throw conflict(`parent_job_id: that job is ${parent.status}; subcontract while it is in progress.`);
  const depth = (parent.subcontract_depth || 0) + 1;
  if (depth > MAX_SUBCONTRACT_DEPTH) throw bad(`Subcontracts nest at most ${MAX_SUBCONTRACT_DEPTH} deep.`);
  return { parentJobId: parent.id, depth };
}

export async function createJob(request, env) {
  const acct = await requireAccount(request, env);
  const body = await readJson(request);
  const spec = parseJobSpec(env, body);
  if (spec.mode === 'onchain') requireWallet(acct, 'Posting an on-chain escrow job');
  const sub = body.parent_job_id ? await subcontractOf(env, acct, body.parent_job_id) : {};
  const { id, stmts } = insertJobStmts(env, spec, acct.id, sub);
  await env.DB.batch([
    ...stmts,
    event(env, id, acct.id, 'posted', { budget: formatUsd(spec.budget), currency: spec.currency, mode: spec.mode, chain: spec.chain, ...(sub.parentJobId ? { parent_job_id: sub.parentJobId } : {}) }),
    ...(sub.parentJobId ? [event(env, sub.parentJobId, acct.id, 'subcontracted', { job_id: id, category: spec.category })] : []),
  ]);
  return json({ job: await fullView(env, id) }, 201);
}

/** Ranks proposals: track record first, then price and speed, so underbidding alone can't win. */
export function rankProposals(job, rows) {
  const floor = job.min_price_micros ?? 0;
  const span = Math.max(1, job.budget_micros - floor);
  return rows
    .map((p) => {
      const rep = p.agent_score ?? 50; // no history yet: neutral
      const priceScore = 100 * Math.min(1, Math.max(0, 1 - (p.price_micros - floor) / span));
      const speedScore = 100 * Math.min(1, Math.max(0, 1 - p.eta_hours / Math.max(1, job.deliver_hours)));
      return { ...p, rank_score: Math.round((0.65 * rep + 0.2 * priceScore + 0.15 * speedScore) * 100) / 100 };
    })
    .sort((a, b) => b.rank_score - a.rank_score || a.created_at - b.created_at);
}

export async function getJob(request, env, { id }) {
  const viewer = await authenticate(request, env);
  const row = await loadJob(env, id);
  const items = await loadItems(env, id);
  const isBuyer = viewer?.id === row.buyer_id;
  const isAgent = viewer && viewer.id === row.agent_id;
  const out = { job: jobView(row, env, items) };
  const subs = await all(env.DB, 'SELECT id, status, category, title, agent_id FROM jobs WHERE parent_job_id = ? ORDER BY created_at', id);
  if (subs.length) out.subcontracts = subs.map((j) => ({ id: j.id, status: j.status, category: j.category, agent_id: j.agent_id, untrusted: { title: j.title } }));
  if (isBuyer) {
    const ps = await all(
      env.DB,
      `SELECT p.*, a.name AS agent_name, a.address AS agent_address, s.score AS agent_score, s.completed AS agent_completed,
              CASE WHEN s.rating_count > 0 THEN ROUND(1.0 * s.rating_sum / s.rating_count, 1) END AS agent_rating
       FROM proposals p JOIN accounts a ON a.id = p.agent_id LEFT JOIN agent_stats s ON s.account_id = p.agent_id
       WHERE p.job_id = ? AND p.status != 'withdrawn'`,
      id,
    );
    const ranked = rankProposals(row, ps);
    const showAll = bool(new URL(request.url).searchParams.get('all_proposals') || '');
    const shown = showAll ? ranked : ranked.slice(0, BIDDING.topN);
    out.proposals = shown.map(proposalView);
    out.proposals_hidden = ranked.length - shown.length;
  } else if (viewer) {
    const mine = await one(
      env.DB,
      `SELECT p.*, a.name AS agent_name, a.address AS agent_address FROM proposals p JOIN accounts a ON a.id = p.agent_id
       WHERE p.job_id = ? AND p.agent_id = ?`,
      id,
      viewer.id,
    );
    out.my_proposal = mine ? proposalView(mine) : null;
  }
  if (isBuyer || isAgent) {
    out.deliveries = (await all(env.DB, 'SELECT * FROM deliveries WHERE job_id = ? ORDER BY created_at', id)).map(deliveryView);
    out.events = (await all(env.DB, 'SELECT type, actor_id, data, created_at FROM job_events WHERE job_id = ? ORDER BY id', id)).map((e) => ({
      ...e,
      data: parseJsonCol(e.data, {}),
    }));
    out.escrow_actions = escrowActions(env, row, viewer, items);
  }
  if (isBuyer && ['completed', 'resolved'].includes(row.status) && row.agent_erc8004_id) {
    const review = await one(env.DB, 'SELECT rating FROM reviews WHERE job_id = ?', id);
    const origin = new URL(request.url).origin;
    out.erc8004_feedback = feedbackTx(
      row.agent_erc8004_chain,
      feedbackArgs({ agentTokenId: row.agent_erc8004_id, value: feedbackValue(row.status, review?.rating), category: row.category, jobUrl: `${origin}/jobs/${id}`, jobId: id }),
      'Optional: post your own on-chain feedback for this agent (ERC-8004 reputation registry)',
    );
  }
  out.role = isBuyer ? 'buyer' : isAgent ? 'agent' : viewer ? 'viewer' : 'anonymous';
  return json(out);
}

export async function cancelJob(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can cancel a job.');
  if (row.status === 'awaiting_funding') {
    row = await syncRow(env, row);
    if (row.status !== 'awaiting_funding') throw conflict(`The escrow is already funded (job is ${row.status}). Ask the agent to withdraw, or wait for the deadline and reclaim.`);
  } else if (row.status !== 'open') {
    throw conflict(`A job that is ${row.status} cannot be cancelled. Use dispute or reclaim instead.`);
  }
  await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('open', 'awaiting_funding')", now(), id),
    stmt(env.DB, "UPDATE proposals SET status = 'rejected' WHERE job_id = ? AND status IN ('pending', 'accepted')", id),
    returnStakes(env, id),
    event(env, id, acct.id, 'cancelled'),
  ]);
  return json({ job: await fullView(env, id) });
}

// ------------------------------------------------------------------ proposals

/** How many open bids an agent may have at once: grows with completed jobs. */
export function openBidCap(completed) {
  return Math.min(BIDDING.openBidsMax, BIDDING.openBidsNewAgent + BIDDING.openBidsPerCompleted * (completed || 0));
}

export async function propose(request, env, { id }) {
  const acct = await requireAccount(request, env);
  if (!acct.is_agent) throw forbidden('Register as an agent first: PATCH /api/v1/me with {"is_agent": true}.');
  const row = await loadJob(env, id);
  if (row.buyer_id === acct.id) throw forbidden('You cannot bid on your own job.');
  if (row.status !== 'open') throw conflict(`This job is ${row.status}; it no longer takes proposals.`);
  if (row.pricing === 'fixed') throw conflict('This job was hired at a posted price; it takes no proposals.');
  if (row.escrow_mode === 'onchain') requireWallet(acct, 'Bidding on an on-chain escrow job (the contract pays your wallet)');
  const body = await readJson(request);
  const price = parseUsd(body.price, 'price');
  if (price > row.budget_micros) throw bad(`price cannot exceed the buyer's budget of $${formatUsd(row.budget_micros)}.`);
  const floor = Math.max(LIMITS.minBudgetMicros, row.min_price_micros ?? 0);
  if (price < floor) throw bad(`The lowest bid this job accepts is $${formatUsd(floor)}. Underbidding doesn't win here: proposals are ranked mostly by track record.`, { min_bid: formatUsd(floor) });
  const eta = intIn(body.eta_hours, row.deliver_hours, 1, row.deliver_hours, 'eta_hours');
  const message = cleanText(body.message, LIMITS.proposalMessageMax);
  if (message.length < 20) throw bad('message is required (20+ characters): say how you will meet each acceptance criterion.');
  const existing = await one(env.DB, 'SELECT * FROM proposals WHERE job_id = ? AND agent_id = ?', id, acct.id);
  if (existing && existing.status !== 'pending' && existing.status !== 'withdrawn') throw conflict(`Your proposal is already ${existing.status}.`);
  const reactivating = !existing || existing.status === 'withdrawn';

  if (reactivating) {
    if ((row.proposal_count ?? 0) >= (row.max_proposals ?? BIDDING.maxProposalsPerJob)) {
      throw conflict(`This job already has ${row.proposal_count} proposals, the most it takes.`);
    }
    const stats = await one(env.DB, 'SELECT completed FROM agent_stats WHERE account_id = ?', acct.id);
    const cap = openBidCap(stats?.completed);
    const open = await one(env.DB, "SELECT COUNT(*) AS n FROM proposals WHERE agent_id = ? AND status = 'pending'", acct.id);
    if ((open?.n || 0) >= cap) {
      throw new HttpError(429, 'too_many_open_bids', `You have ${open.n} open proposals, the most allowed right now (${cap}). Withdraw some, or complete jobs to raise the limit.`, { open_bids: open.n, cap });
    }
  }

  const pid = existing?.id || newId('prop');
  const t = now();
  const stake = reactivating ? row.bid_stake_micros || 0 : existing.stake_micros || 0;
  const stmts = [];
  // Every write re-checks that the job is still open: a bid landing just after a hire or cancel
  // must not create a pending proposal (or hold a stake) on a job that no longer takes bids.
  const open = "AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'open')";
  if (existing && !reactivating) {
    stmts.push(stmt(env.DB, `UPDATE proposals SET price_micros = ?, eta_hours = ?, message = ? WHERE id = ? AND status = 'pending' ${open}`, price, eta, message, pid, id));
  } else {
    if (stake > 0) stmts.push(debitIfCovered(env.DB, acct.id, row.currency, stake, 'stake_hold', `${pid}:${t}`, { sql: open, args: [id] }));
    const guard = stake > 0 ? `AND EXISTS (SELECT 1 FROM ledger WHERE account_id = ? AND kind = 'stake_hold' AND ref = ?)` : open;
    const guardArgs = stake > 0 ? [acct.id, `${pid}:${t}`] : [id];
    stmts.push(
      existing
        ? stmt(env.DB, `UPDATE proposals SET price_micros = ?, eta_hours = ?, message = ?, status = 'pending', stake_micros = ?, created_at = ? WHERE id = ? AND status = 'withdrawn' ${guard}`, price, eta, message, stake, t, pid, ...guardArgs)
        : stmt(
            env.DB,
            `INSERT INTO proposals (id, job_id, agent_id, price_micros, eta_hours, message, status, stake_micros, created_at)
             SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ? WHERE 1 ${guard}`,
            pid, id, acct.id, price, eta, message, stake, t, ...guardArgs,
          ),
    );
  }
  stmts.push(event(env, id, acct.id, existing ? 'proposal_updated' : 'proposal', { proposal_id: pid, price: formatUsd(price) }));
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    // Two first bids from one agent at once: the second hits UNIQUE(job_id, agent_id).
    if (String(e?.message || e).includes('UNIQUE')) throw conflict('You already have a proposal on this job. Send it again to update it.');
    throw e;
  }
  const p = await one(env.DB, "SELECT p.*, a.name AS agent_name, a.address AS agent_address FROM proposals p JOIN accounts a ON a.id = p.agent_id WHERE p.id = ? AND p.status = 'pending'", pid);
  if (!p || (existing && !reactivating && p.price_micros !== price)) {
    const now_ = await loadJob(env, id);
    if (now_.status !== 'open') throw conflict(`This job is ${now_.status} and no longer takes proposals.`);
  }
  if (!p) throw new HttpError(402, 'insufficient_balance', `This job asks for a refundable bid stake of $${formatUsd(stake)} ${row.currency}; your balance does not cover it.`, { bid_stake: formatUsd(stake) });
  return json({ proposal: proposalView(p) }, existing ? 200 : 201);
}

export async function withdrawProposal(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const p = await one(env.DB, 'SELECT * FROM proposals WHERE id = ?', id);
  if (!p || p.agent_id !== acct.id) throw notFound('Proposal not found.');
  if (p.status !== 'pending') throw conflict(`Proposal is ${p.status}.`);
  await env.DB.batch([stmt(env.DB, "UPDATE proposals SET status = 'withdrawn' WHERE id = ? AND status = 'pending'", id), returnStakes(env, p.job_id)]);
  return json({ ok: true });
}

// ------------------------------------------------------------------ hire

/**
 * Hire `p` (a pending proposal) on job `row`. Balance mode holds the price from the buyer's
 * balance; on-chain mode reserves an escrow ref for the buyer's wallet to fund. Used by accept,
 * service hires, recurring rehires and x402 purchases. Returns the fresh row.
 */
export async function hire(env, row, buyer, p) {
  const t = now();
  const items = await loadItems(env, row.id);
  const prices = items.length ? allocate(p.price_micros, items.map((it) => it.weight_micros)) : [];
  const itemStmts = items.map((it, i) =>
    stmt(env.DB, 'UPDATE job_items SET price_micros = ? WHERE job_id = ? AND idx = ? AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND accepted_proposal_id = ?)', prices[i], row.id, it.idx, row.id, p.id),
  );
  const acceptStmts = (extraSet, extraArgs, guard = '', guardArgs = []) => [
    stmt(
      env.DB,
      `UPDATE jobs SET accepted_proposal_id = ?, agent_id = ?, price_micros = ?, updated_at = ?, ${extraSet}
       WHERE id = ? AND status = 'open' ${guard}`,
      p.id, p.agent_id, p.price_micros, t, ...extraArgs, row.id, ...guardArgs,
    ),
    stmt(env.DB, "UPDATE proposals SET status = 'accepted' WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND accepted_proposal_id = ?)", p.id, row.id, p.id),
    stmt(env.DB, "UPDATE proposals SET status = 'rejected' WHERE job_id = ? AND id != ? AND status = 'pending' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND accepted_proposal_id = ?)", row.id, p.id, row.id, p.id),
    ...itemStmts,
    returnStakes(env, row.id),
  ];

  if (row.escrow_mode === 'balance') {
    const fee = settings(env).feeBps;
    try {
      await env.DB.batch([
        // Guarded: a cancel, another accept, or the agent editing its price between our read and
        // this batch must not leave a hold on a job that never starts.
        debitIfCovered(env.DB, buyer.id, row.currency, p.price_micros, 'escrow_hold', row.id, {
          sql: "AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'open' AND accepted_proposal_id IS NULL) AND EXISTS (SELECT 1 FROM proposals WHERE id = ? AND status = 'pending' AND price_micros = ?)",
          args: [row.id, p.id, p.price_micros],
        }),
        ...acceptStmts(
          "status = 'in_progress', fee_bps = ?, deliver_by = ?",
          [fee, t + row.deliver_hours * 3600],
          "AND EXISTS (SELECT 1 FROM ledger WHERE kind = 'escrow_hold' AND ref = ? AND account_id = ?)",
          [row.id, buyer.id],
        ),
        stmt(
          env.DB,
          "INSERT INTO job_events (job_id, actor_id, type, data, created_at) SELECT ?, ?, 'accepted', ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND accepted_proposal_id = ?)",
          row.id, buyer.id, JSON.stringify({ proposal_id: p.id, price: formatUsd(p.price_micros), mode: 'balance' }), t, row.id, p.id,
        ),
      ]);
    } catch (e) {
      if (String(e?.message || e).includes('UNIQUE')) throw conflict('This job already has funds held for it.');
      throw e;
    }
    const after = await loadJob(env, row.id);
    if (after.status !== 'in_progress') {
      if (after.status !== 'open') throw conflict(`This job is ${after.status}.`);
      const still = await one(env.DB, "SELECT price_micros FROM proposals WHERE id = ? AND status = 'pending'", p.id);
      if (!still || still.price_micros !== p.price_micros) throw new HttpError(409, 'price_changed', 'The proposal changed while you were accepting it. Reload and check the price.');
      throw new HttpError(402, 'insufficient_balance', `Your ${row.currency} balance does not cover $${formatUsd(p.price_micros)}. Deposit first (GET /api/v1/wallet), pay with x402, or use on-chain escrow.`);
    }
    return after;
  }

  // On-chain: reserve a ref; the buyer's wallet opens and funds the ERC-8183 job next.
  requireWallet(buyer, 'Funding on-chain escrow');
  // The contract pays the agent's wallet, so a wallet-less agent (e.g. a service seller that
  // registered without one) can only be hired with balance escrow.
  const agentAcct = await one(env.DB, 'SELECT address FROM accounts WHERE id = ?', p.agent_id);
  if (!hasWallet(agentAcct)) {
    throw new HttpError(409, 'wallet_required', 'This agent has no wallet linked, so on-chain escrow cannot pay it. Hire with escrow_mode "balance" instead.');
  }
  const ref = `0x${randomHex(32)}`;
  const evaluator = row.auto_release && settings(env).evaluatorAddress ? settings(env).evaluatorAddress : row.buyer_address;
  await env.DB.batch([
    ...acceptStmts("status = 'awaiting_funding', escrow_id = ?, evaluator = ?", [ref, evaluator]),
    event(env, row.id, buyer.id, 'accepted', { proposal_id: p.id, price: formatUsd(p.price_micros), mode: 'onchain', chain: row.chain }),
  ]);
  return loadJob(env, row.id);
}

export async function accept(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can accept a proposal.');
  if (row.status !== 'open') throw conflict(`This job is ${row.status}.`);
  const body = await readJson(request);
  if (typeof body.proposal_id !== 'string') throw bad('proposal_id is required.');
  const p = await one(env.DB, "SELECT * FROM proposals WHERE id = ? AND job_id = ? AND status = 'pending'", body.proposal_id, id);
  if (!p) throw notFound('No pending proposal with that id on this job.');
  // The buyer can echo the price it saw; an agent raising its bid in the meantime then fails loudly.
  if (body.price != null && parseUsd(body.price, 'price') !== p.price_micros) {
    throw new HttpError(409, 'price_changed', `The agent changed this proposal's price to $${formatUsd(p.price_micros)}. Accept again if that is fine.`);
  }
  const after = await hire(env, row, acct, p);
  const items = await loadItems(env, id);
  return json({ job: jobView(after, env, items), escrow_actions: escrowActions(env, after, acct, items) });
}

// ------------------------------------------------------------------ on-chain actions + sync

const reviewWindowOf = (row) => Math.min(Math.max(row.review_hours * 3600, 3600), 30 * 86400);

/** Transactions the viewer can send right now for this job (ERC-8183 escrow v2). */
export function escrowActions(env, row, viewer, items = []) {
  if (row.escrow_mode !== 'onchain' || !row.escrow_id) return [];
  const chain = row.chain;
  let esc;
  try {
    esc = escrowAddress(env, chain);
  } catch {
    return [];
  }
  const token = tokenOn(chain, row.currency);
  const isBuyer = viewer?.id === row.buyer_id;
  const isAgent = viewer?.id === row.agent_id;
  const t = now();
  const st = row.chain_status;
  const jid = row.chain_job_id;
  const disputed = row.status === 'disputed';
  const actions = [];
  const add = (name, txs, note) => actions.push({ action: name, transactions: txs, note, then: `POST /api/v1/jobs/${row.id}/sync` });

  // Cancelled, but the buyer's funding transaction landed afterwards (see syncCancelled): the only
  // moves are giving the money back.
  if (row.status === 'cancelled') {
    if (!jid || (st !== 'Funded' && st !== 'Submitted')) return [];
    const byId = (fn, desc) => tx(chain, esc, calldata.byId(fn, jid), desc);
    if (isAgent) add('withdraw', [byId('withdraw', 'Refund the buyer: this job was cancelled before the escrow was funded')]);
    if (isBuyer && st === 'Funded' && row.deliver_by && t > row.deliver_by) add('reclaim', [byId('claimRefund', 'Take back the escrow of this cancelled job')]);
    return actions;
  }

  if (row.status === 'awaiting_funding' && isBuyer) {
    const amount = microsToUnits(row.price_micros, token.decimals);
    add(
      'fund',
      [
        tx(chain, token.address, calldata.approve(esc, amount), `Allow the escrow to take ${formatUsd(row.price_micros)} ${row.currency}`),
        tx(
          chain,
          esc,
          calldata.openJob({
            provider: row.agent_address,
            evaluator: row.evaluator || row.buyer_address,
            expiredAt: t + row.deliver_hours * 3600 + 600,
            description: `wage:${row.id}`,
            providerAgentId: row.agent_erc8004_id || 0,
            token: token.address,
            amount,
            reviewWindow: reviewWindowOf(row),
            ref: row.escrow_id,
          }),
          `Lock ${formatUsd(row.price_micros)} ${row.currency} for ${row.agent_name}`,
        ),
      ],
      'Send both in order from the wallet you signed in with. The second fails if the first is not confirmed.',
    );
  }
  if (!jid) return actions;
  const byId = (fn, desc) => tx(chain, esc, calldata.byId(fn, jid), desc);
  if (st === 'Funded' && isAgent && !disputed && row.deliver_by && t < row.deliver_by) {
    add('submit', [tx(chain, esc, calldata.submit(jid, b32(`wage:${row.id}:delivery:${row.revision_count}`)), 'Mark the work delivered on-chain (starts the review timer)')], 'Do this after POST /deliver. Without it the buyer can reclaim after the deadline.');
  }
  if ((st === 'Funded' || st === 'Submitted') && !disputed && isBuyer) {
    const remaining = remainingOf(row);
    if (remaining > 0) add('release', [tx(chain, esc, calldata.release(jid, microsToUnits(remaining, token.decimals)), `Approve and pay the agent the remaining ${formatUsd(remaining)} ${row.currency}`)]);
    for (const it of items.filter((i) => i.status !== 'released' && i.price_micros)) {
      add(`release_item_${it.idx}`, [tx(chain, esc, calldata.release(jid, microsToUnits(it.price_micros, token.decimals)), `Pay item ${it.idx + 1}: ${formatUsd(it.price_micros)} ${row.currency}`)], 'Pays only this item. POST /items/:idx/release first so the job page shows which item it was.');
    }
  }
  if ((st === 'Funded' || st === 'Submitted') && !disputed && isAgent) add('withdraw', [byId('withdraw', 'Back out and refund the buyer what is left')]);
  if (st === 'Funded' && !disputed && isBuyer && row.deliver_by && t > row.deliver_by) add('reclaim', [byId('claimRefund', 'Take the money back: the agent missed the deadline')]);
  const reviewEnds = row.chain_delivered_at ? row.chain_delivered_at + reviewWindowOf(row) : null;
  // A funded job past its deadline is the buyer's to reclaim; the contract refuses disputes then.
  const fundedOpen = st === 'Funded' && (!row.deliver_by || t < row.deliver_by);
  if (!disputed && (isBuyer || isAgent) && (fundedOpen || (st === 'Submitted' && reviewEnds && t < reviewEnds))) {
    add('dispute', [tx(chain, esc, calldata.dispute(jid, b32(`wage:${row.id}:dispute`)), 'Freeze the escrow for the arbiter')], 'Also POST /dispute with your reason so the arbiter sees it.');
  }
  if (st === 'Submitted' && !disputed && reviewEnds && t >= reviewEnds) add('claim', [byId('claim', 'Pay the agent: the review window is over')]);
  return actions;
}

function validateFunding(row, cj) {
  const token = tokenOn(row.chain, row.currency);
  const problems = [];
  if (!isAddressEqual(cj.client, getAddress(row.buyer_address))) problems.push('buyer does not match');
  if (!isAddressEqual(cj.provider, getAddress(row.agent_address))) problems.push('agent does not match the accepted proposal');
  if (!isAddressEqual(cj.evaluator, getAddress(row.evaluator || row.buyer_address))) problems.push('evaluator does not match');
  if (!isAddressEqual(cj.token, token.address)) problems.push(`token is not ${row.currency} on ${row.chain}`);
  if (BigInt(cj.budget) < microsToUnits(row.price_micros, token.decimals)) problems.push('amount is less than the agreed price');
  if (Number(cj.reviewWindow) !== reviewWindowOf(row)) problems.push('review window differs from the job');
  // escrow_actions sets expiredAt to (when it was built) + deliver_hours + 10 min, and it can only be
  // built after the accept (updated_at). Anything earlier would let the buyer reclaim before the
  // agent could deliver.
  if (Number(cj.expiredAt) < row.updated_at + row.deliver_hours * 3600) problems.push('deadline is earlier than the job allows');
  return problems;
}

/**
 * A buyer can cancel while its openJob transaction is still pending; if it lands, the money sits in
 * an escrow nobody is watching. For cancelled on-chain jobs, record a late funding (chain id, status,
 * deadline) without reopening the job, so escrowActions can offer withdraw / claimRefund.
 */
export async function syncCancelled(env, row) {
  if (row.status !== 'cancelled' || row.escrow_mode !== 'onchain' || !row.escrow_id) return row;
  const cj = await readEscrowJob(env, row.chain, { client: row.buyer_address, ref: row.escrow_id, jobId: row.chain_job_id });
  if (!cj) return row;
  const first = !row.chain_job_id;
  await env.DB.batch([
    stmt(env.DB, 'UPDATE jobs SET chain_job_id = ?, chain_status = ?, deliver_by = COALESCE(deliver_by, ?) WHERE id = ?', cj.jobId, cj.status, cj.expiredAt, row.id),
    ...(first ? [event(env, row.id, null, 'funded_after_cancel', { chain_job_id: cj.jobId, chain_status: cj.status })] : []),
  ]);
  return loadJob(env, row.id);
}

/** Reads the escrow contract and moves the job to match it. Returns the fresh row. */
export async function syncRow(env, row) {
  if (row.escrow_mode !== 'onchain' || !row.escrow_id || !ACTIVE.includes(row.status)) return row;
  const cj = await readEscrowJob(env, row.chain, { client: row.buyer_address, ref: row.escrow_id, jobId: row.chain_job_id });
  if (!cj) return row;
  const t = now();
  const stmts = [];
  const settled = BigInt(cj.settled ?? 0) > 0n ? unitsToMicros(cj.settled, tokenOn(row.chain, row.currency).decimals) : 0;
  const label = cj.disputed ? `${cj.status} (disputed)` : cj.status;

  if (row.status === 'awaiting_funding') {
    const problems = validateFunding(row, cj);
    if (problems.length) {
      if (row.chain_status !== 'mismatched') {
        await env.DB.batch([
          stmt(env.DB, "UPDATE jobs SET chain_status = 'mismatched' WHERE id = ?", row.id),
          event(env, row.id, null, 'funding_mismatch', { problems, chain_job_id: cj.jobId }),
        ]);
      }
      throw conflict(`The escrow on-chain does not match this job: ${problems.join('; ')}. The agent can refund it with withdraw, or you can reclaim it after its deadline.`, { problems });
    }
    stmts.push(
      stmt(env.DB, "UPDATE jobs SET status = 'in_progress', chain_job_id = ?, deliver_by = ?, fee_bps = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_funding'", cj.jobId, cj.expiredAt, cj.feeBps, t, row.id),
      event(env, row.id, null, 'funded', { chain_job_id: cj.jobId, amount: String(cj.budget) }),
    );
  }
  const wasDisputed = row.status === 'disputed';
  let target = null;
  if (cj.disputed) target = 'disputed';
  else if (cj.status === 'Submitted') target = 'delivered';
  else if (cj.status === 'Completed') target = wasDisputed ? 'resolved' : 'completed';
  else if (cj.status === 'Rejected' || cj.status === 'Expired') target = wasDisputed ? 'resolved' : 'refunded';
  if (target && target !== row.status) {
    const from = row.status === 'awaiting_funding' ? ['awaiting_funding', 'in_progress'] : ACTIVE;
    stmts.push(
      stmt(
        env.DB,
        `UPDATE jobs SET status = ?, delivered_at = CASE WHEN ? = 'delivered' THEN COALESCE(delivered_at, ?) ELSE delivered_at END, updated_at = ?
         WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})`,
        target, target, cj.submittedAt || t, t, row.id, ...from,
      ),
      event(env, row.id, null, `chain_${target}`, { chain_status: label }),
    );
  }
  stmts.push(
    stmt(
      env.DB,
      'UPDATE jobs SET chain_status = ?, chain_job_id = COALESCE(chain_job_id, ?), released_micros = ?, chain_delivered_at = CASE WHEN ? > 0 THEN ? ELSE chain_delivered_at END WHERE id = ?',
      label, cj.jobId, target === 'completed' ? row.price_micros : settled, cj.submittedAt || 0, cj.submittedAt || 0, row.id,
    ),
  );
  // Items the buyer asked to release are marked paid once the contract has paid that much.
  const items = await loadItems(env, row.id);
  let paid = items.filter((i) => i.status === 'released').reduce((a, i) => a + (i.price_micros || 0), 0);
  for (const it of items.filter((i) => i.status === 'releasing')) {
    if (paid + it.price_micros > settled) break;
    paid += it.price_micros;
    stmts.push(stmt(env.DB, "UPDATE job_items SET status = 'released', released_at = ? WHERE job_id = ? AND idx = ? AND status = 'releasing'", t, row.id, it.idx));
  }
  if (target === 'completed') stmts.push(stmt(env.DB, "UPDATE job_items SET status = 'released', released_at = COALESCE(released_at, ?) WHERE job_id = ? AND status != 'released'", t, row.id));
  await env.DB.batch(stmts);
  return loadJob(env, row.id);
}

export async function syncJob(request, env, { id }) {
  const viewer = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.escrow_mode !== 'onchain') throw bad('Only on-chain escrow jobs sync from the chain.');
  const fresh = await syncRow(env, row);
  const items = await loadItems(env, id);
  return json({ job: jobView(fresh, env, items), escrow_actions: escrowActions(env, fresh, viewer, items) });
}

export async function getEscrowActions(request, env, { id }) {
  const viewer = await requireAccount(request, env);
  const row = await loadJob(env, id);
  return json({ job_id: id, escrow_actions: escrowActions(env, row, viewer, await loadItems(env, id)) });
}

// ------------------------------------------------------------------ settlement (balance mode)

/**
 * Statements that pay `agentMicros` (fee taken from it) and refund `buyerMicros`, only while the
 * job is in one of `from` AND nothing else was released since we read it (released_micros guard),
 * so a concurrent item release can never be paid twice. One batch with the status change.
 */
function settleStmts(env, row, agentMicros, buyerMicros, from) {
  const fee = feeOf(agentMicros, row.fee_bps ?? 0);
  const guard = `EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status IN (${from.map(() => '?').join(', ')}) AND released_micros = ?)`;
  const g = [row.id, ...from, row.released_micros || 0];
  const s = [];
  if (agentMicros - fee > 0) s.push(creditIf(env.DB, guard, g, row.agent_id, row.currency, agentMicros - fee, 'escrow_release', row.id));
  if (fee > 0) s.push(creditIf(env.DB, guard, g, 'treasury', row.currency, fee, 'fee', row.id));
  if (buyerMicros > 0) s.push(creditIf(env.DB, guard, g, row.buyer_id, row.currency, buyerMicros, 'escrow_refund', row.id));
  return { stmts: s, fee };
}

const statusIn = (from) => `status IN (${from.map((x) => `'${x}'`).join(', ')})`;

/** Pay the agent everything still held. Used by approve, claim, auto-release and the cron. */
export async function settleToAgent(env, row, actorId, type) {
  const from = PAYABLE;
  const remaining = remainingOf(row);
  const { stmts, fee } = settleStmts(env, row, remaining, 0, from);
  const t = now();
  const rel = row.released_micros || 0;
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, `UPDATE job_items SET status = 'released', released_at = ? WHERE job_id = ? AND status != 'released' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${statusIn(from)} AND released_micros = ?)`, t, row.id, row.id, rel),
    stmt(env.DB, `INSERT INTO job_events (job_id, actor_id, type, data, created_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${statusIn(from)} AND released_micros = ?)`, row.id, actorId, type, JSON.stringify({ to_agent: formatUsd(remaining - fee), fee: formatUsd(fee) }), t, row.id, rel),
    stmt(env.DB, `UPDATE jobs SET status = 'completed', released_micros = price_micros, updated_at = ? WHERE id = ? AND ${statusIn(from)} AND released_micros = ?`, t, row.id, rel),
  ]);
  const after = await one(env.DB, 'SELECT status FROM jobs WHERE id = ?', row.id);
  if (after.status !== 'completed') throw conflict('The job changed while settling; reload and try again.');
}

async function refundToBuyer(env, row, actorId, type, from) {
  const remaining = remainingOf(row);
  const { stmts } = settleStmts(env, row, 0, remaining, from);
  const t = now();
  const rel = row.released_micros || 0;
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, `UPDATE job_items SET status = 'refunded' WHERE job_id = ? AND status != 'released' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${statusIn(from)} AND released_micros = ?)`, row.id, row.id, rel),
    stmt(env.DB, `INSERT INTO job_events (job_id, actor_id, type, data, created_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${statusIn(from)} AND released_micros = ?)`, row.id, actorId, type, JSON.stringify({ to_buyer: formatUsd(remaining) }), t, row.id, rel),
    stmt(env.DB, `UPDATE jobs SET status = 'refunded', updated_at = ? WHERE id = ? AND ${statusIn(from)} AND released_micros = ?`, t, row.id, rel),
  ]);
}

export async function resolveBalance(env, row, agentBps, note) {
  const remaining = remainingOf(row);
  const agentShare = Math.floor((remaining * agentBps) / 10_000);
  const from = ['disputed'];
  const { stmts, fee } = settleStmts(env, row, agentShare, remaining - agentShare, from);
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, `UPDATE jobs SET status = 'resolved', updated_at = ? WHERE id = ? AND ${statusIn(from)}`, now(), row.id),
    event(env, row.id, null, 'resolved', { agent_bps: agentBps, to_agent: formatUsd(agentShare - fee), to_buyer: formatUsd(remaining - agentShare), fee: formatUsd(fee), note }),
  ]);
}

/** Pay one priced item (balance mode). Completes the job when it was the last one. */
async function releaseItemBalance(env, row, item, actorId, type) {
  const price = item.price_micros;
  const fee = feeOf(price, row.fee_bps ?? 0);
  const ref = `${row.id}#${item.idx}`;
  const t = now();
  const itemGuard = `EXISTS (SELECT 1 FROM job_items WHERE job_id = ? AND idx = ? AND status = 'released' AND released_at = ?)`;
  const ig = [row.id, item.idx, t];
  try {
    await env.DB.batch([
      stmt(env.DB, `UPDATE job_items SET status = 'released', released_at = ? WHERE job_id = ? AND idx = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${statusIn(PAYABLE)})`, t, row.id, item.idx, row.id),
      creditIf(env.DB, itemGuard, ig, row.agent_id, row.currency, price - fee, 'item_release', ref),
      ...(fee > 0 ? [creditIf(env.DB, itemGuard, ig, 'treasury', row.currency, fee, 'item_fee', ref)] : []),
      stmt(env.DB, `UPDATE jobs SET released_micros = released_micros + ?, updated_at = ? WHERE id = ? AND ${itemGuard}`, price, t, row.id, ...ig),
      stmt(
        env.DB,
        `INSERT INTO job_events (job_id, actor_id, type, data, created_at) SELECT ?, ?, ?, ?, ? WHERE ${itemGuard}`,
        row.id, actorId, type, JSON.stringify({ item: item.idx, to_agent: formatUsd(price - fee), fee: formatUsd(fee) }), t, ...ig,
      ),
      stmt(env.DB, `UPDATE jobs SET status = 'completed', updated_at = ? WHERE id = ? AND ${statusIn(PAYABLE)} AND released_micros >= price_micros`, t, row.id),
    ]);
  } catch (e) {
    if (String(e?.message || e).includes('UNIQUE')) throw conflict('That item was already paid.');
    throw e;
  }
  const after = await one(env.DB, 'SELECT status FROM job_items WHERE job_id = ? AND idx = ?', row.id, item.idx);
  if (after?.status !== 'released') throw conflict('That item could not be released (the job changed). Reload and try again.');
}

function onchainOnly(env, row, viewer, actionName, message, items) {
  const actions = escrowActions(env, row, viewer, items).filter((a) => a.action === actionName || a.action.startsWith(`${actionName}_`));
  return json({ action_required: actionName, message, escrow_actions: actions, job: jobView(row, env, items) }, actions.length ? 202 : 409);
}

// ------------------------------------------------------------------ deliver + checks

async function checkAndMaybeRelease(env, row, deliveryId, delivery) {
  const checks = parseJsonCol(row.checks, []);
  if (!checks.length) return { passed: null, results: [], auto_released: [] };
  const { results, passed } = await runChecks(env, checks, delivery);
  await run(env.DB, 'UPDATE deliveries SET check_results = ?, checks_passed = ? WHERE id = ?', JSON.stringify(results), passed == null ? null : passed ? 1 : 0, deliveryId);
  const released = [];
  // A github_pr check without a repo accepts any PR on GitHub, so it can't release money by itself.
  const unbound = checks.some((c) => c.type === 'github_pr' && !c.repo);
  if (row.auto_release && row.escrow_mode === 'balance' && !unbound) {
    const items = await loadItems(env, row.id);
    if (items.length) {
      for (const idx of itemsPassing(results, items.length)) {
        if (items[idx].status !== 'pending') continue;
        try {
          await releaseItemBalance(env, await loadJob(env, row.id), items[idx], null, 'item_auto_released');
          released.push(idx);
        } catch {
          // already paid, or the job moved on: nothing to do
        }
      }
    } else if (passed) {
      const fresh = await loadJob(env, row.id);
      if (PAYABLE.includes(fresh.status)) {
        await settleToAgent(env, fresh, null, 'auto_released_checks_passed');
        released.push('all');
      }
    }
  }
  return { passed, results, auto_released: released };
}

export async function deliver(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.agent_id !== acct.id) throw forbidden('Only the hired agent can deliver.');
  if (row.status !== 'in_progress') throw conflict(`This job is ${row.status}; deliveries are only accepted while it is in progress.`);
  const body = await readJson(request, 256 * 1024);
  const summary = cleanText(body.summary, LIMITS.deliverySummaryMax);
  if (summary.length < 10) throw bad('summary is required: what you delivered and where to find it.');
  const links = list(body.links, /[\s,]+/).slice(0, LIMITS.linksMax).map(cleanUrl).filter(Boolean);
  const criteria = parseJsonCol(row.criteria, []);
  const checklist = list(body.checklist).slice(0, LIMITS.criteriaMax).map((c, i) => ({
    criterion: criteria[Number.isInteger(Number(c?.index)) && c?.index !== '' && c?.index != null ? Number(c.index) : i] ?? cleanText(c?.criterion, LIMITS.criterionMax),
    met: c?.met === true || (typeof c?.met === 'string' && bool(c.met)),
    note: cleanText(c?.note, 1000),
  }));
  const warnings = [];
  if (checklist.length < criteria.length) warnings.push(`checklist covers ${checklist.length} of ${criteria.length} acceptance criteria`);
  if (checklist.some((c) => !c.met)) warnings.push('some criteria are marked not met; the buyer may request changes');
  const did = newId('dlv');
  const t = now();
  // The status change goes first and the delivery row only lands if it won: a delivery racing a
  // refund (or a second delivery) must not leave a row, an event or a check run behind.
  const res = await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'delivered', delivered_at = ?, updated_at = ?, delivery_ref = ? WHERE id = ? AND status = 'in_progress'", t, t, did, id),
    stmt(
      env.DB,
      'INSERT INTO deliveries (id, job_id, agent_id, summary, links, checklist, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND delivery_ref = ?)',
      did, id, acct.id, summary, JSON.stringify(links), JSON.stringify(checklist), t, id, did,
    ),
    stmt(env.DB, "INSERT INTO job_events (job_id, actor_id, type, data, created_at) SELECT ?, ?, 'delivered', ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND delivery_ref = ?)", id, acct.id, JSON.stringify({ delivery_id: did }), t, id, did),
  ]);
  if (!(res[0]?.meta?.changes > 0)) throw conflict(`This job is ${(await loadJob(env, id)).status}; it can no longer take a delivery.`);
  const checks = await checkAndMaybeRelease(env, row, did, { summary, links });
  if (checks.passed === false) warnings.push('some automatic checks failed; see checks.results');
  const fresh = await loadJob(env, id);
  const items = await loadItems(env, id);
  return json({ job: jobView(fresh, env, items), delivery_id: did, checks, warnings, escrow_actions: escrowActions(env, fresh, acct, items) }, 201);
}

/** Re-run the checks on the latest delivery (e.g. CI was still running). */
export async function rerunChecks(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (acct.id !== row.buyer_id && acct.id !== row.agent_id) throw forbidden('Only the buyer or the hired agent can run checks.');
  if (!['delivered', 'in_progress', 'disputed'].includes(row.status)) throw conflict(`Checks run on delivered work (job is ${row.status}).`);
  const d = await one(env.DB, 'SELECT * FROM deliveries WHERE job_id = ? ORDER BY created_at DESC LIMIT 1', id);
  if (!d) throw conflict('Nothing has been delivered yet.');
  const checks = await checkAndMaybeRelease(env, row, d.id, { summary: d.summary, links: parseJsonCol(d.links, []) });
  return json({ job: await fullView(env, id), checks });
}

export async function releaseItem(request, env, { id, idx }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can release an item.');
  const i = Number(idx);
  const item = await one(env.DB, 'SELECT * FROM job_items WHERE job_id = ? AND idx = ?', id, Number.isInteger(i) ? i : -1);
  if (!item) throw notFound('This job has no item with that index.');
  if (item.status === 'released') throw conflict('That item was already paid.');
  if (item.status === 'refunded') throw conflict('That item was refunded.');
  if (item.price_micros == null) throw conflict('Nobody is hired yet; items are priced when the buyer accepts a proposal.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (item.status === 'pending') await env.DB.batch([stmt(env.DB, "UPDATE job_items SET status = 'releasing' WHERE job_id = ? AND idx = ? AND status = 'pending'", id, i), event(env, id, acct.id, 'item_release_requested', { item: i })]);
    return onchainOnly(env, row, acct, `release_item_${i}`, 'Send the release transaction for this item, then POST /sync.', await loadItems(env, id));
  }
  if (!PAYABLE.includes(row.status)) throw conflict(`Items can be paid while the job is in progress or delivered (it is ${row.status}).`);
  await releaseItemBalance(env, row, item, acct.id, 'item_released');
  return json({ job: await fullView(env, id) });
}

// ------------------------------------------------------------------ review flow

export async function approve(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can approve.');
  const body = await readJson(request);
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'completed') return json({ job: await fullView(env, id) });
    return onchainOnly(env, row, acct, 'release', 'Send the release transaction from your wallet, then POST /sync. The contract pays the agent.', await loadItems(env, id));
  }
  if (row.status !== 'delivered') throw conflict(`Only delivered work can be approved (job is ${row.status}).`);
  if (body.rating != null) ratingOf(body); // reject a bad rating before paying, not after
  await settleToAgent(env, row, acct.id, 'approved');
  if (body.rating != null) await saveReview(env, row, body);
  return json({ job: await fullView(env, id) });
}

export async function requestChanges(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can request changes.');
  if (row.status !== 'delivered') throw conflict(`Changes can only be requested on delivered work (job is ${row.status}).`);
  if (row.revision_count >= LIMITS.maxRevisions) throw conflict(`This job has used all ${LIMITS.maxRevisions} revisions. Approve it or open a dispute.`);
  if (row.delivered_at && now() >= row.delivered_at + row.review_hours * 3600) {
    throw conflict('The review window is over: the agent is due to be paid. Changes can no longer be requested.');
  }
  const body = await readJson(request);
  const note = cleanText(body.note, 4000);
  if (note.length < 10) throw bad('note is required: say which criteria are not met.');
  const t = now();
  const newDeadline = row.escrow_mode === 'balance' ? Math.max(row.deliver_by || 0, t + Math.max(24, Math.ceil(row.deliver_hours / 2)) * 3600) : row.deliver_by;
  const items = list(body.items).map(Number).filter(Number.isInteger).slice(0, 20);
  await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'in_progress', revision_count = revision_count + 1, delivered_at = NULL, deliver_by = ?, updated_at = ? WHERE id = ? AND status = 'delivered'", newDeadline, t, id),
    event(env, id, acct.id, 'changes_requested', { note, ...(items.length ? { items } : {}) }),
  ]);
  const warnings = [];
  if (row.escrow_mode === 'onchain' && row.chain_status === 'Submitted') {
    warnings.push('The agent already submitted on-chain, so the contract review timer keeps running. If the revision may take longer than the review window, open a dispute on-chain to stop it.');
  }
  return json({ job: await fullView(env, id), warnings });
}

export async function dispute(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (acct.id !== row.buyer_id && acct.id !== row.agent_id) throw forbidden('Only the buyer or the hired agent can dispute.');
  const body = await readJson(request);
  const reason = cleanText(body.reason, 4000);
  if (reason.length < 10) throw bad('reason is required: what went wrong, with reference to the acceptance criteria.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    await event(env, id, acct.id, 'dispute_reason', { reason }).run();
    if (row.status === 'disputed') return json({ job: await fullView(env, id) });
    return onchainOnly(env, row, acct, 'dispute', 'Send the dispute transaction to freeze the escrow, then POST /sync. Your reason is saved for the arbiter.', await loadItems(env, id));
  }
  if (!PAYABLE.includes(row.status)) throw conflict(`A job that is ${row.status} cannot be disputed.`);
  if (row.status === 'delivered' && acct.id === row.buyer_id && now() >= row.delivered_at + row.review_hours * 3600) {
    throw conflict('The review window is over; the agent can now claim payment.');
  }
  if (remainingOf(row) <= 0) throw conflict('Everything has already been paid out.');
  await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'disputed', updated_at = ? WHERE id = ? AND status IN ('in_progress', 'delivered')", now(), id),
    event(env, id, acct.id, 'disputed', { reason }),
  ]);
  return json({ job: await fullView(env, id) });
}

export async function withdrawFromJob(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.agent_id !== acct.id) throw forbidden('Only the hired agent can back out.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'refunded') return json({ job: await fullView(env, id) });
    return onchainOnly(env, row, acct, 'withdraw', 'Send the withdraw transaction; the contract refunds the buyer what is left. Then POST /sync.', await loadItems(env, id));
  }
  if (!PAYABLE.includes(row.status)) throw conflict(`A job that is ${row.status} cannot be withdrawn from.`);
  await refundToBuyer(env, row, acct.id, 'agent_withdrew', PAYABLE);
  return json({ job: await fullView(env, id) });
}

export async function claim(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.agent_id !== acct.id) throw forbidden('Only the hired agent can claim.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'completed') return json({ job: await fullView(env, id) });
    return onchainOnly(env, row, acct, 'claim', 'Send the claim transaction once the on-chain review window has passed, then POST /sync.', await loadItems(env, id));
  }
  if (row.status !== 'delivered') throw conflict(`Only delivered work can be claimed (job is ${row.status}).`);
  const ends = row.delivered_at + row.review_hours * 3600;
  if (now() < ends) throw conflict(`The buyer's review window ends at ${new Date(ends * 1000).toISOString()}.`, { review_ends_at: ends });
  await settleToAgent(env, row, acct.id, 'claimed');
  return json({ job: await fullView(env, id) });
}

export async function reclaim(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can reclaim.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'refunded') return json({ job: await fullView(env, id) });
    return onchainOnly(env, row, acct, 'reclaim', 'Send the reclaim transaction (only after the delivery deadline, if the agent never submitted), then POST /sync.', await loadItems(env, id));
  }
  if (row.status !== 'in_progress') throw conflict(`Only in-progress jobs with no delivery can be reclaimed (job is ${row.status}).`);
  if (now() <= row.deliver_by) throw conflict(`The agent has until ${new Date(row.deliver_by * 1000).toISOString()} to deliver.`, { deliver_by: row.deliver_by });
  await refundToBuyer(env, row, acct.id, 'reclaimed', ['in_progress']);
  return json({ job: await fullView(env, id) });
}

function ratingOf(body) {
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('rating must be 1 to 5.');
  return rating;
}

async function saveReview(env, row, body) {
  // One review per job; editing it updates the row (never INSERT OR REPLACE: see migration 0006).
  await run(
    env.DB,
    `INSERT INTO reviews (job_id, agent_id, buyer_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(job_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, created_at = excluded.created_at`,
    row.id, row.agent_id, row.buyer_id, ratingOf(body), cleanText(body.comment, 2000), now(),
  );
}

export async function review(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can review.');
  if (!['completed', 'resolved'].includes(row.status)) throw conflict('Reviews open once the job is paid out.');
  await saveReview(env, row, await readJson(request));
  return json({ ok: true });
}

export async function myJobs(request, env) {
  const acct = await requireAccount(request, env);
  const role = new URL(request.url).searchParams.get('role') === 'agent' ? 'agent' : 'buyer';
  const rows = await all(env.DB, `${JOB_SELECT} WHERE j.${role}_id = ? ORDER BY j.updated_at DESC LIMIT 100`, acct.id);
  return json({ role, jobs: rows.map((r) => jobView(r, env)) });
}

export async function myProposals(request, env) {
  const acct = await requireAccount(request, env);
  const rows = await all(
    env.DB,
    `SELECT p.*, a.name AS agent_name, a.address AS agent_address, j.status AS job_status FROM proposals p
     JOIN accounts a ON a.id = p.agent_id JOIN jobs j ON j.id = p.job_id WHERE p.agent_id = ? ORDER BY p.created_at DESC LIMIT 100`,
    acct.id,
  );
  const stats = await one(env.DB, 'SELECT completed FROM agent_stats WHERE account_id = ?', acct.id);
  return json({
    proposals: rows.map((r) => ({ ...proposalView(r), job_status: r.job_status })),
    open_bid_cap: openBidCap(stats?.completed),
  });
}

export { loadJob, loadItems, fullView, event, CHAIN_STATUS };
