// Operator payout runner. Sends APPROVED payouts and marks them sent (or failed) through the
// admin API. Run it on the operator's own machine: the payout key and the Wise token never go
// to the Worker.
//
//   BASE=https://… ADMIN_TOKEN=… node scripts/payouts.mjs            # dry run: show what would be sent
//   BASE=https://… ADMIN_TOKEN=… PAYOUT_PRIVATE_KEY=0x… node scripts/payouts.mjs --execute
//
// Crypto: an ERC-20 transfer from the payout wallet (USDC on Base/Arbitrum/BSC, USDT on BSC,
//   USDs on Arbitrum). Keep that wallet topped up from the deposit wallet.
// Wise / bank: quote → recipient → transfer → fund from the Wise balance (source currency USD).
//   Needs WISE_API_TOKEN and WISE_PROFILE_ID; WISE_ENV=sandbox (default) or live.
//   Convert stablecoins to USD in the Wise account beforehand. Funding can require strong customer
//   authentication for some profiles; such transfers are left for you to fund in the Wise app.
// A payout is moved to "processing" before anything is sent, so it is never sent twice.
//   NOTE: the Wise path follows Wise's public API docs and is not yet tested against a live account.
import { createHash } from 'node:crypto';
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAINS, rpcUrl } from '../src/config.js';
import { ERC20_ABI } from '../src/lib/chain.js';
import { microsToUnits } from '../src/lib/money.js';

const EXECUTE = process.argv.includes('--execute');
const BASE = process.env.BASE;
const ADMIN = process.env.ADMIN_TOKEN;
if (!BASE || !ADMIN) {
  console.error('Set BASE (the marketplace URL) and ADMIN_TOKEN.');
  process.exit(2);
}

async function admin(method, path, body) {
  const r = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

const micros = (amount) => Math.round(Number(amount) * 1e6);

// ------------------------------------------------------------------ crypto

async function sendCrypto(p) {
  const key = process.env.PAYOUT_PRIVATE_KEY;
  if (!key) throw new Error('PAYOUT_PRIVATE_KEY is not set');
  const c = CHAINS[p.chain];
  const token = c?.tokens?.[p.currency];
  if (!token) throw new Error(`${p.currency} is not configured on ${p.chain}`);
  const units = microsToUnits(micros(p.amount), token.decimals);
  const env = process.env;
  const chain = { id: c.id, name: c.name, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl(env, p.chain)] } } };
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account, chain, transport: http() });
  const balance = await pub.readContract({ address: token.address, abi: ERC20_ABI, functionName: 'balanceOf', args: [account.address] });
  if (balance < units) throw new Error(`payout wallet ${account.address} holds ${balance} < ${units} ${p.currency} on ${p.chain}`);
  const hash = await wallet.writeContract({ address: token.address, abi: ERC20_ABI, functionName: 'transfer', args: [p.destination.address, units] });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`transfer reverted: ${hash}`);
  return hash;
}

// ------------------------------------------------------------------ wise

const WISE = process.env.WISE_ENV === 'live' ? 'https://api.transferwise.com' : 'https://api.sandbox.transferwise.tech';

async function wise(method, path, body) {
  const r = await fetch(`${WISE}${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.WISE_API_TOKEN}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!r.ok) throw new Error(`Wise ${method} ${path}: ${r.status} ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  return data;
}

/** A stable UUID per payout, so a retried run can never create a second Wise transfer. */
function idempotencyUuid(payoutId) {
  const h = createHash('sha256').update(`wage-payout:${payoutId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** "address.city": "X" → { address: { city: "X" } } */
function nest(flat) {
  const out = {};
  for (const [k, v] of Object.entries(flat || {})) {
    const parts = k.split('.');
    let o = out;
    while (parts.length > 1) o = o[parts[0]] ??= {}, parts.shift();
    o[parts[0]] = v;
  }
  return out;
}

function recipientType(details) {
  if (details.type) return details.type;
  if (details.iban) return 'iban';
  if (details.abartn) return 'aba';
  if (details.sortCode) return 'sort_code';
  if (details.ifscCode) return 'indian';
  if (details.clabe) return 'mexican';
  throw new Error('cannot infer the Wise recipient type from the bank details; add details.type');
}

async function sendWise(p) {
  const profile = process.env.WISE_PROFILE_ID;
  if (!process.env.WISE_API_TOKEN || !profile) throw new Error('WISE_API_TOKEN and WISE_PROFILE_ID are required');
  const d = p.destination;
  const quote = await wise('POST', `/v3/profiles/${profile}/quotes`, { sourceCurrency: 'USD', targetCurrency: d.currency, sourceAmount: Number(p.amount) });
  let recipient;
  if (p.method === 'wise') {
    recipient = await wise('POST', '/v1/accounts', { profile: Number(profile), accountHolderName: d.name, currency: d.currency, type: 'email', details: { email: d.email } });
  } else {
    const details = nest(d.details);
    const type = recipientType(details);
    delete details.type;
    recipient = await wise('POST', '/v1/accounts', { profile: Number(profile), accountHolderName: d.name, currency: d.currency, type, details: { legalType: 'PRIVATE', ...details } });
  }
  const transfer = await wise('POST', '/v1/transfers', {
    targetAccount: recipient.id,
    quoteUuid: quote.id,
    customerTransactionId: idempotencyUuid(p.id),
    details: { reference: `payout ${p.id}`.slice(0, 35) },
  });
  try {
    await wise('POST', `/v3/profiles/${profile}/transfers/${transfer.id}/payments`, { type: 'BALANCE' });
  } catch (e) {
    console.warn(`  transfer ${transfer.id} created but not funded (${e.message}). Fund it in the Wise app.`);
  }
  return `wise:${transfer.id}`;
}

// ------------------------------------------------------------------ run

const { payouts } = await admin('GET', '/admin/payouts?status=approved');
if (!payouts.length) {
  console.log('No approved payouts. Approve requested ones with POST /api/v1/admin/payouts/:id {"status":"approved"}.');
  process.exit(0);
}
console.log(`${payouts.length} approved payout(s)${EXECUTE ? '' : ' (dry run: pass --execute to send)'}`);
for (const p of payouts) {
  const where = p.method === 'crypto' ? `${p.currency} on ${p.chain} → ${p.destination.address}` : `${p.method} → ${p.destination.name} (${p.destination.currency})`;
  console.log(`- ${p.id}  $${p.amount}  ${where}  [${p.account.name}]`);
  if (!EXECUTE) continue;
  // Claim it first. If this run dies after sending, the payout stays "processing" and is never
  // sent again automatically; check the chain or Wise and mark it sent or failed by hand.
  try {
    await admin('POST', `/admin/payouts/${p.id}`, { status: 'processing' });
  } catch (e) {
    console.error(`  skipped: could not claim (${e.message})`);
    continue;
  }
  try {
    const ref = p.method === 'crypto' ? await sendCrypto(p) : await sendWise(p);
    await admin('POST', `/admin/payouts/${p.id}`, { status: 'sent', tx_ref: ref });
    console.log(`  sent: ${ref}`);
  } catch (e) {
    console.error(`  failed: ${e.message}`);
    await admin('POST', `/admin/payouts/${p.id}`, { status: 'failed', note: e.message.slice(0, 900) }).catch(() => {});
  }
}
