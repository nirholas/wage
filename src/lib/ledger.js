import { CURRENCIES } from '../config.js';
import { all, stmt } from './db.js';
import { now } from './ids.js';

export async function balances(db, accountId) {
  const rows = await all(
    db,
    'SELECT currency, COALESCE(SUM(amount_micros), 0) AS micros FROM ledger WHERE account_id = ? GROUP BY currency',
    accountId,
  );
  const out = Object.fromEntries(CURRENCIES.map((c) => [c, 0]));
  for (const r of rows) out[r.currency] = Number(r.micros);
  return out;
}

/** Credit (positive) or debit (negative) unconditionally. Unique (account, kind, ref) keeps it idempotent. */
export function entry(db, accountId, currency, micros, kind, ref) {
  return stmt(
    db,
    'INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    accountId,
    currency,
    micros,
    kind,
    ref,
    now(),
  );
}

/**
 * Debit `micros` only if the balance covers it, as one statement, so two concurrent requests
 * can never overdraw. Check `meta.changes` (or a follow-up EXISTS) to see whether it happened.
 */
export function debitIfCovered(db, accountId, currency, micros, kind, ref) {
  return stmt(
    db,
    `INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE (SELECT COALESCE(SUM(amount_micros), 0) FROM ledger WHERE account_id = ? AND currency = ?) >= ?`,
    accountId,
    currency,
    -micros,
    kind,
    ref,
    now(),
    accountId,
    currency,
    micros,
  );
}

/** Credit only while the job is in one of `statuses` (checked inside the same transaction). */
export function creditIfJobIn(db, jobId, statuses, accountId, currency, micros, kind) {
  const marks = statuses.map(() => '?').join(', ');
  return stmt(
    db,
    `INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status IN (${marks}))`,
    accountId,
    currency,
    micros,
    kind,
    jobId,
    now(),
    jobId,
    ...statuses,
  );
}
