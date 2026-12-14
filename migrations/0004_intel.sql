-- 0004: market intelligence. One small key-value table for data the Worker reads but does not
-- compute itself, such as the x402 input-cost catalog uploaded by scripts/x402-catalog.mjs (the
-- bundled web/assets/x402-catalog.json is the fallback until an upload is newer).

CREATE TABLE intel_kv (
  name        TEXT PRIMARY KEY,
  version     INTEGER NOT NULL,       -- for the catalog: its built_at, so readers can skip a re-parse
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
) WITHOUT ROWID;

-- The market pages read paid and open jobs by category over a time window.
CREATE INDEX IF NOT EXISTS jobs_category_status ON jobs(category, status, updated_at);
