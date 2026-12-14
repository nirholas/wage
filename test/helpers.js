import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { privateKeyToAccount } from 'viem/accounts';
import { handle } from '../src/app.js';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

/** A Cloudflare D1-compatible binding over node:sqlite (in memory). */
export function createD1() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
  const check = (args) => {
    for (const a of args) if (a === undefined) throw new Error('D1_TYPE_ERROR: Type undefined is not supported');
  };
  const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
  class Stmt {
    constructor(sql, args = []) {
      this.sql = sql;
      this.args = args;
    }
    bind(...args) {
      check(args);
      return new Stmt(this.sql, args);
    }
    async first(col) {
      const r = db.prepare(this.sql).get(...this.args);
      if (!r) return null;
      return col ? r[col] : { ...r };
    }
    async all() {
      return { success: true, results: db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })) };
    }
    async run() {
      return this._run();
    }
    _run() {
      if (isRead(this.sql)) return { success: true, results: db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })), meta: { changes: 0 } };
      const r = db.prepare(this.sql).run(...this.args);
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  }
  return {
    raw: db,
    prepare: (sql) => new Stmt(sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => s._run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(sql) {
      db.exec(sql);
    },
  };
}

export const ESCROW = '0x00000000000000000000000000000000000e5c70';
export const DEPOSIT = '0x000000000000000000000000000000000000d3a0';

export function makeEnv(overrides = {}) {
  return {
    DB: createD1(),
    ADMIN_TOKEN: 'admin-secret-token',
    FEE_BPS: '500',
    DEPOSIT_ADDRESS: DEPOSIT,
    ENABLED_CHAINS: 'base,bsc,arbitrum,base-sepolia',
    ESCROW_ADDRESSES: JSON.stringify({ base: ESCROW, 'base-sepolia': ESCROW, arbitrum: ESCROW, bsc: ESCROW }),
    ...overrides,
  };
}

export async function call(env, method, path, { body, key, admin, headers: extra = {} } = {}) {
  const headers = { 'content-type': 'application/json', ...extra };
  if (key) headers.authorization = `Bearer ${key}`;
  if (admin) headers.authorization = `Bearer ${env.ADMIN_TOKEN}`;
  const res = await handle(
    new Request(`https://wage.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data };
}

/** Sign in with a private key; returns {key, account, address}. */
export async function signIn(env, privateKey, extra = {}) {
  const wallet = privateKeyToAccount(privateKey);
  const ch = await call(env, 'POST', '/api/v1/auth/challenge', { body: { address: wallet.address } });
  if (ch.status !== 200) throw new Error(JSON.stringify(ch.data));
  const signature = await wallet.signMessage({ message: ch.data.message });
  const v = await call(env, 'POST', '/api/v1/auth/verify', {
    body: { address: wallet.address, nonce: ch.data.nonce, signature, ...extra },
  });
  if (v.status >= 300) throw new Error(JSON.stringify(v.data));
  return { key: v.data.api_key, account: v.data.account, address: wallet.address, wallet };
}

export const KEYS = {
  buyer: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  agent: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  agent2: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  stranger: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
};

export function setJob(env, id, fields) {
  const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
  env.DB.raw.prepare(`UPDATE jobs SET ${sets} WHERE id = ?`).run(...Object.values(fields), id);
}
