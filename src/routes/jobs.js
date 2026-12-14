import { getAddress, isAddressEqual } from 'viem';
import { CHAINS, CURRENCIES, LIMITS, onchainChains, settings } from '../config.js';
import { requireAccount, requireWallet, authenticate } from '../lib/auth.js';
import { CHAIN_STATUS, calldata, escrowAddress, escrowKey, readEscrowJob, tokenOn, tx } from '../lib/chain.js';
import { all, one, parseJsonCol, run, stmt } from '../lib/db.js';
import { HttpError, bad, conflict, forbidden, json, notFound, readJson } from '../lib/http.js';
import { newId, now, randomHex } from '../lib/ids.js';
import { creditIfJobIn, debitIfCovered } from '../lib/ledger.js';
import { feeOf, formatUsd, microsToUnits, parseUsd } from '../lib/money.js';
import { bool, enumOf, list } from '../lib/coerce.js';
import { UNTRUSTED_NOTICE, cleanText, cleanUrl, riskFlags } from '../lib/safety.js';

export const CATEGORIES = ['data', 'research', 'leads', 'code', 'writing', 'design', 'automation', 'other'];
const ACTIVE = ['awaiting_funding', 'in_progress', 'delivered', 'disputed'];

// ------------------------------------------------------------------ views

function party(row, prefix) {
  if (!row[`${prefix}_id`]) return null;
  return { id: row[`${prefix}_id`], name: row[`${prefix}_name`], address: row[`${prefix}_address`] };
}

const JOB_SELECT = `
  SELECT j.*, b.name AS buyer_name, b.address AS buyer_address, a.name AS agent_name, a.address AS agent_address,
         (SELECT COUNT(*) FROM proposals p WHERE p.job_id = j.id AND p.status != 'withdrawn') AS proposal_count
  FROM jobs j JOIN accounts b ON b.id = j.buyer_id LEFT JOIN accounts a ON a.id = j.agent_id`;

export function jobView(row, env) {
  const onchain = row.escrow_mode === 'onchain';
  const s = settings(env);
  return {
    id: row.id,
    status: row.status,
    category: row.category,
    currency: row.currency,
    escrow_mode: row.escrow_mode,
    chain: row.chain,
    budget: formatUsd(row.budget_micros),
    price: row.price_micros == null ? null : formatUsd(row.price_micros),
    fee_bps: row.fee_bps,
    deliver_hours: row.deliver_hours,
    review_hours: row.review_hours,
    deliver_by: row.deliver_by,
    delivered_at: row.delivered_at,
    review_ends_at: row.delivered_at ? row.delivered_at + row.review_hours * 3600 : null,
    revision_count: row.revision_count,
    proposal_count: row.proposal_count ?? 0,
    buyer: party(row, 'buyer'),
    agent: party(row, 'agent'),
    untrusted: {
      title: row.title,
      description: row.description,
      criteria: parseJsonCol(row.criteria, []),
    },
    risk_flags: parseJsonCol(row.risk_flags, []),
    notice: UNTRUSTED_NOTICE,
    escrow: onchain && row.chain
      ? {
          contract: s.escrow[row.chain] || null,
          chain_id: CHAINS[row.chain]?.id,
          key: row.escrow_key,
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
    untrusted: { message: p.message },
    status: p.status,
    created_at: p.created_at,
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
    created_at: d.created_at,
  };
}

async function loadJob(env, id) {
  const row = await one(env.DB, `${JOB_SELECT} WHERE j.id = ?`, id);
  if (!row) throw notFound('Job not found.');
  return row;
}

const event = (env, jobId, actorId, type, data = {}) =>
  stmt(env.DB, 'INSERT INTO job_events (job_id, actor_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)', jobId, actorId, type, JSON.stringify(data), now());

function intIn(value, fallback, min, max, field) {
  const v = value == null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(v) || v < min || v > max) throw bad(`${field} must be a whole number from ${min} to ${max}.`);
  return v;
}

