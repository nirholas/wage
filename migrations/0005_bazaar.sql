-- 0005: the x402 Bazaar. Every paid API and MCP tool on the public x402 facilitators, merged into
-- one catalog (x402_listings), provider profiles (x402_providers), capability clusters with their
-- offers (x402_clusters: the arbitrage tape) and endpoint reliability from probes (x402_health).
--
-- scripts/bazaar-sync.mjs writes the first three, only the rows that changed (h = content hash),
-- so a daily refresh stays small. The cron writes x402_health. Snapshot facts live in intel_kv
-- ('bazaar_meta', 'bazaar_reliability').

CREATE TABLE x402_listings (
  id           INTEGER PRIMARY KEY,
  uid          TEXT NOT NULL,          -- hash of resource + MCP tool name (stable across syncs)
  h            TEXT NOT NULL,          -- hash of the row's content, for the sync diff
  wh           TEXT NOT NULL,          -- hash of `words`, so the search index is only touched when they change
  resource     TEXT NOT NULL,
  host         TEXT NOT NULL,
  type         TEXT NOT NULL,          -- http | mcp
  method       TEXT,
  tool         TEXT,                   -- third-party text
  service      TEXT,                   -- third-party text
  description  TEXT NOT NULL DEFAULT '', -- third-party text
  price        INTEGER,                -- cheapest USDC price in micros; NULL = no USDC price
  network      TEXT,                   -- network of that price
  networks     TEXT NOT NULL DEFAULT '[]',
  venues       TEXT NOT NULL DEFAULT '{}', -- {facilitator host: price micros | null}
  calls_30d    INTEGER NOT NULL DEFAULT 0,
  intent       TEXT NOT NULL DEFAULT '', -- capability words
  cluster      TEXT,                   -- x402_clusters.key when it competes with other hosts
  match        REAL,                   -- agreement with its cluster (0..1, NULL = too little text)
  words        TEXT NOT NULL DEFAULT ''  -- search words incl. filter terms (xmcp, nbase, fcdp)
);
CREATE UNIQUE INDEX x402_listings_uid ON x402_listings(uid);
CREATE INDEX x402_listings_host ON x402_listings(host, price);

CREATE VIRTUAL TABLE x402_listings_fts USING fts5(words, content='x402_listings', content_rowid='id');
CREATE TRIGGER x402_listings_ai AFTER INSERT ON x402_listings BEGIN
  INSERT INTO x402_listings_fts(rowid, words) VALUES (new.id, new.words);
END;
CREATE TRIGGER x402_listings_ad AFTER DELETE ON x402_listings BEGIN
  INSERT INTO x402_listings_fts(x402_listings_fts, rowid, words) VALUES ('delete', old.id, old.words);
END;
CREATE TRIGGER x402_listings_au AFTER UPDATE OF words ON x402_listings BEGIN
  INSERT INTO x402_listings_fts(x402_listings_fts, rowid, words) VALUES ('delete', old.id, old.words);
  INSERT INTO x402_listings_fts(rowid, words) VALUES (new.id, new.words);
END;

CREATE TABLE x402_providers (
  host          TEXT PRIMARY KEY,
  h             TEXT NOT NULL,
  listings      INTEGER NOT NULL,
  http          INTEGER NOT NULL,
  mcp           INTEGER NOT NULL,
  priced        INTEGER NOT NULL,
  min_price     INTEGER,
  median_price  INTEGER,
  max_price     INTEGER,
  calls_30d     INTEGER NOT NULL,
  facilitators  TEXT NOT NULL,          -- {facilitator host: listings}
  networks      TEXT NOT NULL,          -- {network: listings}
  topics        TEXT NOT NULL,          -- ["weather", ...] derived words
  services      TEXT NOT NULL,          -- third-party names
  description   TEXT NOT NULL,          -- third-party text (its most used listing)
  competes      INTEGER NOT NULL,       -- clusters it sells into
  cheapest      INTEGER NOT NULL,       -- clusters where it is the cheapest comparable offer
  words         TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE x402_clusters (
  key           TEXT PRIMARY KEY,       -- cap:<signature> | venue:<listing uid>
  h             TEXT NOT NULL,
  kind          TEXT NOT NULL,          -- capability | venue
  label         TEXT NOT NULL,
  type          TEXT NOT NULL,          -- http | mcp | mixed
  providers     INTEGER NOT NULL,
  comparable    INTEGER NOT NULL,
  listings      INTEGER NOT NULL,
  calls_30d     INTEGER NOT NULL,
  min_price     INTEGER NOT NULL,
  median_price  INTEGER NOT NULL,
  max_price     INTEGER NOT NULL,
  spread_pct    INTEGER NOT NULL,
  saving_pct    INTEGER NOT NULL,
  overpaid_30d  INTEGER NOT NULL,       -- micros buyers paid above the best comparable offer (listed calls)
  description   TEXT NOT NULL,          -- third-party text
  words         TEXT NOT NULL,
  offers        TEXT NOT NULL           -- JSON, cheapest first, one per host
) WITHOUT ROWID;

CREATE TABLE x402_health (
  uid              TEXT PRIMARY KEY,    -- x402_listings.uid
  host             TEXT NOT NULL,
  resource         TEXT NOT NULL,
  method           TEXT,
  listed_price     INTEGER,
  priority         INTEGER NOT NULL DEFAULT 1, -- 2 = a cheap offer in a cluster (every 2 days), 1 = weekly
  checks           INTEGER NOT NULL DEFAULT 0,
  history          TEXT NOT NULL DEFAULT '',   -- last 48 outcomes, newest last (see src/lib/bazaar.js healthView)
  last_code        INTEGER,
  last_ms          INTEGER,
  ms_avg           INTEGER,
  live_price       INTEGER,
  last_checked_at  INTEGER,
  last_ok_at       INTEGER,
  next_check_at    INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX x402_health_due ON x402_health(next_check_at);
CREATE INDEX x402_health_host ON x402_health(host);
