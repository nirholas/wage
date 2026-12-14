import { requireAdmin } from '../lib/auth.js';
import { b32, calldata, escrowAddress, tx } from '../lib/chain.js';
import { all, one, parseJsonCol, run, stmt } from '../lib/db.js';
import { bad, conflict, json, notFound, readJson } from '../lib/http.js';
import { newId, now } from '../lib/ids.js';
import { balances, debitIfCovered, entry } from '../lib/ledger.js';
import { formatUsd, parseUsd } from '../lib/money.js';
import { CURRENCIES } from '../config.js';
import { cleanText } from '../lib/safety.js';
import { itemsPassing } from '../lib/checks.js';
import { jobView, loadJob, resolveBalance, syncRow } from './jobs.js';
import { payoutView, reversePayout } from './wallet.js';

export async function listDisputes(request, env) {
  requireAdmin(request, env);
  const rows = await all(env.DB, "SELECT id FROM jobs WHERE status = 'disputed' ORDER BY updated_at ASC LIMIT 100");
  const out = [];
  for (const r of rows) {
    const job = await loadJob(env, r.id);
    const events = await all(env.DB, "SELECT type, actor_id, data, created_at FROM job_events WHERE job_id = ? AND type IN ('disputed', 'dispute_reason', 'changes_requested', 'delivered') ORDER BY id", r.id);
    const deliveries = await all(env.DB, 'SELECT summary, links, checklist, created_at FROM deliveries WHERE job_id = ? ORDER BY created_at', r.id);
    out.push({
      job: jobView(job, env),
      events: events.map((e) => ({ ...e, data: parseJsonCol(e.data, {}) })),
      deliveries: deliveries.map((d) => ({ ...d, links: parseJsonCol(d.links, []), checklist: parseJsonCol(d.checklist, []) })),
    });
  }
  return json({ disputes: out });
}

/**
 * Decide a dispute. Balance mode settles immediately. On-chain mode returns the resolve
 * transaction for the arbiter wallet to sign (the API never holds the arbiter key).
 */
export async function resolveDispute(request, env, { id }) {
  requireAdmin(request, env);
  const body = await readJson(request);
  const bps = Number(body.agent_bps);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw bad('agent_bps must be 0 to 10000 (share of the escrow that goes to the agent).');
  const note = cleanText(body.note, 2000);
  let row = await loadJob(env, id);
  if (row.escrow_mode === 'onchain') {
    row = await syncRow(env, row);
    if (row.status !== 'disputed') throw conflict(`Job is ${row.status} on-chain, not disputed.`);
    const esc = escrowAddress(env, row.chain);
    return json(
      {
        action_required: 'resolve',
        transactions: [tx(row.chain, esc, calldata.resolve(row.chain_job_id, bps, b32(`wage:${row.id}:resolve:${note}`)), `Arbiter: ${bps / 100}% to the agent`)],
        kleros: 'If the arbiter is WageKlerosArbiter, call propose(jobId, bps, reason) on it instead; either party can escalate to Kleros before the proposal deadline.',
        note: 'Send from the arbiter wallet, then POST /api/v1/jobs/:id/sync.',
      },
      202,
    );
  }
  if (row.status !== 'disputed') throw conflict(`Job is ${row.status}, not disputed.`);
  await resolveBalance(env, row, bps, note);
  return json({ job: jobView(await loadJob(env, id), env) });
}

export async function listPayouts(request, env) {
  requireAdmin(request, env);
  const status = new URL(request.url).searchParams.get('status') || 'requested';
  const rows = await all(
    env.DB,
    `SELECT p.*, a.name AS account_name, a.address AS account_address FROM payouts p JOIN accounts a ON a.id = p.account_id
     WHERE (? = 'all' OR p.status = ?) ORDER BY p.created_at ASC LIMIT 200`,
    status,
    status,
  );
  return json({ payouts: rows.map((p) => ({ ...payoutView(p), account: { id: p.account_id, name: p.account_name, address: p.account_address } })) });
}

// processing = the payout runner has claimed it and may have sent money. It can only end as
// sent or failed (after a human checks the chain or Wise), never be picked up again by itself.
const TRANSITIONS = {
  requested: ['approved', 'cancelled'],
  approved: ['processing', 'sent', 'failed', 'cancelled'],
  processing: ['sent', 'failed'],
  failed: ['approved', 'cancelled'],
};