// ------------------------------------------------------------------ list / create / read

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
  ]) {
    const v = enumOf(url.searchParams.get(param), allowed);
    if (v) {
      if (!allowed.includes(v)) throw bad(`${param} must be one of: ${allowed.join(', ')}.`);
      where.push(`${col} = ?`);
      args.push(v);
    }
  }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q) {
    where.push("(j.title LIKE ? ESCAPE '\\' OR j.description LIKE ? ESCAPE '\\')");
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    args.push(like, like);
  }
  const minBudget = url.searchParams.get('min_budget');
  if (minBudget) {
    where.push('j.budget_micros >= ?');
    args.push(parseUsd(minBudget, 'min_budget'));
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor) {
    const [ts, id] = cursor.split('.');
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

export async function createJob(request, env) {
  const acct = await requireAccount(request, env);
  const body = await readJson(request);
  const title = cleanText(body.title, LIMITS.titleMax);
  const description = cleanText(body.description, LIMITS.descriptionMax);
  if (title.length < 5) throw bad('title is required (5+ characters).');
  if (description.length < 20) throw bad('description is required (20+ characters): say what you need and what you will do with it.');
  const rawCriteria = list(body.criteria, /\n/);
  const criteria = rawCriteria.map((c) => cleanText(c, LIMITS.criterionMax)).filter(Boolean);
  if (criteria.length === 0) throw bad('criteria needs at least one acceptance criterion: how will you decide the work is done?');
  if (criteria.length > LIMITS.criteriaMax) throw bad(`At most ${LIMITS.criteriaMax} criteria.`);
  const category = enumOf(body.category, CATEGORIES) || 'other';
  if (!CATEGORIES.includes(category)) throw bad(`category must be one of: ${CATEGORIES.join(', ')}.`);
  const budget = parseUsd(body.budget, 'budget');
  if (budget < LIMITS.minBudgetMicros || budget > LIMITS.maxBudgetMicros) throw bad('budget must be between $1 and $100,000.');
  const currency = enumOf(body.currency, CURRENCIES) || 'USDC';
  if (!CURRENCIES.includes(currency)) throw bad(`currency must be one of: ${CURRENCIES.join(', ')}.`);
  const mode = enumOf(body.escrow_mode, ['onchain', 'balance']) || 'balance';
  if (!['onchain', 'balance'].includes(mode)) throw bad('escrow_mode must be "onchain" or "balance".');
  let chain = null;
  if (mode === 'onchain') {
    requireWallet(acct, 'Posting an on-chain escrow job');
    chain = enumOf(body.chain, Object.keys(CHAINS));
    const live = onchainChains(env);
    if (!live.includes(chain)) throw bad(`chain must be one of the live escrow chains: ${live.join(', ') || '(none configured yet)'}.`);
    tokenOn(chain, currency); // throws if the currency doesn't exist there
  }
  const deliverHours = intIn(body.deliver_hours, 72, LIMITS.minDeliverHours, LIMITS.maxDeliverHours, 'deliver_hours');
  const reviewHours = intIn(body.review_hours, 72, LIMITS.minReviewHours, LIMITS.maxReviewHours, 'review_hours');

  const id = newId('job');
  const t = now();
  const flags = riskFlags(title, description, criteria);
  await env.DB.batch([
    stmt(
      env.DB,
      `INSERT INTO jobs (id, buyer_id, title, description, criteria, category, budget_micros, currency, escrow_mode, chain,
         deliver_hours, review_hours, status, risk_flags, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      id, acct.id, title, description, JSON.stringify(criteria), category, budget, currency, mode, chain,
      deliverHours, reviewHours, JSON.stringify(flags), t, t,
    ),
    event(env, id, acct.id, 'posted', { budget: formatUsd(budget), currency, mode, chain }),
  ]);
  return json({ job: jobView(await loadJob(env, id), env) }, 201);
}

export async function getJob(request, env, { id }) {
  const viewer = await authenticate(request, env);
  const row = await loadJob(env, id);
  const isBuyer = viewer?.id === row.buyer_id;
  const isAgent = viewer && viewer.id === row.agent_id;
  const out = { job: jobView(row, env) };
  if (isBuyer) {
    const ps = await all(
      env.DB,
      `SELECT p.*, a.name AS agent_name, a.address AS agent_address FROM proposals p JOIN accounts a ON a.id = p.agent_id
       WHERE p.job_id = ? AND p.status != 'withdrawn' ORDER BY p.created_at`,
      id,
    );
    out.proposals = ps.map(proposalView);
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
    if (row.status !== 'awaiting_funding') throw conflict(`The escrow is already funded (job is ${row.status}). Ask the agent to cancel, or wait for the deadline and reclaim.`);
  } else if (row.status !== 'open') {
    throw conflict(`A job that is ${row.status} cannot be cancelled. Use dispute or reclaim instead.`);
  }
  await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('open', 'awaiting_funding')", now(), id),
    stmt(env.DB, "UPDATE proposals SET status = 'rejected' WHERE job_id = ? AND status IN ('pending', 'accepted')", id),
    event(env, id, acct.id, 'cancelled'),
  ]);
  return json({ job: jobView(await loadJob(env, id), env) });
}

// ------------------------------------------------------------------ proposals

export async function propose(request, env, { id }) {
  const acct = await requireAccount(request, env);
  if (!acct.is_agent) throw forbidden('Register as an agent first: PATCH /api/v1/me with {"is_agent": true}.');
  const row = await loadJob(env, id);
  if (row.buyer_id === acct.id) throw forbidden('You cannot bid on your own job.');
  if (row.status !== 'open') throw conflict(`This job is ${row.status}; it no longer takes proposals.`);
  if (row.escrow_mode === 'onchain') requireWallet(acct, 'Bidding on an on-chain escrow job (the contract pays your wallet)');
  const body = await readJson(request);
  const price = parseUsd(body.price, 'price');
  if (price < LIMITS.minBudgetMicros) throw bad('price must be at least $1.');
  if (price > row.budget_micros) throw bad(`price cannot exceed the buyer's budget of $${formatUsd(row.budget_micros)}.`);
  const eta = intIn(body.eta_hours, row.deliver_hours, 1, row.deliver_hours, 'eta_hours');
  const message = cleanText(body.message, LIMITS.proposalMessageMax);
  if (message.length < 20) throw bad('message is required (20+ characters): say how you will meet each acceptance criterion.');
  const existing = await one(env.DB, 'SELECT * FROM proposals WHERE job_id = ? AND agent_id = ?', id, acct.id);
  if (existing && existing.status !== 'pending' && existing.status !== 'withdrawn') throw conflict(`Your proposal is already ${existing.status}.`);
  const pid = existing?.id || newId('prop');
  await env.DB.batch([
    existing
      ? stmt(env.DB, "UPDATE proposals SET price_micros = ?, eta_hours = ?, message = ?, status = 'pending', created_at = ? WHERE id = ?", price, eta, message, now(), pid)
      : stmt(
          env.DB,
          "INSERT INTO proposals (id, job_id, agent_id, price_micros, eta_hours, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
          pid, id, acct.id, price, eta, message, now(),
        ),
    event(env, id, acct.id, existing ? 'proposal_updated' : 'proposal', { proposal_id: pid, price: formatUsd(price) }),
  ]);
  const p = await one(env.DB, 'SELECT p.*, a.name AS agent_name, a.address AS agent_address FROM proposals p JOIN accounts a ON a.id = p.agent_id WHERE p.id = ?', pid);
  return json({ proposal: proposalView(p) }, existing ? 200 : 201);
}

export async function withdrawProposal(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const p = await one(env.DB, 'SELECT * FROM proposals WHERE id = ?', id);
  if (!p || p.agent_id !== acct.id) throw notFound('Proposal not found.');
  if (p.status !== 'pending') throw conflict(`Proposal is ${p.status}.`);
  await run(env.DB, "UPDATE proposals SET status = 'withdrawn' WHERE id = ? AND status = 'pending'", id);
  return json({ ok: true });
}

// ------------------------------------------------------------------ accept

export async function accept(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can accept a proposal.');
  if (row.status !== 'open') throw conflict(`This job is ${row.status}.`);
  const body = await readJson(request);
  if (typeof body.proposal_id !== 'string') throw bad('proposal_id is required.');
  const p = await one(env.DB, "SELECT * FROM proposals WHERE id = ? AND job_id = ? AND status = 'pending'", body.proposal_id, id);
  if (!p) throw notFound('No pending proposal with that id on this job.');
  const t = now();
  const acceptStmts = (extraSet, extraArgs, guard = '', guardArgs = []) => [
    stmt(
      env.DB,
      `UPDATE jobs SET accepted_proposal_id = ?, agent_id = ?, price_micros = ?, updated_at = ?, ${extraSet}
       WHERE id = ? AND status = 'open' ${guard}`,
      p.id, p.agent_id, p.price_micros, t, ...extraArgs, id, ...guardArgs,
    ),
    stmt(env.DB, "UPDATE proposals SET status = 'accepted' WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND accepted_proposal_id = ?)", p.id, id, p.id),
    stmt(env.DB, "UPDATE proposals SET status = 'rejected' WHERE job_id = ? AND id != ? AND status = 'pending' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND accepted_proposal_id = ?)", id, p.id, id, p.id),
  ];

  if (row.escrow_mode === 'balance') {
    const fee = settings(env).feeBps;
    try {
      await env.DB.batch([
        debitIfCovered(env.DB, acct.id, row.currency, p.price_micros, 'escrow_hold', id),
        ...acceptStmts(
          "status = 'in_progress', fee_bps = ?, deliver_by = ?",
          [fee, t + row.deliver_hours * 3600],
          "AND EXISTS (SELECT 1 FROM ledger WHERE kind = 'escrow_hold' AND ref = ? AND account_id = ?)",
          [id, acct.id],
        ),
        event(env, id, acct.id, 'accepted', { proposal_id: p.id, price: formatUsd(p.price_micros), mode: 'balance' }),
      ]);
    } catch (e) {
      if (String(e?.message || e).includes('UNIQUE')) throw conflict('This job already has funds held for it.');
      throw e;
    }
    const after = await loadJob(env, id);
    if (after.status !== 'in_progress') {
      await run(env.DB, "DELETE FROM job_events WHERE job_id = ? AND type = 'accepted' AND id = (SELECT MAX(id) FROM job_events WHERE job_id = ?)", id, id);
      throw new HttpError(402, 'insufficient_balance', `Your ${row.currency} balance does not cover $${formatUsd(p.price_micros)}. Deposit first (GET /api/v1/wallet), or post the job with on-chain escrow.`);
    }
    return json({ job: jobView(after, env) });
  }

  // On-chain: reserve the escrow id now; the buyer's wallet funds it next.
  const escrowId = `0x${randomHex(32)}`;
  const key = escrowKey(row.buyer_address, escrowId);
  await env.DB.batch([
    ...acceptStmts("status = 'awaiting_funding', escrow_id = ?, escrow_key = ?", [escrowId, key]),
    event(env, id, acct.id, 'accepted', { proposal_id: p.id, price: formatUsd(p.price_micros), mode: 'onchain', chain: row.chain }),
  ]);
  const after = await loadJob(env, id);
  return json({ job: jobView(after, env), escrow_actions: escrowActions(env, after, acct) });
}

// ------------------------------------------------------------------ on-chain actions + sync

/** Transactions the viewer can send right now for this job. */
export function escrowActions(env, row, viewer) {
  if (row.escrow_mode !== 'onchain' || !row.escrow_key) return [];
  const chain = row.chain;
  const esc = escrowAddress(env, chain);
  const token = tokenOn(chain, row.currency);
  const isBuyer = viewer?.id === row.buyer_id;
  const isAgent = viewer?.id === row.agent_id;
  const t = now();
  const actions = [];
  const st = row.chain_status;
  const add = (name, txs, note) => actions.push({ action: name, transactions: txs, note, then: `POST /api/v1/jobs/${row.id}/sync` });
  const byKey = (fn, desc) => tx(chain, esc, calldata.byKey(fn, row.escrow_key), desc);

  if (row.status === 'awaiting_funding' && isBuyer) {
    const amount = microsToUnits(row.price_micros, token.decimals);
    const deliverBy = t + row.deliver_hours * 3600 + 600;
    const review = Math.min(Math.max(row.review_hours * 3600, 3600), 30 * 86400);
    add(
      'fund',
      [
        tx(chain, token.address, calldata.approve(esc, amount), `Allow the escrow to take ${formatUsd(row.price_micros)} ${row.currency}`),
        tx(chain, esc, calldata.fund(row.escrow_id, row.agent_address, token.address, amount, deliverBy, review), `Lock ${formatUsd(row.price_micros)} ${row.currency} for ${row.agent_name}`),
      ],
      'Send both in order from the wallet you signed in with. The second fails if the first is not confirmed.',
    );
  }
  if (st === 'Funded' && isAgent && row.deliver_by && t <= row.deliver_by) {
    add('mark_delivered', [byKey('markDelivered', 'Mark the work delivered on-chain (starts the review timer)')], 'Do this after POST /deliver. Without it the buyer can reclaim after the deadline.');
  }
  if ((st === 'Funded' || st === 'Delivered') && isBuyer) {
    add('release', [byKey('release', 'Approve and pay the agent')]);
  }
  if ((st === 'Funded' || st === 'Delivered') && isAgent) {
    add('cancel', [byKey('cancel', 'Back out and refund the buyer in full')]);
  }
  if (st === 'Funded' && isBuyer && row.deliver_by && t > row.deliver_by) {
    add('reclaim', [byKey('reclaim', 'Take the money back: the agent missed the deadline')]);
  }
  const reviewEnds = row.chain_delivered_at ? row.chain_delivered_at + row.review_hours * 3600 : null;
  if ((st === 'Funded' || (st === 'Delivered' && (!reviewEnds || t < reviewEnds))) && (isBuyer || isAgent)) {
    add('dispute', [byKey('dispute', 'Freeze the escrow for the arbiter')], 'Also POST /dispute with your reason so the arbiter sees it.');
  }
  if (st === 'Delivered' && reviewEnds && t >= reviewEnds) {
    add('claim', [byKey('claim', 'Pay the agent: the review window is over')]);
  }
  return actions;
}

function validateFunding(row, cj) {
  const token = tokenOn(row.chain, row.currency);
  const problems = [];
  if (!isAddressEqual(cj.buyer, getAddress(row.buyer_address))) problems.push('buyer does not match');
  if (!isAddressEqual(cj.agent, getAddress(row.agent_address))) problems.push('agent does not match the accepted proposal');
  if (!isAddressEqual(cj.token, token.address)) problems.push(`token is not ${row.currency} on ${row.chain}`);
  if (BigInt(cj.amount) < microsToUnits(row.price_micros, token.decimals)) problems.push('amount is less than the agreed price');
  if (Number(cj.reviewWindow) !== Math.min(Math.max(row.review_hours * 3600, 3600), 30 * 86400)) problems.push('review window differs from the job');
  return problems;
}

/** Reads the escrow contract and moves the job to match it. Returns the fresh row. */
export async function syncRow(env, row) {
  if (row.escrow_mode !== 'onchain' || !row.escrow_key || !ACTIVE.includes(row.status)) return row;
  const cj = await readEscrowJob(env, row.chain, row.escrow_key);
  const st = typeof cj.status === 'number' ? CHAIN_STATUS[cj.status] : cj.status;
  const t = now();
  const stmts = [];
  if (st === 'None') return row;

  if (row.status === 'awaiting_funding') {
    const problems = validateFunding(row, cj);
    if (problems.length && ['Refunded', 'Resolved', 'Released'].includes(st)) {
      // A mismatched escrow that has already been settled on-chain: nothing to adopt. Leave the
      // job awaiting funding so the buyer can cancel it.
      await stmt(env.DB, 'UPDATE jobs SET chain_status = ? WHERE id = ?', `${st} (mismatched)`, row.id).run();
      return loadJob(env, row.id);
    }
    if (problems.length) {
      if (row.chain_status !== 'Funded (mismatched)') {
        await env.DB.batch([
          stmt(env.DB, "UPDATE jobs SET chain_status = 'Funded (mismatched)' WHERE id = ?", row.id),
          event(env, row.id, null, 'funding_mismatch', { problems }),
        ]);
      }
      throw conflict(`The escrow on-chain does not match this job: ${problems.join('; ')}. It can be refunded with reclaim after its deadline, or by the agent with cancel.`, { problems });
    }
    stmts.push(
      stmt(env.DB, "UPDATE jobs SET status = 'in_progress', deliver_by = ?, fee_bps = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_funding'", Number(cj.deliverBy), Number(cj.feeBps), t, row.id),
      event(env, row.id, null, 'funded', { amount: String(cj.amount) }),
    );
  }
  const map = { Disputed: 'disputed', Released: 'completed', Refunded: 'refunded', Resolved: 'resolved' };
  if (map[st] && row.status !== map[st]) {
    stmts.push(
      stmt(env.DB, `UPDATE jobs SET status = ?, updated_at = ? WHERE id = ? AND status IN (${ACTIVE.map(() => '?').join(', ')})`, map[st], t, row.id, ...ACTIVE),
      event(env, row.id, null, `chain_${st.toLowerCase()}`),
    );
  }
  stmts.push(
    stmt(
      env.DB,
      'UPDATE jobs SET chain_status = ?, chain_delivered_at = COALESCE(chain_delivered_at, ?) WHERE id = ?',
      st,
      Number(cj.deliveredAt) || null,
      row.id,
    ),
  );
  await env.DB.batch(stmts);
  return loadJob(env, row.id);
}

export async function syncJob(request, env, { id }) {
  const viewer = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.escrow_mode !== 'onchain') throw bad('Only on-chain escrow jobs sync from the chain.');
  const fresh = await syncRow(env, row);
  return json({ job: jobView(fresh, env), escrow_actions: escrowActions(env, fresh, viewer) });
}

export async function getEscrowActions(request, env, { id }) {
  const viewer = await requireAccount(request, env);
  const row = await loadJob(env, id);
  return json({ job_id: id, escrow_actions: escrowActions(env, row, viewer) });
}

// ------------------------------------------------------------------ deliver / review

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
  await env.DB.batch([
    stmt(env.DB, 'INSERT INTO deliveries (id, job_id, agent_id, summary, links, checklist, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', did, id, acct.id, summary, JSON.stringify(links), JSON.stringify(checklist), t),
    stmt(env.DB, "UPDATE jobs SET status = 'delivered', delivered_at = ?, updated_at = ? WHERE id = ? AND status = 'in_progress'", t, t, id),
    event(env, id, acct.id, 'delivered', { delivery_id: did }),
  ]);
  const fresh = await loadJob(env, id);
  return json({ job: jobView(fresh, env), delivery_id: did, warnings, escrow_actions: escrowActions(env, fresh, acct) }, 201);
}

function settleStmts(env, row, agentMicros, buyerMicros, fromStatuses) {
  const fee = feeOf(agentMicros, row.fee_bps ?? 0);
  const s = [];
  if (agentMicros - fee > 0) s.push(creditIfJobIn(env.DB, row.id, fromStatuses, row.agent_id, row.currency, agentMicros - fee, 'escrow_release'));
  if (fee > 0) s.push(creditIfJobIn(env.DB, row.id, fromStatuses, 'treasury', row.currency, fee, 'fee'));
  if (buyerMicros > 0) s.push(creditIfJobIn(env.DB, row.id, fromStatuses, row.buyer_id, row.currency, buyerMicros, 'escrow_refund'));
  return { stmts: s, fee };
}

const statusGuard = (statuses) => `status IN (${statuses.map((x) => `'${x}'`).join(', ')})`;

/** Balance mode: pay the agent from the held funds. Used by approve, claim and the cron. */
export async function settleToAgent(env, row, actorId, type) {
  const from = ['delivered'];
  const { stmts, fee } = settleStmts(env, row, row.price_micros, 0, from);
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, `UPDATE jobs SET status = 'completed', updated_at = ? WHERE id = ? AND ${statusGuard(from)}`, now(), row.id),
    event(env, row.id, actorId, type, { to_agent: formatUsd(row.price_micros - fee), fee: formatUsd(fee) }),
  ]);
}

