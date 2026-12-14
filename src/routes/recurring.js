// Recurring jobs: the same job posted on a schedule ("refresh this lead list every Monday"), and
// optionally the same agent rehired at the same price, funded from the buyer's balance. Repeat
// buyers are what keeps a marketplace alive; this makes repeat work one setup instead of N posts.

import { requireAccount } from '../lib/auth.js';
import { all, one, parseJsonCol, run, stmt } from '../lib/db.js';
import { bad, conflict, json, notFound, readJson } from '../lib/http.js';
import { newId, now } from '../lib/ids.js';
import { insertJobStmts, intIn, parseJobSpec } from '../lib/jobspec.js';
import { formatUsd } from '../lib/money.js';
import { event, hire, loadJob } from './jobs.js';

function view(r) {
  return {
    id: r.id,
    status: r.status,
    every_hours: r.every_hours,
    next_run_at: r.next_run_at,
    runs: r.runs,
    max_runs: r.max_runs,
    rehire: r.agent_id ? { agent_id: r.agent_id, price: formatUsd(r.price_micros) } : null,
    last_job_id: r.last_job_id,
    last_error: r.last_error,
    untrusted: { job: parseJsonCol(r.spec, {}) },
    created_at: r.created_at,
  };
}

export async function createRecurring(request, env) {
  const acct = await requireAccount(request, env);
  const body = await readJson(request);
  const jobBody = body.job && typeof body.job === 'object' ? body.job : null;
  if (!jobBody) throw bad('job is required: the same body you would send to POST /api/v1/jobs.');
  const spec = parseJobSpec(env, jobBody);
  if (spec.mode !== 'balance') throw bad('Recurring jobs use balance escrow (they are funded automatically from your balance).');
  const every = intIn(body.every_hours, 168, 24, 24 * 90, 'every_hours');
  const maxRuns = body.max_runs == null ? null : intIn(body.max_runs, null, 1, 1000, 'max_runs');
  let agentId = null;
  let price = null;
  if (body.rehire_job_id) {
    const prev = await one(env.DB, "SELECT * FROM jobs WHERE id = ? AND buyer_id = ? AND status = 'completed'", String(body.rehire_job_id), acct.id);
    if (!prev) throw bad('rehire_job_id must be one of your completed jobs.');
    if (prev.currency !== spec.currency) throw bad('The rehired job and the recurring job must use the same currency.');
    agentId = prev.agent_id;
    price = prev.price_micros;
    if (price > spec.budget) throw bad('The rehire price is above this job\'s budget.');
  }
  const start = body.start_at == null ? now() : intIn(body.start_at, now(), now(), now() + 365 * 86400, 'start_at');
  const count = await one(env.DB, "SELECT COUNT(*) AS n FROM recurring_jobs WHERE buyer_id = ? AND status != 'ended'", acct.id);
  if ((count?.n || 0) >= 50) throw conflict('At most 50 active recurring jobs per account.');
  const id = newId('rec');
  const t = now();
  await run(
    env.DB,
    'INSERT INTO recurring_jobs (id, buyer_id, spec, every_hours, next_run_at, agent_id, price_micros, max_runs, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, acct.id, JSON.stringify(jobBody), every, start, agentId, price, maxRuns, 'active', t, t,
  );
  return json({ recurring: view(await one(env.DB, 'SELECT * FROM recurring_jobs WHERE id = ?', id)), note: 'The first job is created within a few minutes of start_at.' }, 201);
}

export async function listRecurring(request, env) {
  const acct = await requireAccount(request, env);
  const rows = await all(env.DB, "SELECT * FROM recurring_jobs WHERE buyer_id = ? AND status != 'ended' ORDER BY created_at DESC LIMIT 100", acct.id);
  return json({ recurring: rows.map(view) });
}

async function own(env, request, id) {
  const acct = await requireAccount(request, env);
  const r = await one(env.DB, 'SELECT * FROM recurring_jobs WHERE id = ? AND buyer_id = ?', id, acct.id);
  if (!r) throw notFound('Recurring job not found.');
  return r;
}

