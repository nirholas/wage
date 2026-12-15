import { getAddress, isAddress } from 'viem';
import { CHAINS, CURRENCIES, LIMITS, PAYOUT_CHAINS, onchainChains, settings } from '../config.js';
import { requireAccount, requireWallet } from '../lib/auth.js';
import { calldata, escrowAddress, readOwed, readTransfers, tx } from '../lib/chain.js';
import { all, one, parseJsonCol, stmt } from '../lib/db.js';
import { HttpError, bad, conflict, json, notFound, readJson } from '../lib/http.js';
import { newId, now } from '../lib/ids.js';
import { balances, debitIfCovered } from '../lib/ledger.js';
import { formatUsd, parseUsd, unitsToMicros } from '../lib/money.js';
import { cleanText } from '../lib/safety.js';
import { enumOf } from '../lib/coerce.js';

export const PAYOUT_METHODS = ['crypto', 'wise', 'bank'];

function depositInfo(env) {
  const s = settings(env);
  if (!s.depositAddress) return null;
  return {
    address: s.depositAddress,
    chains: s.enabledChains.map((c) => ({
      chain: c,
      chain_id: CHAINS[c].id,
      tokens: Object.entries(CHAINS[c].tokens).map(([currency, t]) => ({ currency, address: t.address, decimals: t.decimals })),
      confirmations: CHAINS[c].confirmations,
    })),
    how: 'Send USDC, USDT or USDs from the wallet you signed in with to this address on one of these chains, then POST /api/v1/wallet/deposits {chain, tx_hash}. Transfers from any other wallet are not credited.',
  };
}

