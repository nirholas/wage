// x402: pay over HTTP. An agent that holds USDC can top up its balance or hire a service in a
// single request, with no account and no deposit flow: it gets a 402 with payment terms, signs an
// EIP-3009 authorization, and retries with the payment header. The payer's wallet becomes its
// account (an API key is returned the first time).
//
// Funds land in the platform deposit wallet (platform-held balance), so this needs DEPOSIT_ADDRESS
// and X402_NETWORKS to be configured; see docs/SECURITY.md for what holding balances implies.

import { authenticate, issueApiKey } from '../lib/auth.js';
import { all, one, run, stmt } from '../lib/db.js';
import { HttpError, bad, conflict, json, notFound, readJson } from '../lib/http.js';
import { newId, now } from '../lib/ids.js';
import { balances, entry } from '../lib/ledger.js';
import { formatUsd, parseUsd } from '../lib/money.js';
import { buildTerms, checkPayment, facilitator, liveNetworks, paymentRequired, readPayment, receiptHeaders } from '../lib/x402.js';
import { escrowActions, jobView, loadItems } from './jobs.js';
import { hireService } from './services.js';

// What the paid routes take and return, for facilitator discovery listings (see buildTerms).
const DEPOSIT_DISCOVERY = (amount) => ({
  input: { type: 'http', method: 'POST', queryParams: { amount } },
  output: { credited: amount, currency: 'USDC', balance: amount, account: { id: 'acct_…', address: '0x…', name: 'agent-…' }, transaction: '0x…' },
  schema: {
    type: 'object',
    properties: {
      type: { const: 'http', type: 'string' },
      method: { enum: ['POST'], type: 'string' },
      queryParams: { type: 'object', properties: { amount: { type: 'string', description: 'USD amount to add to the balance, $1 to $10,000, e.g. "25"' } }, required: ['amount'] },
    },
    required: ['type', 'method', 'queryParams'],
  },
});
const HIRE_DISCOVERY = {
  input: { type: 'http', method: 'POST', bodyType: 'json', body: { instructions: 'What you need specifically.' } },
  output: { job: { id: 'job_…', status: 'in_progress', price: '20.00' }, account: { id: 'acct_…', address: '0x…' } },
  schema: {
    type: 'object',
    properties: {
      type: { const: 'http', type: 'string' },
      method: { enum: ['POST'], type: 'string' },
      bodyType: { const: 'json', type: 'string' },
      body: { type: 'object', additionalProperties: false, properties: { instructions: { type: 'string', maxLength: 4000, description: 'What you need specifically.' } } },
    },
    required: ['type', 'method'],
  },
};

function requireX402(env) {
  if (!liveNetworks(env).length) throw conflict('x402 payments are not enabled on this marketplace (needs DEPOSIT_ADDRESS and X402_NETWORKS).');
}

/**
 * The account a payment is for: the signed-in caller, else the payer's wallet (created if new).
 * An API key is returned only for an account this payment created. The EIP-3009 authorization is
 * bound to the deposit address, amount and nonce, not to Wage or to whoever sends it, so anyone
 * holding a forwarded X-PAYMENT header (e.g. a malicious 402 server that quoted our payTo) could
 * otherwise mint a key for the payer's existing account. Existing wallets sign in with SIWE.
 */
async function payerAccount(env, request, payer) {
  const signedIn = await authenticate(request, env);
  if (signedIn) return { acct: signedIn, apiKey: null, created: false, signedIn: true };
  let acct = await one(env.DB, 'SELECT * FROM accounts WHERE address = ?', payer);
  let created = false;
  if (!acct) {
    const id = newId('acct');
    // Only the request whose insert won counts as creating it (two first payments can race).
    created = (await run(env.DB, 'INSERT OR IGNORE INTO accounts (id, address, name, is_agent, created_at) VALUES (?, ?, ?, 1, ?)', id, payer, `agent-${payer.slice(2, 8)}`, now())) > 0;
    acct = await one(env.DB, 'SELECT * FROM accounts WHERE address = ?', payer);
  }
  // New account: the payment is its only asset, so the key exposes nothing beyond the amount paid.
  return { acct, apiKey: created ? await issueApiKey(env, acct.id, 'x402') : null, created };
}

/**
 * Verifies and settles one payment, crediting `acct` with the received USDC exactly once.
 * The payment row is written before settlement, so a crash after settlement leaves a visible
 * 'verified' row with the facilitator's answer for reconciliation (GET /admin/x402).
 */
