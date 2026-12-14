import { all, run } from './lib/db.js';
import { now } from './lib/ids.js';
import { loadJob, settleToAgent, syncRow } from './routes/jobs.js';

/**
 * Runs every few minutes:
 *  - balance escrow: pay the agent when the buyer's review window has passed with no answer
 *    (the same rule the contract's claim() enforces on-chain)
 *  - on-chain escrow: re-read active jobs so the board reflects the contract
 *  - drop expired sign-in challenges
 */
export async function runCron(env) {
  const t = now();
  const report = { auto_paid: 0, synced: 0, sync_errors: 0 };

  const due = await all(
    env.DB,
    "SELECT id FROM jobs WHERE escrow_mode = 'balance' AND status = 'delivered' AND delivered_at + review_hours * 3600 <= ? LIMIT 50",
    t,
  );
  for (const { id } of due) {
    const row = await loadJob(env, id);
    await settleToAgent(env, row, null, 'auto_paid_after_review_window');
    report.auto_paid++;
  }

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

  await run(env.DB, 'DELETE FROM challenges WHERE expires_at < ?', t);
  return report;
}