export async function updatePayout(request, env, { id }) {
  requireAdmin(request, env);
  const body = await readJson(request);
  const p = await one(env.DB, 'SELECT * FROM payouts WHERE id = ?', id);
  if (!p) throw notFound('Payout not found.');
  const to = body.status;
  if (!(TRANSITIONS[p.status] || []).includes(to)) throw conflict(`A ${p.status} payout cannot become ${to}.`);
  const note = cleanText(body.note, 1000);
  if (to === 'cancelled') {
    await reversePayout(env, p, note || 'cancelled by operator');
  } else {
    if (to === 'sent' && !body.tx_ref) throw bad('tx_ref (tx hash or provider transfer id) is required when marking a payout sent.');
    const changed = await run(
      env.DB,
      'UPDATE payouts SET status = ?, tx_ref = COALESCE(?, tx_ref), note = ?, updated_at = ? WHERE id = ? AND status = ?',
      to,
      body.tx_ref ? cleanText(String(body.tx_ref), 200) : null,
      note,
      now(),
      id,
      p.status,
    );
    if (!changed) throw conflict('Payout changed in the meantime; reload it.');
    if (to === 'sent') {
      // Payout speed shows on agent profiles: exponentially weighted average of request→sent.
      const secs = Math.max(0, now() - p.created_at);
      await env.DB.batch([
        stmt(env.DB, 'INSERT INTO agent_stats (account_id) VALUES (?) ON CONFLICT (account_id) DO NOTHING', p.account_id),
        stmt(env.DB, 'UPDATE agent_stats SET payout_seconds = CASE WHEN payout_seconds IS NULL THEN ? ELSE (payout_seconds * 4 + ?) / 5 END WHERE account_id = ?', secs, secs, p.account_id),
      ]);
    }
  }
  return json({ payout: payoutView(await one(env.DB, 'SELECT * FROM payouts WHERE id = ?', id)) });
}

export async function stats(request, env) {
  requireAdmin(request, env);
  const jobs = await all(env.DB, 'SELECT status, COUNT(*) AS n, SUM(COALESCE(price_micros, 0)) AS volume FROM jobs GROUP BY status');
  const accounts = await one(env.DB, "SELECT COUNT(*) AS total, SUM(is_agent) AS agents FROM accounts WHERE id != 'treasury'");
  const treasury = await all(env.DB, "SELECT currency, SUM(amount_micros) AS micros FROM ledger WHERE account_id = 'treasury' GROUP BY currency");
  // Money users have put in and not yet taken out: what the platform wallets must hold.
  const held = await all(env.DB, "SELECT currency, SUM(amount_micros) AS micros FROM ledger WHERE account_id != 'treasury' AND kind IN ('deposit', 'x402_deposit', 'payout', 'payout_reversal', 'adjustment') GROUP BY currency");
  return json({
    jobs: jobs.map((j) => ({ status: j.status, count: j.n, volume: formatUsd(j.volume || 0) })),
    accounts,
    treasury_fees: Object.fromEntries(treasury.map((t) => [t.currency, formatUsd(t.micros)])),
    user_funds_custodied: Object.fromEntries(held.map((t) => [t.currency, formatUsd(t.micros)])),
  });
}

/**
 * Manual credit or debit of a platform balance: fiat received off-chain, a correction, a goodwill
 * credit. Every adjustment is its own ledger row with a note in the response log; nothing is edited.
 */
export async function adjustBalance(request, env, { id }) {
  requireAdmin(request, env);
  const body = await readJson(request);
  const acct = await one(env.DB, 'SELECT id FROM accounts WHERE id = ?', id);
  if (!acct) throw notFound('Account not found.');
  if (!CURRENCIES.includes(body.currency)) throw bad(`currency must be one of: ${CURRENCIES.join(', ')}.`);
  if (!['credit', 'debit'].includes(body.direction)) throw bad('direction must be "credit" or "debit".');
  const amount = parseUsd(body.amount);
  const note = cleanText(body.note, 500);
  if (note.length < 3) throw bad('note is required: why this adjustment is made.');
  const ref = `${newId('adj')}:${note}`.slice(0, 500);
  if (body.direction === 'credit') {
    await entry(env.DB, id, body.currency, amount, 'adjustment', ref).run();
  } else {
    const r = await debitIfCovered(env.DB, id, body.currency, amount, 'adjustment', ref).run();
    if (!r.meta?.changes) throw conflict('The balance does not cover that debit.');
  }
  const bal = await balances(env.DB, id);
  return json({ ok: true, ref, balances: Object.fromEntries(Object.entries(bal).map(([c, m]) => [c, formatUsd(m)])) });
}

/** Mark a job as funded by the platform ("house" jobs seed demand; shown with a badge). */
export async function setHouse(request, env, { id }) {
  requireAdmin(request, env);
  const body = await readJson(request);
  const changed = await run(env.DB, 'UPDATE jobs SET house = ? WHERE id = ?', body.house === false ? 0 : 1, id);
  if (!changed) throw notFound('Job not found.');
  return json({ job: jobView(await loadJob(env, id), env) });
}

