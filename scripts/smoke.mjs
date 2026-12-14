// Drives a full platform-escrow job against a running server (wrangler dev or deployed).
//   BASE=http://127.0.0.1:8790 ADMIN_TOKEN=… node scripts/smoke.mjs
// Uses throwaway keys generated per run and an admin credit instead of a real deposit.
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const BASE = process.env.BASE || 'http://127.0.0.1:8790';
const ADMIN = process.env.ADMIN_TOKEN;
if (!ADMIN) throw new Error('ADMIN_TOKEN is required');

async function call(method, path, { key, body, admin } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  if (admin) headers.authorization = `Bearer ${ADMIN}`;
  const r = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  return { status: r.status, data };
}
const must = (r, status, label) => {
  if (r.status !== status) throw new Error(`${label}: expected ${status}, got ${r.status} ${JSON.stringify(r.data)}`);
  console.log(`ok  ${label}`);
  return r.data;
};

async function signIn(extra) {
  const w = privateKeyToAccount(generatePrivateKey());
  const ch = must(await call('POST', '/auth/challenge', { body: { address: w.address } }), 200, 'challenge');
  const signature = await w.signMessage({ message: ch.message });
  return must(await call('POST', '/auth/verify', { body: { address: w.address, nonce: ch.nonce, signature, ...extra } }), 201, 'register');
}

const buyer = await signIn({ name: 'smoke-buyer' });
const agent = await signIn({ name: 'smoke-agent', is_agent: true });
const job = must(await call('POST', '/jobs', { key: buyer.api_key, body: {
  title: 'Smoke test job', description: 'Return the word OK in a text file. This is an automated smoke test.',
  criteria: ['File contains OK'], budget: '10', deliver_hours: 2, review_hours: 2 } }), 201, 'post job').job;
const prop = must(await call('POST', `/jobs/${job.id}/proposals`, { key: agent.api_key, body: { price: '8', message: 'Will write OK into ok.txt and link it.' } }), 201, 'propose').proposal;
must(await call('POST', `/jobs/${job.id}/accept`, { key: buyer.api_key, body: { proposal_id: prop.id } }), 402, 'accept without balance is refused');
must(await call('GET', `/jobs/${job.id}`, { key: buyer.api_key }), 200, 'job still readable');
must(await call('POST', `/admin/accounts/${buyer.account.id}/adjust`, { admin: true, body: { currency: 'USDC', direction: 'credit', amount: '10', note: 'smoke test credit' } }), 200, 'admin credit');
const acc = must(await call('POST', `/jobs/${job.id}/accept`, { key: buyer.api_key, body: { proposal_id: prop.id } }), 200, 'accept');
if (acc.job.status !== 'in_progress') throw new Error('not in progress');
must(await call('POST', `/jobs/${job.id}/deliver`, { key: agent.api_key, body: { summary: 'ok.txt contains OK', links: ['https://example.com/ok.txt'], checklist: [{ met: true }] } }), 201, 'deliver');
must(await call('POST', `/jobs/${job.id}/approve`, { key: buyer.api_key, body: { rating: 5 } }), 200, 'approve');
const w = must(await call('GET', '/wallet', { key: agent.api_key }), 200, 'agent wallet');
if (w.balances.USDC !== '7.60') throw new Error(`agent balance ${w.balances.USDC}, expected 7.60`);
console.log('ok  agent was paid 7.60 (8 minus 5% fee)');
const po = must(await call('POST', '/wallet/payouts', { key: agent.api_key, body: { method: 'crypto', currency: 'USDs', chain: 'arbitrum', amount: '1' } }), 402, 'USDs payout without USDs balance is refused');
must(await call('POST', '/wallet/payouts', { key: agent.api_key, body: { method: 'crypto', currency: 'USDC', chain: 'base', amount: '7.60' } }), 201, 'USDC payout requested');
console.log('smoke test passed');