export async function getRecurring(request, env, { id }) {
  return json({ recurring: view(await own(env, request, id)) });
}

export async function setRecurringStatus(request, env, { id, action }) {
  const r = await own(env, request, id);
  const status = { pause: 'paused', resume: 'active', end: 'ended' }[action];
  if (!status) throw notFound();
  if (r.status === 'ended') throw conflict('This recurring job has ended.');
  await run(env.DB, 'UPDATE recurring_jobs SET status = ?, last_error = CASE WHEN ? = \'active\' THEN NULL ELSE last_error END, next_run_at = CASE WHEN ? = \'active\' AND next_run_at < ? THEN ? ELSE next_run_at END, updated_at = ? WHERE id = ?', status, status, status, now(), now(), now(), id);
  return json({ recurring: view(await one(env.DB, 'SELECT * FROM recurring_jobs WHERE id = ?', id)) });
}

/** Cron: create the jobs that are due. Each schedule row is claimed atomically, so it runs once. */
export async function runRecurring(env, limit = 25) {
  const t = now();
  const due = await all(env.DB, "SELECT * FROM recurring_jobs WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at LIMIT ?", t, limit);
  const report = { due: due.length, posted: 0, rehired: 0, paused: 0 };
  for (const r of due) {
    const claimed = await run(env.DB, 'UPDATE recurring_jobs SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ? AND status = \'active\'', r.next_run_at + r.every_hours * 3600, t, r.id, r.next_run_at);
    if (!claimed) continue;
    const buyer = await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', r.buyer_id);
    let jobId = null;
    let error = null;
    try {
      const spec = parseJobSpec(env, parseJsonCol(r.spec, {}));
      const { id, stmts } = insertJobStmts(env, spec, r.buyer_id, { recurringId: r.id, pricing: r.agent_id ? 'fixed' : 'bid' });
      jobId = id;
      const pid = r.agent_id ? newId('prop') : null;
      await env.DB.batch([
        ...stmts,
        ...(pid ? [stmt(env.DB, "INSERT INTO proposals (id, job_id, agent_id, price_micros, eta_hours, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)", pid, id, r.agent_id, r.price_micros, spec.deliverHours, `Rehired by recurring job ${r.id}.`, t)] : []),
        event(env, id, r.buyer_id, 'posted', { recurring_id: r.id, run: r.runs + 1 }),
      ]);
      if (pid) {
        try {
          await hire(env, await loadJob(env, id), buyer, { id: pid, agent_id: r.agent_id, price_micros: r.price_micros });
          report.rehired++;
        } catch (e) {
          // Can't fund the rehire: post it as an open job instead and pause the schedule.
          await env.DB.batch([
            stmt(env.DB, "UPDATE proposals SET status = 'withdrawn' WHERE id = ?", pid),
            stmt(env.DB, "UPDATE jobs SET pricing = 'bid' WHERE id = ?", id),
          ]);
          error = `rehire failed: ${e.message}`;
        }
      } else report.posted++;
    } catch (e) {
      error = e.message;
    }
    const runs = r.runs + (jobId ? 1 : 0);
    const ended = r.max_runs && runs >= r.max_runs;
    await run(
      env.DB,
      'UPDATE recurring_jobs SET runs = ?, last_job_id = COALESCE(?, last_job_id), last_error = ?, status = ?, updated_at = ? WHERE id = ?',
      runs, jobId, error, ended ? 'ended' : error ? 'paused' : 'active', t, r.id,
    );
    if (error) {
      report.paused++;
      await run(env.DB, 'INSERT INTO events (account_id, type, job_id, data, created_at) VALUES (?, ?, ?, ?, ?)', r.buyer_id, 'recurring.paused', jobId, JSON.stringify({ recurring_id: r.id, error }), t);
    }
  }
  return report;
}