/** Record an identity check (done with a KYC provider of your choice). Gates fiat payouts when KYC_REQUIRED_FOR_FIAT=1. */
export async function setKyc(request, env, { id }) {
  requireAdmin(request, env);
  const body = await readJson(request);
  const level = Number(body.level);
  if (![0, 1].includes(level)) throw bad('level must be 0 (none) or 1 (verified person).');
  const changed = await run(
    env.DB,
    'UPDATE accounts SET kyc_level = ?, kyc_provider = ?, kyc_ref = ?, kyc_at = ? WHERE id = ?',
    level, cleanText(body.provider, 60) || null, cleanText(body.ref, 200) || null, level ? now() : null, id,
  );
  if (!changed) throw notFound('Account not found.');
  return json({ ok: true, account_id: id, kyc_level: level });
}

/** x402 payments, newest first. 'verified' rows older than a few minutes need reconciling. */
export async function listX402(request, env) {
  requireAdmin(request, env);
  const status = new URL(request.url).searchParams.get('status');
  const rows = await all(env.DB, `SELECT * FROM x402_payments ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT 200`, ...(status ? [status] : []));
  return json({ payments: rows.map((r) => ({ ...r, amount: formatUsd(r.amount_micros) })) });
}

/** ERC-8004 feedback waiting to be posted by scripts/reputation.mjs. */
export async function listReputation(request, env) {
  requireAdmin(request, env);
  const status = new URL(request.url).searchParams.get('status') || 'pending';
  const rows = await all(
    env.DB,
    `SELECT f.*, j.category, r.rating FROM reputation_feedback f JOIN jobs j ON j.id = f.job_id LEFT JOIN reviews r ON r.job_id = f.job_id
     WHERE f.status = ? ORDER BY f.created_at LIMIT 200`,
    status,
  );
  return json({ feedback: rows });
}

/** Called by scripts/reputation.mjs after it posts (or gives up on) a feedback entry. */
export async function updateReputation(request, env, { id }) {
  requireAdmin(request, env);
  const body = await readJson(request);
  if (!['sent', 'failed', 'skipped'].includes(body.status)) throw bad('status must be sent, failed or skipped.');
  const changed = await run(
    env.DB,
    "UPDATE reputation_feedback SET status = ?, tx_hash = COALESCE(?, tx_hash), last_error = ?, attempts = attempts + 1, updated_at = ? WHERE job_id = ? AND status IN ('pending', 'failed')",
    body.status, body.tx_hash ? cleanText(String(body.tx_hash), 80) : null, body.error ? cleanText(String(body.error), 300) : null, now(), id,
  );
  if (!changed) throw notFound('No pending feedback for that job.');
  return json({ ok: true });
}

/**
 * For scripts/evaluator.mjs: on-chain jobs that opted into auto-release, with the items (or the
 * whole job) whose latest automatic checks passed and that are not paid yet.
 */
export async function listEvaluations(request, env) {
  requireAdmin(request, env);
  const jobsDue = await all(
    env.DB,
    "SELECT * FROM jobs WHERE escrow_mode = 'onchain' AND auto_release = 1 AND chain_job_id IS NOT NULL AND status IN ('in_progress', 'delivered') ORDER BY updated_at LIMIT 100",
  );
  const out = [];
  for (const j of jobsDue) {
    const d = await one(env.DB, 'SELECT check_results, checks_passed FROM deliveries WHERE job_id = ? ORDER BY created_at DESC LIMIT 1', j.id);
    if (!d) continue;
    const results = parseJsonCol(d.check_results, []);
    const items = await all(env.DB, 'SELECT * FROM job_items WHERE job_id = ? ORDER BY idx', j.id);
    if (items.length) {
      for (const idx of itemsPassing(results, items.length)) {
        const it = items[idx];
        if (it.status === 'pending') out.push({ job_id: j.id, chain: j.chain, chain_job_id: j.chain_job_id, currency: j.currency, item: idx, amount_micros: it.price_micros });
      }
    } else if (d.checks_passed === 1) {
      out.push({ job_id: j.id, chain: j.chain, chain_job_id: j.chain_job_id, currency: j.currency, item: null, amount_micros: null });
    }
  }
  return json({ evaluations: out });
}

/** Claims an item for the evaluator before it sends release(), so an item is never paid twice. */
export async function claimEvaluation(request, env, { id, idx }) {
  requireAdmin(request, env);
  const changed = await run(env.DB, "UPDATE job_items SET status = 'releasing' WHERE job_id = ? AND idx = ? AND status = 'pending'", id, Number(idx));
  if (!changed) throw conflict('That item is not pending (already claimed or paid).');
  return json({ ok: true });
}
