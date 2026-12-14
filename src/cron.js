import { all, run } from './lib/db.js';
import { now } from './lib/ids.js';
import { deliverDue, pruneEvents } from './lib/webhooks.js';
import { runRecurring } from './routes/recurring.js';
import { loadJob, settleToAgent, syncRow } from './routes/jobs.js';

/**
 * Runs every minute. Each step is bounded, so a backlog drains over several runs instead of one
 * run timing out:
 *  - webhooks: deliver what the outbox triggers queued (signed, with retries and backoff)
 *  - balance escrow: pay the agent when the buyer's review window has passed with no answer
 *    (the same rule the contract's claim() enforces on-chain)
 *  - recurring jobs that are due
 *  - on-chain escrow: re-read active jobs so the board reflects the contract (every 10 minutes)
 *  - housekeeping: expired challenges, old events and delivered webhooks (hourly)
 */
export async function runCron(env, { minute = new Date().getUTCMinutes() } = {}) {
  const t = now();
  const report = { auto_paid: 0, synced: 0, sync_errors: 0 };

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
    const active = await all(
      env.DB,
      "SELECT id FROM jobs WHERE escrow_mode = 'onchain' AND status IN ('awaiting_funding', 'in_progress', 'delivered', 'disputed') ORDER BY updated_at ASC LIMIT 25",
    );
    for (const { id } of active) {
      try {
        await syncRow(env, await loadJob(env, id));
        report.synced++;
      } catch (e) {
        report.sync_errors++;
        console.warn('sync failed', id, e?.message || e);
      }
    }
  }

  if (minute === 0) {
    await run(env.DB, 'DELETE FROM challenges WHERE expires_at < ?', t);
    report.pruned = await pruneEvents(env);
  }
  return report;
}
