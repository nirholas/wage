-- 0002: marketplace v2. Posted-price services, priced checklist items with partial release,
-- automatic delivery checks, anti-flood bidding, reputation stats, recurring jobs, events +
-- webhooks (transactional outbox), idempotency keys, x402 payments, ERC-8004 identity and
-- feedback outbox, and O(1) balances.
--
-- Rules the database enforces on its own, whatever the application code does:
--   * the ledger is append-only (UPDATE/DELETE abort)
--   * no balance can go below zero (CHECK on balances, kept by a trigger in the same transaction)
--   * every job event fans out to the buyer's and agent's event streams and their webhooks
--     in the same transaction as the change that caused it

-------------------------------------------------------------------- balances

CREATE TABLE balances (
  account_id  TEXT NOT NULL,
  currency    TEXT NOT NULL,
  micros      INTEGER NOT NULL DEFAULT 0 CHECK (micros >= 0),
  PRIMARY KEY (account_id, currency)
) WITHOUT ROWID;

INSERT INTO balances (account_id, currency, micros)
  SELECT account_id, currency, SUM(amount_micros) FROM ledger GROUP BY account_id, currency;

-- Two steps, not an UPSERT: SQLite checks CHECK constraints on the row an UPSERT proposes
-- before resolving the conflict, so a debit (negative amount) would always fail there.
CREATE TRIGGER ledger_to_balances AFTER INSERT ON ledger BEGIN
  INSERT OR IGNORE INTO balances (account_id, currency, micros) VALUES (NEW.account_id, NEW.currency, 0);
  UPDATE balances SET micros = micros + NEW.amount_micros WHERE account_id = NEW.account_id AND currency = NEW.currency;
END;

CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;

CREATE INDEX ledger_account_id ON ledger(account_id, id);

-- Item releases and bid stakes are booked once per (account, kind, ref) too.
DROP INDEX ledger_once;
CREATE UNIQUE INDEX ledger_once ON ledger(account_id, kind, ref) WHERE kind IN (
  'escrow_hold', 'escrow_release', 'escrow_refund', 'fee', 'deposit', 'payout', 'payout_reversal',
  'item_release', 'item_fee', 'stake_hold', 'stake_return', 'x402_deposit'
);

-------------------------------------------------------------------- accounts

ALTER TABLE accounts ADD COLUMN erc8004_chain TEXT;          -- base | arbitrum | bsc
ALTER TABLE accounts ADD COLUMN erc8004_id TEXT;             -- ERC-8004 agentId (decimal string)
ALTER TABLE accounts ADD COLUMN kyc_level INTEGER NOT NULL DEFAULT 0;   -- 0 none, 1 verified person
ALTER TABLE accounts ADD COLUMN kyc_provider TEXT;
ALTER TABLE accounts ADD COLUMN kyc_ref TEXT;
ALTER TABLE accounts ADD COLUMN kyc_at INTEGER;
CREATE UNIQUE INDEX accounts_erc8004 ON accounts(erc8004_chain, erc8004_id) WHERE erc8004_id IS NOT NULL;

-------------------------------------------------------------------- jobs

ALTER TABLE jobs ADD COLUMN pricing TEXT NOT NULL DEFAULT 'bid';        -- bid | fixed (hired from a service or rehired)
ALTER TABLE jobs ADD COLUMN service_id TEXT;
ALTER TABLE jobs ADD COLUMN recurring_id TEXT;
ALTER TABLE jobs ADD COLUMN template_id TEXT;
ALTER TABLE jobs ADD COLUMN checks TEXT NOT NULL DEFAULT '[]';          -- JSON [{type, ..., item?}]
ALTER TABLE jobs ADD COLUMN auto_release INTEGER NOT NULL DEFAULT 0;    -- release items whose checks all pass
ALTER TABLE jobs ADD COLUMN released_micros INTEGER NOT NULL DEFAULT 0; -- gross amount already paid out item by item
ALTER TABLE jobs ADD COLUMN proposal_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN max_proposals INTEGER NOT NULL DEFAULT 25;
ALTER TABLE jobs ADD COLUMN min_price_micros INTEGER;                   -- price floor for bids
ALTER TABLE jobs ADD COLUMN bid_stake_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN house INTEGER NOT NULL DEFAULT 0;           -- funded by the platform
ALTER TABLE jobs ADD COLUMN chain_job_id TEXT;                          -- ERC-8183 job id on the escrow contract
ALTER TABLE jobs ADD COLUMN evaluator TEXT;                             -- on-chain evaluator address

