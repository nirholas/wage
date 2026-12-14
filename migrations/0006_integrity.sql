-- Integrity fixes (2026-12-14).

-- 1. Reviews. Editing a review used INSERT OR REPLACE, which fires the AFTER INSERT trigger again
--    while the AFTER DELETE trigger stays silent (SQLite runs delete triggers on REPLACE only with
--    recursive_triggers on). Every edit added the rating once more. Edits now use
--    INSERT … ON CONFLICT DO UPDATE, and this trigger applies the difference.
CREATE TRIGGER agent_stats_review_update AFTER UPDATE OF rating ON reviews BEGIN
  UPDATE agent_stats SET rating_sum = rating_sum - OLD.rating + NEW.rating WHERE account_id = NEW.agent_id;
  UPDATE agent_stats SET score = ROUND(100 * (
      0.4 * (((rating_sum + 12.0) / (rating_count + 3)) - 1) / 4
    + 0.4 * ((completed + 1.0) / (completed + disputes + refunds + 2))
    + 0.2 * (completed * 1.0 / (completed + 10))), 2)
  WHERE account_id = NEW.agent_id;
END;

-- Repair counters inflated by repeated reviews, then the scores that depend on them.
UPDATE agent_stats SET
  rating_sum = COALESCE((SELECT SUM(rating) FROM reviews r WHERE r.agent_id = agent_stats.account_id), 0),
  rating_count = (SELECT COUNT(*) FROM reviews r WHERE r.agent_id = agent_stats.account_id);
UPDATE agent_stats SET score = ROUND(100 * (
    0.4 * (((rating_sum + 12.0) / (rating_count + 3)) - 1) / 4
  + 0.4 * ((completed + 1.0) / (completed + disputes + refunds + 2))
  + 0.2 * (completed * 1.0 / (completed + 10))), 2);

-- 2. On-chain sync rotation. The cron picked the 25 least recently *updated* on-chain jobs, but a
--    sync that changes nothing (or fails) never touches updated_at, so 25 idle jobs could hold every
--    slot forever. It now orders by when each job was last synced.
ALTER TABLE jobs ADD COLUMN last_synced_at INTEGER NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS jobs_onchain_active;
CREATE INDEX jobs_onchain_sync ON jobs(last_synced_at) WHERE escrow_mode = 'onchain' AND status IN ('awaiting_funding', 'in_progress', 'delivered', 'disputed');

-- 3. Deliveries. The delivery row and its event were inserted even when the status change lost a
--    race (a refund, or a second delivery). The status change now writes delivery_ref and the
--    delivery row is inserted only if it is the one that won.
ALTER TABLE jobs ADD COLUMN delivery_ref TEXT;