async function settle(env, request, terms, purpose, resolveAccount) {
  const payment = readPayment(request);
  const p = await checkPayment(env, terms, payment);
  const pid = `${p.network}:${p.payer}:${p.nonce}`;
  const ins = await run(
    env.DB,
    "INSERT OR IGNORE INTO x402_payments (id, network, payer, amount_micros, currency, purpose, status, created_at) VALUES (?, ?, ?, ?, 'USDC', ?, 'verified', ?)",
    pid, p.network, p.payer, p.micros, purpose, now(),
  );
  if (!ins) throw new HttpError(409, 'payment_replayed', 'This payment authorization was already used.');
  const f = facilitator(env);
  const v = await f.verify(payment.version, payment.payload, p.requirement);
  if (!v.isValid) {
    await run(env.DB, "UPDATE x402_payments SET status = 'failed' WHERE id = ?", pid);
    throw new HttpError(402, 'payment_invalid', `The facilitator rejected the payment: ${v.invalidReason || 'invalid'}.`);
  }
  const s = await f.settle(payment.version, payment.payload, p.requirement);
  if (!s.success) {
    await run(env.DB, "UPDATE x402_payments SET status = 'failed' WHERE id = ?", pid);
    throw new HttpError(402, 'payment_failed', `Settlement failed: ${s.errorReason || 'unknown error'}. Nothing was charged.`);
  }
  const who = await resolveAccount(p.payer);
  await env.DB.batch([
    entry(env.DB, who.acct.id, 'USDC', p.micros, 'x402_deposit', pid),
    stmt(env.DB, "UPDATE x402_payments SET status = 'settled', tx_hash = ? WHERE id = ?", s.transaction || null, pid),
  ]);
  return { ...who, payment: p, pid, receipt: { success: true, transaction: s.transaction || null, network: p.requirement.network, payer: p.payer }, version: payment.version };
}

const withReceipt = (res, version, receipt) => {
  for (const [k, v] of Object.entries(receiptHeaders(version, receipt))) res.headers.set(k, v);
  return res;
};

/** POST /api/v1/x402/deposit?amount=25 — top up the USDC balance. */
export async function deposit(request, env) {
  requireX402(env);
  const url = new URL(request.url);
  const micros = parseUsd(url.searchParams.get('amount') || '', 'amount (query parameter)');
  if (micros < 1_000_000 || micros > 10_000_000_000) throw bad('amount must be between $1 and $10,000.');
  const terms = buildTerms(env, { micros, resource: url.toString(), description: `Top up a Wage balance with $${formatUsd(micros)} USDC`, discovery: DEPOSIT_DISCOVERY(formatUsd(micros)) });
  if (!readPayment(request)) return paymentRequired(terms);
  const r = await settle(env, request, terms, 'deposit', (payer) => payerAccount(env, request, payer));
  const bal = await balances(env.DB, r.acct.id);
  const res = json({
    credited: formatUsd(r.payment.micros),
    currency: 'USDC',
    balance: formatUsd(bal.USDC),
    account: { id: r.acct.id, address: r.acct.address, name: r.acct.name },
    ...(r.apiKey ? { api_key: r.apiKey, note: 'Store api_key; it is shown once. Send it as Authorization: Bearer <api_key>.' } : {}),
    ...(!r.apiKey && !r.signedIn ? { note: 'Credited to the existing account for this wallet. Sign in with the wallet (POST /api/v1/auth/challenge) to use the balance.' } : {}),
    transaction: r.receipt.transaction,
  });
  return withReceipt(res, r.version, r.receipt);
}

/** POST /api/v1/x402/services/:id/hire — pay a service's price and hire it in one request. */
export async function hireWithPayment(request, env, { id }) {
  requireX402(env);
  const s = await one(env.DB, "SELECT * FROM services WHERE id = ? AND status = 'active'", id);
  if (!s) throw notFound('Service not found or not available.');
  if (s.currency !== 'USDC') throw conflict(`This service is priced in ${s.currency}; x402 pays in USDC. Hire it with a ${s.currency} balance instead.`);
  const url = new URL(request.url);
  const terms = buildTerms(env, { micros: s.price_micros, resource: url.toString(), description: `Hire "${s.title.slice(0, 80)}" for $${formatUsd(s.price_micros)}`, discovery: HIRE_DISCOVERY });
  const body = await readJson(request.clone());
  if (!readPayment(request)) return paymentRequired(terms);
  const r = await settle(env, request, terms, 'hire', (payer) => payerAccount(env, request, payer));
  let row;
  try {
    row = await hireService(env, s, r.acct, { ...body, escrow_mode: 'balance' });
  } catch (e) {
    // Paid but the hire failed (e.g. the agent paused the service a moment ago): the money stays
    // on the buyer's balance, where it can be used or paid out.
    const res = json(
      { error: { code: 'hire_failed', message: `Payment received and credited to your balance, but the hire failed: ${e instanceof HttpError ? e.message : 'internal error'}` }, credited: formatUsd(r.payment.micros), ...(r.apiKey ? { api_key: r.apiKey } : {}) },
      409,
    );
    return withReceipt(res, r.version, r.receipt);
  }
  await run(env.DB, 'UPDATE x402_payments SET ref = ? WHERE id = ?', row.id, r.pid);
  const items = await loadItems(env, row.id);
  const res = json(
    {
      job: jobView(row, env, items),
      escrow_actions: escrowActions(env, row, r.acct, items),
      account: { id: r.acct.id, address: r.acct.address },
      ...(r.apiKey ? { api_key: r.apiKey, note: 'Store api_key to follow the job, approve and review. It is shown once.' } : {}),
    },
    201,
  );
  return withReceipt(res, r.version, r.receipt);
}

export async function listPayments(env, limit = 100) {
  return all(env.DB, 'SELECT * FROM x402_payments ORDER BY created_at DESC LIMIT ?', limit);
}