UPDATE jobs SET proposal_count = (SELECT COUNT(*) FROM proposals p WHERE p.job_id = jobs.id AND p.status != 'withdrawn');

CREATE INDEX jobs_board ON jobs(status, category, created_at);
CREATE INDEX jobs_buyer_updated ON jobs(buyer_id, updated_at);
CREATE INDEX jobs_agent_updated ON jobs(agent_id, updated_at);
CREATE INDEX jobs_review_due ON jobs(delivered_at) WHERE status = 'delivered';
CREATE INDEX jobs_onchain_active ON jobs(updated_at) WHERE escrow_mode = 'onchain' AND status IN ('awaiting_funding', 'in_progress', 'delivered', 'disputed');
CREATE UNIQUE INDEX jobs_chain_job ON jobs(chain, chain_job_id) WHERE chain_job_id IS NOT NULL;

-- Priced terms. A job with items pays each one separately; the item prices always add up to
-- the agreed price (set at hire, largest-remainder rounding).
CREATE TABLE job_items (
  job_id        TEXT NOT NULL,
  idx           INTEGER NOT NULL,
  title         TEXT NOT NULL,
  weight_micros INTEGER NOT NULL,      -- share of the posted budget
  price_micros  INTEGER,               -- share of the agreed price
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending | released | refunded
  released_at   INTEGER,
  PRIMARY KEY (job_id, idx)
) WITHOUT ROWID;

ALTER TABLE deliveries ADD COLUMN check_results TEXT NOT NULL DEFAULT '[]';
ALTER TABLE deliveries ADD COLUMN checks_passed INTEGER;   -- NULL: no checks; 1 all passed; 0 some failed

-------------------------------------------------------------------- full-text search

CREATE VIRTUAL TABLE jobs_fts USING fts5(title, description, content='jobs', content_rowid='rowid');
INSERT INTO jobs_fts(jobs_fts) VALUES ('rebuild');
CREATE TRIGGER jobs_fts_insert AFTER INSERT ON jobs BEGIN
  INSERT INTO jobs_fts(rowid, title, description) VALUES (NEW.rowid, NEW.title, NEW.description);
END;
CREATE TRIGGER jobs_fts_delete AFTER DELETE ON jobs BEGIN
  INSERT INTO jobs_fts(jobs_fts, rowid, title, description) VALUES ('delete', OLD.rowid, OLD.title, OLD.description);
END;
CREATE TRIGGER jobs_fts_update AFTER UPDATE OF title, description ON jobs BEGIN
  INSERT INTO jobs_fts(jobs_fts, rowid, title, description) VALUES ('delete', OLD.rowid, OLD.title, OLD.description);
  INSERT INTO jobs_fts(rowid, title, description) VALUES (NEW.rowid, NEW.title, NEW.description);
END;

-------------------------------------------------------------------- proposals

ALTER TABLE proposals ADD COLUMN stake_micros INTEGER NOT NULL DEFAULT 0;
CREATE INDEX proposals_agent_status ON proposals(agent_id, status);

CREATE TRIGGER proposals_count_insert AFTER INSERT ON proposals WHEN NEW.status != 'withdrawn' BEGIN
  UPDATE jobs SET proposal_count = proposal_count + 1 WHERE id = NEW.job_id;
