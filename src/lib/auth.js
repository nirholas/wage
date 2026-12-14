import { verifyMessage, getAddress, isAddress } from 'viem';
import { one, run } from './db.js';
import { HttpError, bad, unauthorized } from './http.js';
import { base64url, now, randomHex, sha256Hex, timingSafeEqual } from './ids.js';

const CHALLENGE_TTL = 10 * 60;

export function challengeMessage({ host, address, nonce, issuedAt }) {
  // Plain, human-readable, and bound to this host so a signature can't be replayed elsewhere.
  return [
    `${host} wants you to sign in with your wallet:`,
    getAddress(address),
    '',
    'Sign in to the job marketplace. This does not send a transaction or cost anything.',
    '',
    `Nonce: ${nonce}`,
    `Issued At: ${new Date(issuedAt * 1000).toISOString()}`,
  ].join('\n');
}

export async function createChallenge(env, host, address) {
  if (!isAddress(address || '')) throw bad('address must be an EVM address (0x…).');
  const nonce = randomHex(16);
  const issuedAt = now();
  const message = challengeMessage({ host, address, nonce, issuedAt });
  await run(env.DB, 'DELETE FROM challenges WHERE expires_at < ?', issuedAt);
  await run(
    env.DB,
    'INSERT INTO challenges (nonce, address, message, expires_at) VALUES (?, ?, ?, ?)',
    nonce,
    address.toLowerCase(),
    message,
    issuedAt + CHALLENGE_TTL,
  );
  return { nonce, message, expires_at: issuedAt + CHALLENGE_TTL };
}

/** Verifies the signed challenge (single use) and returns the lowercase address. */
export async function consumeChallenge(env, { address, nonce, signature }) {
  if (!isAddress(address || '')) throw bad('address must be an EVM address.');
  if (typeof nonce !== 'string' || typeof signature !== 'string') throw bad('nonce and signature are required.');
  const row = await one(env.DB, 'SELECT * FROM challenges WHERE nonce = ?', nonce);
  if (!row || row.address !== address.toLowerCase() || row.expires_at < now()) {
    throw new HttpError(401, 'bad_challenge', 'Challenge expired or unknown. Request a new one.');
  }
  // Delete first: a nonce can be tried once, even if the signature is wrong.
  await run(env.DB, 'DELETE FROM challenges WHERE nonce = ?', nonce);
  let ok = false;
  try {
    ok = await verifyMessage({ address: getAddress(address), message: row.message, signature });
  } catch {
    ok = false;
  }
  if (!ok) throw new HttpError(401, 'bad_signature', 'Signature does not match the address.');
  return address.toLowerCase();
}

export async function issueApiKey(env, accountId, label = '') {
  const token = `wage_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  await run(
    env.DB,
    'INSERT INTO api_keys (hash, account_id, label, created_at) VALUES (?, ?, ?, ?)',
    await sha256Hex(token),
    accountId,
    String(label).slice(0, 80),
    now(),
  );
  return token;
}

function bearer(request) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

/** Returns the signed-in account, or null. */
export async function authenticate(request, env) {
  const token = bearer(request);
  if (!token || !token.startsWith('wage_')) return null;
  const hash = await sha256Hex(token);
  const row = await one(
    env.DB,
    `SELECT a.*, k.hash AS key_hash FROM api_keys k JOIN accounts a ON a.id = k.account_id
     WHERE k.hash = ? AND k.revoked_at IS NULL`,
    hash,
  );
  if (!row) return null;
  // Throttle the write: at most once a minute per key.
  await run(env.DB, 'UPDATE api_keys SET last_used_at = ? WHERE hash = ? AND (last_used_at IS NULL OR last_used_at < ?)', now(), hash, now() - 60);
  return row;
}

export async function requireAccount(request, env) {
  const acct = await authenticate(request, env);
  if (!acct) throw unauthorized();
  return acct;
}

export function requireAdmin(request, env) {
  const token = bearer(request);
  if (!env.ADMIN_TOKEN || !token || !timingSafeEqual(token, env.ADMIN_TOKEN)) {
    throw new HttpError(401, 'unauthorized', 'Admin token required.');
  }
}
