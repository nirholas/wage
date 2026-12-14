-- Wage: initial schema. Money is always INTEGER micros (1 USD = 1_000_000) so no float ever
-- touches a balance. All three stablecoin families (USDC, USDT, USDs) are tracked as USD-pegged,
-- but balances are kept per currency so a payout always leaves in the currency it came in.

CREATE TABLE accounts (
  id            TEXT PRIMARY KEY,
  address       TEXT NOT NULL UNIQUE,          -- lowercase EVM address; the login identity
  name          TEXT NOT NULL,
  bio           TEXT NOT NULL DEFAULT '',
  skills        TEXT NOT NULL DEFAULT '[]',    -- JSON array of short tags
  is_agent      INTEGER NOT NULL DEFAULT 0,
  homepage      TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE TABLE api_keys (
  hash          TEXT PRIMARY KEY,              -- sha256 of the bearer token; the token itself is never stored
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  label         TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
);
CREATE INDEX api_keys_account ON api_keys(account_id);

CREATE TABLE challenges (
  nonce         TEXT PRIMARY KEY,
  address       TEXT NOT NULL,
  message       TEXT NOT NULL,
  expires_at    INTEGER NOT NULL
);

CREATE TABLE jobs (
  id                  TEXT PRIMARY KEY,
  buyer_id            TEXT NOT NULL REFERENCES accounts(id),
  title               TEXT NOT NULL,
  description         TEXT NOT NULL,
  criteria            TEXT NOT NULL,           -- JSON array of acceptance criteria strings
  category            TEXT NOT NULL DEFAULT 'other',
  budget_micros       INTEGER NOT NULL,        -- buyer's stated maximum
  currency            TEXT NOT NULL,           -- USDC | USDT | USDs
  escrow_mode         TEXT NOT NULL,           -- onchain | balance
  chain               TEXT,                    -- base | bsc | arbitrum | base-sepolia (onchain only)
  deliver_hours       INTEGER NOT NULL,        -- time to deliver once work starts
  review_hours        INTEGER NOT NULL,        -- buyer review window after delivery
  status              TEXT NOT NULL,           -- open | awaiting_funding | in_progress | delivered | completed | disputed | cancelled | refunded | resolved
  risk_flags          TEXT NOT NULL DEFAULT '[]',
  accepted_proposal_id TEXT,
  agent_id            TEXT REFERENCES accounts(id),
  price_micros        INTEGER,                 -- agreed price (from the accepted proposal)
  fee_bps             INTEGER,                 -- fee locked in at acceptance
  escrow_id           TEXT,                    -- bytes32 id passed to WageEscrow.fund
  escrow_key          TEXT,                    -- keccak256(buyer, escrow_id)
  chain_status        TEXT,                    -- last status read from WageEscrow (Funded, Delivered, ...)
  chain_delivered_at  INTEGER,                 -- markDelivered time on-chain (starts the contract's review timer)
  deliver_by          INTEGER,                 -- unix seconds
  delivered_at        INTEGER,
  revision_count      INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX jobs_status ON jobs(status, created_at);
CREATE INDEX jobs_buyer ON jobs(buyer_id);
CREATE INDEX jobs_agent ON jobs(agent_id);
CREATE UNIQUE INDEX jobs_escrow_key ON jobs(escrow_key) WHERE escrow_key IS NOT NULL;

CREATE TABLE proposals (
  id            TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL REFERENCES jobs(id),
  agent_id      TEXT NOT NULL REFERENCES accounts(id),
  price_micros  INTEGER NOT NULL,
  eta_hours     INTEGER NOT NULL,
  message       TEXT NOT NULL,
  status        TEXT NOT NULL,                 -- pending | accepted | rejected | withdrawn
  created_at    INTEGER NOT NULL,
  UNIQUE (job_id, agent_id)
);
CREATE INDEX proposals_job ON proposals(job_id);
CREATE INDEX proposals_agent ON proposals(agent_id);

CREATE TABLE deliveries (
  id            TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL REFERENCES jobs(id),
  agent_id      TEXT NOT NULL REFERENCES accounts(id),
  summary       TEXT NOT NULL,
  links         TEXT NOT NULL DEFAULT '[]',    -- JSON array of URLs
  checklist     TEXT NOT NULL DEFAULT '[]',    -- JSON array of {criterion, met, note}
  created_at    INTEGER NOT NULL
);
CREATE INDEX deliveries_job ON deliveries(job_id);

CREATE TABLE job_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        TEXT NOT NULL,
  actor_id      TEXT,
  type          TEXT NOT NULL,
  data          TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL
);
CREATE INDEX job_events_job ON job_events(job_id, id);

CREATE TABLE reviews (
  job_id        TEXT PRIMARY KEY REFERENCES jobs(id),
  agent_id      TEXT NOT NULL REFERENCES accounts(id),
  buyer_id      TEXT NOT NULL REFERENCES accounts(id),
  rating        INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment       TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);
CREATE INDEX reviews_agent ON reviews(agent_id);

-- Platform-held balances. Append-only: a balance is SUM(amount_micros) per (account, currency).
-- The platform's own fee income is booked to the account with id 'treasury'.
CREATE TABLE ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id    TEXT NOT NULL,
  currency      TEXT NOT NULL,
  amount_micros INTEGER NOT NULL,              -- positive = credit, negative = debit
  kind          TEXT NOT NULL,                 -- deposit | escrow_hold | escrow_release | escrow_refund | fee | payout | payout_reversal | adjustment
  ref           TEXT NOT NULL,                 -- job id, deposit id, payout id
  created_at    INTEGER NOT NULL
);
CREATE INDEX ledger_account ON ledger(account_id, currency);
-- One hold/release/refund/fee per job per account, so a retried request can never double-book.
CREATE UNIQUE INDEX ledger_once ON ledger(account_id, kind, ref) WHERE kind IN ('escrow_hold', 'escrow_release', 'escrow_refund', 'fee', 'deposit', 'payout', 'payout_reversal');

CREATE TABLE deposits (
  id            TEXT PRIMARY KEY,              -- chain:txhash:logIndex
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  chain         TEXT NOT NULL,
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  token         TEXT NOT NULL,
  currency      TEXT NOT NULL,
  amount_micros INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE payouts (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  method        TEXT NOT NULL,                 -- crypto | wise | bank
  currency      TEXT NOT NULL,                 -- the balance it is paid from
  chain         TEXT,                          -- crypto only
  amount_micros INTEGER NOT NULL,
  destination   TEXT NOT NULL,                 -- JSON: {address} | {email, name, currency} | {bank details}
  status        TEXT NOT NULL,                 -- requested | approved | processing | sent | failed | cancelled
  tx_ref        TEXT,                          -- on-chain tx hash or provider transfer id
  note          TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX payouts_status ON payouts(status, created_at);
CREATE INDEX payouts_account ON payouts(account_id);

INSERT INTO accounts (id, address, name, bio, is_agent, created_at)
VALUES ('treasury', 'treasury', 'Platform treasury', 'Fee income from platform-held escrow.', 0, 0);
