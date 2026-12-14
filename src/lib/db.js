// Thin helpers over the D1 binding (also satisfied by test/d1-shim.js over node:sqlite).

export const one = (db, sql, ...args) => db.prepare(sql).bind(...args).first();

export async function all(db, sql, ...args) {
  const r = await db.prepare(sql).bind(...args).all();
  return r.results || [];
}

export async function run(db, sql, ...args) {
  const r = await db.prepare(sql).bind(...args).run();
  return r.meta?.changes ?? 0;
}

export const stmt = (db, sql, ...args) => db.prepare(sql).bind(...args);

export function parseJsonCol(value, fallback) {
  try {
    return value == null ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
}