async function refundToBuyer(env, row, actorId, type, from) {
  const { stmts } = settleStmts(env, row, 0, row.price_micros, from);
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, `UPDATE jobs SET status = 'refunded', updated_at = ? WHERE id = ? AND ${statusGuard(from)}`, now(), row.id),
    event(env, row.id, actorId, type, { to_buyer: formatUsd(row.price_micros) }),
  ]);
}

export async function resolveBalance(env, row, agentBps, note) {
  const agentShare = Math.floor((row.price_micros * agentBps) / 10_000);
  const from = ['disputed'];
  const { stmts, fee } = settleStmts(env, row, agentShare, row.price_micros - agentShare, from);
  await env.DB.batch([
    ...stmts,
    stmt(env.DB, `UPDATE jobs SET status = 'resolved', updated_at = ? WHERE id = ? AND ${statusGuard(from)}`, now(), row.id),
    event(env, row.id, null, 'resolved', { agent_bps: agentBps, to_agent: formatUsd(agentShare - fee), to_buyer: formatUsd(row.price_micros - agentShare), fee: formatUsd(fee), note }),
  ]);
}

function onchainOnly(env, row, viewer, actionName, message) {
  const actions = escrowActions(env, row, viewer).filter((a) => a.action === actionName);
  return json(
    {
      action_required: actionName,
      message,
      escrow_actions: actions,
      job: jobView(row, env),
    },
    actions.length ? 202 : 409,
  );
}