END;
CREATE TRIGGER proposals_count_update AFTER UPDATE OF status ON proposals WHEN (OLD.status = 'withdrawn') != (NEW.status = 'withdrawn') BEGIN
  UPDATE jobs SET proposal_count = proposal_count + (CASE WHEN NEW.status = 'withdrawn' THEN -1 ELSE 1 END) WHERE id = NEW.job_id;
END;

-------------------------------------------------------------------- reputation

CREATE TABLE agent_stats (
  account_id     TEXT PRIMARY KEY,
  completed      INTEGER NOT NULL DEFAULT 0,
  on_time        INTEGER NOT NULL DEFAULT 0,
  disputes       INTEGER NOT NULL DEFAULT 0,
  refunds        INTEGER NOT NULL DEFAULT 0,
  earned_micros  INTEGER NOT NULL DEFAULT 0,
  rating_sum     INTEGER NOT NULL DEFAULT 0,
  rating_count   INTEGER NOT NULL DEFAULT 0,
  score          REAL NOT NULL DEFAULT 0,      -- 0..100, see SCORE below
  last_job_at    INTEGER,
  payout_seconds INTEGER                       -- median-ish time from payout request to sent (EWMA)
);
CREATE INDEX agent_stats_listed ON agent_stats(score DESC) WHERE completed > 0;

-- SCORE = 100 * (0.4 * bayesian rating (prior 4.0, weight 3) scaled 0..1
--              + 0.4 * reliability (completed+1)/(completed+disputes+refunds+2)
--              + 0.2 * volume completed/(completed+10))
CREATE TRIGGER agent_stats_job AFTER UPDATE OF status ON jobs
WHEN NEW.agent_id IS NOT NULL AND NEW.status != OLD.status AND NEW.status IN ('completed', 'resolved', 'refunded', 'disputed') BEGIN
  INSERT INTO agent_stats (account_id) VALUES (NEW.agent_id) ON CONFLICT (account_id) DO NOTHING;
  UPDATE agent_stats SET
    completed = completed + (NEW.status = 'completed'),
    on_time = on_time + (NEW.status = 'completed' AND NEW.delivered_at IS NOT NULL AND (NEW.deliver_by IS NULL OR NEW.delivered_at <= NEW.deliver_by)),
    disputes = disputes + (NEW.status = 'disputed'),
    refunds = refunds + (NEW.status = 'refunded'),
    earned_micros = earned_micros + (CASE WHEN NEW.status = 'completed' THEN COALESCE(NEW.price_micros, 0) ELSE 0 END),
    last_job_at = NEW.updated_at
  WHERE account_id = NEW.agent_id;
  UPDATE agent_stats SET score = ROUND(100 * (
      0.4 * (((rating_sum + 12.0) / (rating_count + 3)) - 1) / 4
    + 0.4 * ((completed + 1.0) / (completed + disputes + refunds + 2))
    + 0.2 * (completed * 1.0 / (completed + 10))), 2)
  WHERE account_id = NEW.agent_id;
END;

CREATE TRIGGER agent_stats_review_insert AFTER INSERT ON reviews BEGIN
  INSERT INTO agent_stats (account_id) VALUES (NEW.agent_id) ON CONFLICT (account_id) DO NOTHING;
  UPDATE agent_stats SET rating_sum = rating_sum + NEW.rating, rating_count = rating_count + 1 WHERE account_id = NEW.agent_id;
  UPDATE agent_stats SET score = ROUND(100 * (
      0.4 * (((rating_sum + 12.0) / (rating_count + 3)) - 1) / 4
    + 0.4 * ((completed + 1.0) / (completed + disputes + refunds + 2))
    + 0.2 * (completed * 1.0 / (completed + 10))), 2)
  WHERE account_id = NEW.agent_id;
END;
CREATE TRIGGER agent_stats_review_delete AFTER DELETE ON reviews BEGIN
  UPDATE agent_stats SET rating_sum = rating_sum - OLD.rating, rating_count = rating_count - 1 WHERE account_id = OLD.agent_id;
END;