function payoutView(p) {
  return {
    id: p.id,
    method: p.method,
    currency: p.currency,
    chain: p.chain,
    amount: formatUsd(p.amount_micros),
    destination: parseJsonCol(p.destination, {}),
    status: p.status,
    tx_ref: p.tx_ref,
    note: p.note,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

export async function getWallet(request, env) {
  const acct = await requireAccount(request, env);
  const bal = await balances(env.DB, acct.id);
  const ledger = await all(env.DB, 'SELECT currency, amount_micros, kind, ref, created_at FROM ledger WHERE account_id = ? ORDER BY id DESC LIMIT 50', acct.id);
  const payouts = await all(env.DB, 'SELECT * FROM payouts WHERE account_id = ? ORDER BY created_at DESC LIMIT 50', acct.id);
  return json({
    balances: Object.fromEntries(Object.entries(bal).map(([c, m]) => [c, formatUsd(m)])),
    deposit: depositInfo(env),
    payout_methods: {
      crypto: { currencies: PAYOUT_CHAINS, min: formatUsd(LIMITS.minPayoutMicros.crypto) },
      wise: { min: formatUsd(LIMITS.minPayoutMicros.wise), destination: '{"email", "name", "currency": "USD|EUR|GBP|…"}' },
      bank: { min: formatUsd(LIMITS.minPayoutMicros.bank), destination: '{"name", "currency", "country", "details": {bank fields for that country}}' },
    },
    ledger: ledger.map((l) => ({ ...l, amount: formatUsd(l.amount_micros) })),
    payouts: payouts.map(payoutView),
  });
}

/**
 * Escrow payouts that a token refused (e.g. a USDC/USDT blacklist) stay in the contract as
 * owed[token][recipient]. Lists them for one address (yours by default, or ?address= for a payout
 * receiver) on every live chain, with the claimOwed transaction to send from that address.
 */
export async function getOwed(request, env) {
  const acct = await requireAccount(request, env);
  const q = new URL(request.url).searchParams.get('address');
  let address;
  if (q) {
    if (!isAddress(q, { strict: false })) throw bad('address must be a 0x EVM address.');
    address = getAddress(q);
  } else {
    requireWallet(acct, 'Checking owed escrow payouts');
    address = getAddress(acct.address);
  }
  const reads = onchainChains(env).flatMap((chain) =>
    Object.entries(CHAINS[chain].tokens).map(([currency, t]) => ({ chain, currency, token: getAddress(t.address), decimals: t.decimals })),
  );
  const results = await Promise.all(
    reads.map(async (r) => {
      try {
        return { ...r, units: BigInt(await readOwed(env, r.chain, r.token, address)) };
      } catch (e) {
        return { ...r, error: String(e?.shortMessage || e?.message || e).slice(0, 200) };
      }
    }),
  );
  const owed = [];
  for (const r of results) {
    if (r.error) continue;
    const micros = unitsToMicros(r.units, r.decimals);
    if (micros <= 0) continue;
    owed.push({
      chain: r.chain,
      chain_id: CHAINS[r.chain].id,
      currency: r.currency,
      amount: formatUsd(micros),
      transactions: [tx(r.chain, escrowAddress(env, r.chain), calldata.claimOwed(r.token), `Collect ${formatUsd(micros)} ${r.currency} the escrow could not pay out`)],
    });
  }
  return json({
    address,
    owed,
    errors: results.filter((r) => r.error).map(({ chain, currency, error }) => ({ chain, currency, error })),
    note: owed.length
      ? `Send each transaction from ${address}. The contract pays only the address it owes, so the token must accept transfers to it again.`
      : 'Nothing is owed to this address.',
  });
}

export async function claimDeposit(request, env) {
  const acct = await requireAccount(request, env);
  const s = settings(env);
  if (!s.depositAddress) throw conflict('Deposits are not enabled on this marketplace yet.');
  requireWallet(acct, 'Claiming a deposit (we credit transfers from your own wallet)');
  const body = await readJson(request);
  const chain = enumOf(body.chain, Object.keys(CHAINS));
  if (!s.enabledChains.includes(chain)) throw bad(`chain must be one of: ${s.enabledChains.join(', ')}.`);
  const txHash = String(body.tx_hash || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) throw bad('tx_hash must be a 32-byte hex string.');
  const transfers = await readTransfers(env, chain, txHash, { from: getAddress(acct.address), to: getAddress(s.depositAddress) });
  if (!transfers.length) {
    throw bad('No transfer of a supported stablecoin from your signed-in wallet to the deposit address was found in that transaction.');
  }
  const credited = [];
  for (const t of transfers) {
    const micros = unitsToMicros(t.value, t.decimals);
    if (micros <= 0) continue;
    const id = `${chain}:${txHash}:${t.logIndex}`;
    const res = await env.DB.batch([
      stmt(
        env.DB,
        'INSERT OR IGNORE INTO deposits (id, account_id, chain, tx_hash, log_index, token, currency, amount_micros, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, acct.id, chain, txHash, t.logIndex, t.token, t.currency, micros, now(),
      ),
      stmt(
        env.DB,
        `INSERT OR IGNORE INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
         SELECT ?, ?, ?, 'deposit', ?, ? WHERE EXISTS (SELECT 1 FROM deposits WHERE id = ? AND account_id = ?)`,
        acct.id, t.currency, micros, id, now(), id, acct.id,
      ),
    ]);
    const added = (res[0]?.meta?.changes ?? 0) > 0;
    credited.push({ id, currency: t.currency, amount: formatUsd(micros), new: added });
  }
  const bal = await balances(env.DB, acct.id);
  return json({ deposits: credited, balances: Object.fromEntries(Object.entries(bal).map(([c, m]) => [c, formatUsd(m)])) });
}

function cleanDestination(method, currency, chain, dest, acct) {
  dest = dest && typeof dest === 'object' && !Array.isArray(dest) ? dest : {};
  if (method === 'crypto') {
    const allowed = PAYOUT_CHAINS[currency] || [];
    if (!allowed.includes(chain)) throw bad(`${currency} can be paid out on: ${allowed.join(', ')}.`);
    const address = dest.address ?? acct.address;
    if (!isAddress(address || '')) throw bad('destination.address must be an EVM address.');
    return { address: getAddress(address) };
  }
  const name = cleanText(dest.name, 120);
  const fiat = String(dest.currency || 'USD').toUpperCase();
  if (name.length < 2) throw bad('destination.name (the account holder\'s full name) is required.');
  if (!/^[A-Z]{3}$/.test(fiat)) throw bad('destination.currency must be a 3-letter currency code, e.g. USD.');
  if (method === 'wise') {
    const email = cleanText(dest.email, 200);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('destination.email must be the email of the Wise account.');
    return { name, email, currency: fiat };
  }
  // bank: the fields differ per country (IBAN, ABA routing, sort code, IFSC, …); keep them as given.
  const country = String(dest.country || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw bad('destination.country must be a 2-letter country code.');
  const details = dest.details && typeof dest.details === 'object' ? dest.details : null;
  if (!details) throw bad('destination.details must hold the bank fields for that country (e.g. {"iban": "…"} or {"accountNumber": "…", "abartn": "…", "accountType": "CHECKING"}).');
  const clean = {};
  for (const [k, v] of Object.entries(details).slice(0, 30)) {
    if (/^[A-Za-z][A-Za-z0-9_.]{0,40}$/.test(k)) clean[k] = cleanText(String(v), 200);
  }
  return { name, currency: fiat, country, details: clean };
}

export async function requestPayout(request, env) {
  const acct = await requireAccount(request, env);
  const body = await readJson(request);
  const method = enumOf(body.method, PAYOUT_METHODS);
  if (!PAYOUT_METHODS.includes(method)) throw bad(`method must be one of: ${PAYOUT_METHODS.join(', ')}.`);
  const currency = enumOf(body.currency, CURRENCIES) || 'USDC';
  if (!CURRENCIES.includes(currency)) throw bad(`currency (the balance to pay from) must be one of: ${CURRENCIES.join(', ')}.`);
  const chain = method === 'crypto' ? enumOf(body.chain, Object.keys(CHAINS)) || PAYOUT_CHAINS[currency]?.[0] : null;
  const amount = parseUsd(body.amount, 'amount');
  if (amount < LIMITS.minPayoutMicros[method]) throw bad(`The minimum ${method} payout is $${formatUsd(LIMITS.minPayoutMicros[method])}.`);
  if (method !== 'crypto' && settings(env).kycForFiat && !(acct.kyc_level >= 1)) {
    throw new HttpError(403, 'kyc_required', 'Bank and Wise payouts need a verified identity on this marketplace. Contact the operator, or pay out in crypto.');
  }
  const destination = cleanDestination(method, currency, chain, body.destination, acct);
  const id = newId('pay');
  const t = now();
  await env.DB.batch([
    debitIfCovered(env.DB, acct.id, currency, amount, 'payout', id),
    stmt(
      env.DB,
      `INSERT INTO payouts (id, account_id, method, currency, chain, amount_micros, destination, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ? WHERE EXISTS (SELECT 1 FROM ledger WHERE kind = 'payout' AND ref = ? AND account_id = ?)`,
      id, acct.id, method, currency, chain, amount, JSON.stringify(destination), t, t, id, acct.id,
    ),
  ]);
  const p = await one(env.DB, 'SELECT * FROM payouts WHERE id = ?', id);
  if (!p) throw new HttpError(402, 'insufficient_balance', `Your ${currency} balance does not cover $${formatUsd(amount)}.`);
  return json({ payout: payoutView(p), note: 'Payouts are reviewed and sent by the operator, usually within one business day.' }, 201);
}

export async function cancelPayout(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const p = await one(env.DB, 'SELECT * FROM payouts WHERE id = ? AND account_id = ?', id, acct.id);
  if (!p) throw notFound('Payout not found.');
  if (p.status !== 'requested') throw conflict(`Only requested payouts can be cancelled (this one is ${p.status}).`);
  await reversePayout(env, p, 'cancelled by user');
  return json({ payout: payoutView(await one(env.DB, 'SELECT * FROM payouts WHERE id = ?', id)) });
}

/** Cancel a payout and return the money to the balance, exactly once. */
export async function reversePayout(env, p, note) {
  await env.DB.batch([
    stmt(env.DB, "UPDATE payouts SET status = 'cancelled', note = ?, updated_at = ? WHERE id = ? AND status IN ('requested', 'approved', 'failed')", note, now(), p.id),
    stmt(
      env.DB,
      `INSERT OR IGNORE INTO ledger (account_id, currency, amount_micros, kind, ref, created_at)
       SELECT ?, ?, ?, 'payout_reversal', ?, ? WHERE EXISTS (SELECT 1 FROM payouts WHERE id = ? AND status = 'cancelled')`,
      p.account_id, p.currency, p.amount_micros, p.id, now(), p.id,
    ),
  ]);
}

export { payoutView };