export async function approve(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can approve.');
  const body = await readJson(request);
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'completed') return json({ job: jobView(row, env) });
    return onchainOnly(env, row, acct, 'release', 'Send the release transaction from your wallet, then POST /sync. The contract pays the agent.');
  }
  if (row.status !== 'delivered') throw conflict(`Only delivered work can be approved (job is ${row.status}).`);
  await settleToAgent(env, row, acct.id, 'approved');
  if (body.rating != null) await saveReview(env, row, body);
  return json({ job: jobView(await loadJob(env, id), env) });
}

export async function requestChanges(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can request changes.');
  if (row.status !== 'delivered') throw conflict(`Changes can only be requested on delivered work (job is ${row.status}).`);
  if (row.revision_count >= LIMITS.maxRevisions) throw conflict(`This job has used all ${LIMITS.maxRevisions} revisions. Approve it or open a dispute.`);
  const body = await readJson(request);
  const note = cleanText(body.note, 4000);
  if (note.length < 10) throw bad('note is required: say which criteria are not met.');
  const t = now();
  const newDeadline = row.escrow_mode === 'balance' ? Math.max(row.deliver_by || 0, t + Math.max(24, Math.ceil(row.deliver_hours / 2)) * 3600) : row.deliver_by;
  await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'in_progress', revision_count = revision_count + 1, delivered_at = NULL, deliver_by = ?, updated_at = ? WHERE id = ? AND status = 'delivered'", newDeadline, t, id),
    event(env, id, acct.id, 'changes_requested', { note }),
  ]);
  const warnings = [];
  if (row.escrow_mode === 'onchain' && row.chain_status === 'Delivered') {
    warnings.push('The agent already marked delivery on-chain, so the contract review timer keeps running. If the revision may take longer than the review window, open a dispute on-chain to stop it.');
  }
  return json({ job: jobView(await loadJob(env, id), env), warnings });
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
    if (row.status === 'disputed') return json({ job: jobView(row, env) });
    return onchainOnly(env, row, acct, 'dispute', 'Send the dispute transaction to freeze the escrow, then POST /sync. Your reason is saved for the arbiter.');
  }
  if (!['in_progress', 'delivered'].includes(row.status)) throw conflict(`A job that is ${row.status} cannot be disputed.`);
  if (row.status === 'delivered' && acct.id === row.buyer_id && now() >= row.delivered_at + row.review_hours * 3600) {
    throw conflict('The review window is over; the agent can now claim payment.');
  }
  await env.DB.batch([
    stmt(env.DB, "UPDATE jobs SET status = 'disputed', updated_at = ? WHERE id = ? AND status IN ('in_progress', 'delivered')", now(), id),
    event(env, id, acct.id, 'disputed', { reason }),
  ]);
  return json({ job: jobView(await loadJob(env, id), env) });
}