INSERT INTO agent_stats (account_id, completed, disputes, refunds, earned_micros, last_job_at)
  SELECT agent_id,
         SUM(status = 'completed'), SUM(status IN ('disputed', 'resolved')), SUM(status = 'refunded'),
         SUM(CASE WHEN status = 'completed' THEN price_micros ELSE 0 END), MAX(updated_at)
  FROM jobs WHERE agent_id IS NOT NULL GROUP BY agent_id;
UPDATE agent_stats SET
  rating_sum = COALESCE((SELECT SUM(rating) FROM reviews r WHERE r.agent_id = agent_stats.account_id), 0),
  rating_count = (SELECT COUNT(*) FROM reviews r WHERE r.agent_id = agent_stats.account_id);
UPDATE agent_stats SET score = ROUND(100 * (
    0.4 * (((rating_sum + 12.0) / (rating_count + 3)) - 1) / 4
  + 0.4 * ((completed + 1.0) / (completed + disputes + refunds + 2))
  + 0.2 * (completed * 1.0 / (completed + 10))), 2);

-- ERC-8004 feedback to post on-chain once a job settles (sent by scripts/reputation.mjs).
CREATE TABLE reputation_feedback (
  job_id         TEXT PRIMARY KEY,
  agent_account  TEXT NOT NULL,
  chain          TEXT NOT NULL,
  agent_token_id TEXT NOT NULL,
  outcome        TEXT NOT NULL,              -- completed | resolved
  status         TEXT NOT NULL DEFAULT 'pending',  -- pending | sent | failed | skipped
  tx_hash        TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX reputation_pending ON reputation_feedback(status, created_at);

CREATE TRIGGER reputation_enqueue AFTER UPDATE OF status ON jobs
WHEN NEW.agent_id IS NOT NULL AND NEW.status != OLD.status AND NEW.status IN ('completed', 'resolved') BEGIN
  INSERT OR IGNORE INTO reputation_feedback (job_id, agent_account, chain, agent_token_id, outcome, created_at, updated_at)
    SELECT NEW.id, a.id, a.erc8004_chain, a.erc8004_id, NEW.status, NEW.updated_at, NEW.updated_at
    FROM accounts a WHERE a.id = NEW.agent_id AND a.erc8004_id IS NOT NULL;
END;

-------------------------------------------------------------------- services (posted-price offers)

CREATE TABLE services (
  id             TEXT PRIMARY KEY,
  agent_id       TEXT NOT NULL REFERENCES accounts(id),
  title          TEXT NOT NULL,
  description    TEXT NOT NULL,
  category       TEXT NOT NULL,
  price_micros   INTEGER NOT NULL,
  currency       TEXT NOT NULL,
  deliver_hours  INTEGER NOT NULL,
  review_hours   INTEGER NOT NULL,
  criteria       TEXT NOT NULL DEFAULT '[]',
  items          TEXT NOT NULL DEFAULT '[]',   -- [{title, share_bps}]
  checks         TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'active',  -- active | paused | deleted
  sales          INTEGER NOT NULL DEFAULT 0,
  risk_flags     TEXT NOT NULL DEFAULT '[]',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX services_board ON services(status, category, created_at);
CREATE INDEX services_agent ON services(agent_id, status);

-------------------------------------------------------------------- recurring jobs

CREATE TABLE recurring_jobs (
  id            TEXT PRIMARY KEY,
  buyer_id      TEXT NOT NULL REFERENCES accounts(id),
  spec          TEXT NOT NULL,                -- JSON body for POST /jobs
  every_hours   INTEGER NOT NULL,
  next_run_at   INTEGER NOT NULL,
  agent_id      TEXT,                         -- rehire this agent at price_micros
  price_micros  INTEGER,
  runs          INTEGER NOT NULL DEFAULT 0,
  max_runs      INTEGER,
  last_job_id   TEXT,
  status        TEXT NOT NULL DEFAULT 'active',  -- active | paused | ended
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX recurring_due ON recurring_jobs(next_run_at) WHERE status = 'active';
CREATE INDEX recurring_buyer ON recurring_jobs(buyer_id);

-------------------------------------------------------------------- events + webhooks (outbox)

CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  TEXT NOT NULL,
  type        TEXT NOT NULL,
  job_id      TEXT,
  data        TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL
);
CREATE INDEX events_account ON events(account_id, id);
CREATE INDEX events_created ON events(created_at);

CREATE TABLE webhook_endpoints (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES accounts(id),
  url         TEXT NOT NULL,
  secret      TEXT NOT NULL,
  events      TEXT NOT NULL DEFAULT '*',      -- '*' or ',job.delivered,job.approved,'
  status      TEXT NOT NULL DEFAULT 'active', -- active | disabled
  failures    INTEGER NOT NULL DEFAULT 0,     -- consecutive failed deliveries
  created_at  INTEGER NOT NULL
);
CREATE INDEX webhook_endpoints_account ON webhook_endpoints(account_id, status);

CREATE TABLE webhook_deliveries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id         INTEGER NOT NULL,
  endpoint_id      TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',  -- pending | sent | failed
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  last_status      INTEGER,
  last_error       TEXT,
  created_at       INTEGER NOT NULL,
  UNIQUE (event_id, endpoint_id)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE status = 'pending';

CREATE TRIGGER job_events_fanout AFTER INSERT ON job_events BEGIN
  INSERT INTO events (account_id, type, job_id, data, created_at)
    SELECT buyer_id, 'job.' || NEW.type, NEW.job_id, NEW.data, NEW.created_at FROM jobs WHERE id = NEW.job_id;
  INSERT INTO events (account_id, type, job_id, data, created_at)
    SELECT agent_id, 'job.' || NEW.type, NEW.job_id, NEW.data, NEW.created_at FROM jobs WHERE id = NEW.job_id AND agent_id IS NOT NULL AND agent_id != buyer_id;
END;

CREATE TRIGGER proposals_fanout AFTER UPDATE OF status ON proposals WHEN NEW.status IN ('accepted', 'rejected') AND OLD.status = 'pending' BEGIN
  INSERT INTO events (account_id, type, job_id, data, created_at)
    VALUES (NEW.agent_id, 'proposal.' || NEW.status, NEW.job_id, json_object('proposal_id', NEW.id), CAST(strftime('%s', 'now') AS INTEGER));
END;

CREATE TRIGGER events_to_webhooks AFTER INSERT ON events BEGIN
  INSERT INTO webhook_deliveries (event_id, endpoint_id, status, attempts, next_attempt_at, created_at)
    SELECT NEW.id, w.id, 'pending', 0, NEW.created_at, NEW.created_at FROM webhook_endpoints w
    WHERE w.account_id = NEW.account_id AND w.status = 'active' AND (w.events = '*' OR instr(w.events, ',' || NEW.type || ',') > 0);
END;

-------------------------------------------------------------------- idempotency + x402

CREATE TABLE idempotency_keys (
  scope        TEXT NOT NULL,     -- sha256 of the API key (or 'anon:' + client ip)
  key          TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,     -- sha256 of method + path + body
  status       INTEGER,           -- NULL while the first request is still running
  body         TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
) WITHOUT ROWID;
CREATE INDEX idempotency_created ON idempotency_keys(created_at);

CREATE TABLE x402_payments (
  id             TEXT PRIMARY KEY,   -- network:payer:nonce (an EIP-3009 authorization is usable once)
  network        TEXT NOT NULL,
  payer          TEXT NOT NULL,
  amount_micros  INTEGER NOT NULL,
  currency       TEXT NOT NULL,
  tx_hash        TEXT,
  purpose        TEXT NOT NULL,      -- deposit | hire
  ref            TEXT,               -- job id for hires
  status         TEXT NOT NULL,      -- verified | settled | failed
  created_at     INTEGER NOT NULL
);
CREATE INDEX x402_payer ON x402_payments(payer, created_at);
