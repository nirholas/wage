import { CURRENCIES } from '../config.js';
import { all, stmt } from './db.js';
import { now } from './ids.js';

export async function balances(db, accountId) {
  const rows = await all(
    db,
    'SELECT currency, micros FROM balances WHERE account_id = ?',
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
 * The balances row is kept by a trigger on ledger and has CHECK (micros >= 0), so even a bug
 * here could not overdraw: the transaction would abort.
 */
export function debitIfCovered(db, accountId, currency, micros, kind, ref, guard = { sql: '', args: [] }) {
  // `guard` adds a condition checked in the same statement (e.g. "the job is still open"), so a
  // debit can't land after a concurrent request changed what it was for.
  return stmt(
    db,
    `INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE (SELECT COALESCE(SUM(micros), 0) FROM balances WHERE account_id = ? AND currency = ?) >= ? ${guard.sql}`,
    accountId,
    currency,
    -micros,
    kind,
    ref,
    now(),
    accountId,
    currency,
    micros,
    ...guard.args,
  );
}

/** Credit only while the job is in one of `statuses` (checked inside the same transaction). */
export function creditIfJobIn(db, jobId, statuses, accountId, currency, micros, kind, ref = jobId) {
  const marks = statuses.map(() => '?').join(', ');
  return stmt(
    db,
    `INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status IN (${marks}))`,
    accountId,
    currency,
    micros,
    kind,
    ref,
    now(),
    jobId,
    ...statuses,
  );
}

/** Credit only if `guardSql` (a boolean SQL expression) holds inside the same transaction. */
export function creditIf(db, guardSql, guardArgs, accountId, currency, micros, kind, ref) {
  return stmt(
    db,
    `INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE ${guardSql}`,
    accountId,
    currency,
    micros,
    kind,
    ref,
    now(),
    ...guardArgs,
  );
}
