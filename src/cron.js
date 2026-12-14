import { all, run } from './lib/db.js';
import { now } from './lib/ids.js';
import { deliverDue, pruneEvents } from './lib/webhooks.js';
import { runRecurring } from './routes/recurring.js';
import { probeDue, rollupReliability } from './lib/probe.js';
import { loadJob, settleToAgent, syncCancelled, syncRow } from './routes/jobs.js';

/**
 * Runs every minute. Each step is bounded, so a backlog drains over several runs instead of one
 * run timing out:
 *  - webhooks: deliver what the outbox triggers queued (signed, with retries and backoff)
 *  - balance escrow: pay the agent when the buyer's review window has passed with no answer
 *    (the same rule the contract's claim() enforces on-chain)
 *  - recurring jobs that are due
 *  - on-chain escrow: re-read active jobs so the board reflects the contract (every 10 minutes)
 *  - x402 Bazaar: probe a few due endpoints (BAZAAR_PROBES a minute, default 6; 0 turns it off)
 *    and roll reliability up per provider (hourly)
 *  - housekeeping: expired challenges, old events and delivered webhooks (hourly, at :15)
 *
 * Money first (auto-pay), then the optional work under a wall-clock budget (CRON_BUDGET_MS, default
 * 25 s): once it is spent, chain syncs and probes stop and pick up on the next run.
 */
export async function runCron(env, { minute = new Date().getUTCMinutes(), clock = Date.now } = {}) {
  const t = now();
  const started = clock();
  const budget = Number(env.CRON_BUDGET_MS) > 0 ? Number(env.CRON_BUDGET_MS) : 25_000;
  const report = { auto_paid: 0, synced: 0, sync_errors: 0 };
  const spent = () => {
    if (clock() - started < budget) return false;
    report.budget_exhausted = true;
    return true;
  };

  report.webhooks = await deliverDue(env).catch((e) => ({ error: String(e?.message || e) }));

  // jobs_review_due covers status = 'delivered'; the window check runs on that small set.
  const due = await all(
    env.DB,
    "SELECT id FROM jobs WHERE status = 'delivered' AND escrow_mode = 'balance' AND delivered_at <= ? AND delivered_at + review_hours * 3600 <= ? LIMIT 50",
    t - 3600,
    t,
  );
  for (const { id } of due) {
    try {
      await settleToAgent(env, await loadJob(env, id), null, 'auto_paid_after_review_window');
      report.auto_paid++;
    } catch (e) {
      console.warn('auto-pay failed', id, e?.message || e);
    }
  }

  report.recurring = await runRecurring(env).catch((e) => ({ error: String(e?.message || e) }));

  if (minute % 10 === 0) {
    // Least recently synced first, stamped before the attempt, so jobs that never change (or fail)
    // rotate out instead of taking every slot.
    const active = await all(
      env.DB,
      "SELECT id FROM jobs WHERE escrow_mode = 'onchain' AND status IN ('awaiting_funding', 'in_progress', 'delivered', 'disputed') ORDER BY last_synced_at ASC LIMIT 25",
    );
    for (const { id } of active) {
      if (spent()) break;
      await run(env.DB, 'UPDATE jobs SET last_synced_at = ? WHERE id = ?', now(), id);
      try {
        await syncRow(env, await loadJob(env, id));
        report.synced++;
      } catch (e) {
        report.sync_errors++;
        console.warn('sync failed', id, e?.message || e);
      }
    }
    // Cancelled on-chain jobs whose funding may still land (cancel raced a pending openJob), or that
    // were funded late and still hold money: watch them for two weeks.
    const late = await all(
      env.DB,
      `SELECT id FROM jobs WHERE escrow_mode = 'onchain' AND status = 'cancelled' AND escrow_id IS NOT NULL
         AND updated_at > ? AND (chain_job_id IS NULL OR chain_status IN ('Funded', 'Submitted'))
       ORDER BY last_synced_at ASC LIMIT 5`,
      now() - 14 * 86400,
    );
    for (const { id } of late) {
      if (spent()) break;
      await run(env.DB, 'UPDATE jobs SET last_synced_at = ? WHERE id = ?', now(), id);
      try {
        await syncCancelled(env, await loadJob(env, id));
      } catch (e) {
        console.warn('late-funding sync failed', id, e?.message || e);
      }
    }
  }

  const probes = Number.parseInt(env.BAZAAR_PROBES ?? '6', 10);
  if (!spent()) report.bazaar = await probeDue(env, { limit: Number.isFinite(probes) ? Math.min(20, Math.max(0, probes)) : 6 }).catch((e) => ({ error: String(e?.message || e) }));
  if (minute === 30) report.reliability = await rollupReliability(env).catch((e) => ({ error: String(e?.message || e) }));

  // Housekeeping at :15, away from the on-chain sync (every 10 minutes) and the roll-up (:30), so no
  // single run carries all of the heavy work.
  if (minute === 15) {
    await run(env.DB, 'DELETE FROM challenges WHERE expires_at < ?', t);
    report.pruned = await pruneEvents(env);
  }
  return report;
}