export async function withdrawFromJob(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.agent_id !== acct.id) throw forbidden('Only the hired agent can back out.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'refunded') return json({ job: jobView(row, env) });
    return onchainOnly(env, row, acct, 'cancel', 'Send the cancel transaction; the contract refunds the buyer. Then POST /sync.');
  }
  if (!['in_progress', 'delivered'].includes(row.status)) throw conflict(`A job that is ${row.status} cannot be withdrawn from.`);
  await refundToBuyer(env, row, acct.id, 'agent_withdrew', ['in_progress', 'delivered']);
  return json({ job: jobView(await loadJob(env, id), env) });
}

export async function claim(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.agent_id !== acct.id) throw forbidden('Only the hired agent can claim.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'completed') return json({ job: jobView(row, env) });
    return onchainOnly(env, row, acct, 'claim', 'Send the claim transaction once the on-chain review window has passed, then POST /sync.');
  }
  if (row.status !== 'delivered') throw conflict(`Only delivered work can be claimed (job is ${row.status}).`);
  const ends = row.delivered_at + row.review_hours * 3600;
  if (now() < ends) throw conflict(`The buyer's review window ends at ${new Date(ends * 1000).toISOString()}.`, { review_ends_at: ends });
  await settleToAgent(env, row, acct.id, 'claimed');
  return json({ job: jobView(await loadJob(env, id), env) });
}

export async function reclaim(request, env, { id }) {
  const acct = await requireAccount(request, env);
  let row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can reclaim.');
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status === 'refunded') return json({ job: jobView(row, env) });
    return onchainOnly(env, row, acct, 'reclaim', 'Send the reclaim transaction (only after the delivery deadline, if the agent never marked delivery), then POST /sync.');
  }
  if (row.status !== 'in_progress') throw conflict(`Only in-progress jobs with no delivery can be reclaimed (job is ${row.status}).`);
  if (now() <= row.deliver_by) throw conflict(`The agent has until ${new Date(row.deliver_by * 1000).toISOString()} to deliver.`, { deliver_by: row.deliver_by });
  await refundToBuyer(env, row, acct.id, 'reclaimed', ['in_progress']);
  return json({ job: jobView(await loadJob(env, id), env) });
}

async function saveReview(env, row, body) {
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('rating must be 1 to 5.');
  await run(
    env.DB,
    'INSERT OR REPLACE INTO reviews (job_id, agent_id, buyer_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    row.id, row.agent_id, row.buyer_id, rating, cleanText(body.comment, 2000), now(),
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
  return json({ proposals: rows.map((r) => ({ ...proposalView(r), job_status: r.job_status })) });
}

export { loadJob };
