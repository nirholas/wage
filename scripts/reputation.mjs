// Posts ERC-8004 reputation feedback for settled jobs from the platform's feedback wallet.
// Run on the operator's machine (the key never goes to the Worker), e.g. hourly from cron.
//
//   BASE=https://… ADMIN_TOKEN=… node scripts/reputation.mjs                     # dry run
//   BASE=https://… ADMIN_TOKEN=… FEEDBACK_PRIVATE_KEY=0x… node scripts/reputation.mjs --execute
//
// Feedback waits 24 h after settlement so the buyer's rating (if any) is included: value is the
// rating × 20, else 100 for a paid job and 50 for a split dispute. tag1 = "wage", tag2 = category.
// The registry refuses feedback from the agent's own wallet; the feedback wallet must be separate.
// Each post costs gas on the agent's chain: keep the feedback wallet funded with ETH/BNB.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAINS, ERC8004, rpcUrl } from '../src/config.js';
import { REPUTATION_ABI, feedbackArgs, feedbackValue } from '../src/lib/erc8004.js';

const EXECUTE = process.argv.includes('--execute');
const { BASE, ADMIN_TOKEN: ADMIN } = process.env;
const DELAY = Number(process.env.FEEDBACK_DELAY_SECONDS ?? 86400);
if (!BASE || !ADMIN) {
  console.error('Set BASE (the marketplace URL) and ADMIN_TOKEN.');
  process.exit(2);
}

async function admin(method, path, body) {
  const r = await fetch(`${BASE}/api/v1${path}`, { method, headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

const { feedback } = await admin('GET', '/admin/reputation?status=pending');
const now = Math.floor(Date.now() / 1000);
const due = feedback.filter((f) => f.rating != null || now - f.created_at >= DELAY);
console.log(`${feedback.length} pending, ${due.length} due${EXECUTE ? '' : ' (dry run: add --execute to post)'}`);

for (const f of due) {
  const value = feedbackValue(f.outcome, f.rating);
  const args = feedbackArgs({ agentTokenId: f.agent_token_id, value, category: f.category, jobUrl: `${BASE}/jobs/${f.job_id}`, jobId: f.job_id });
  console.log(`${f.job_id}: agent #${f.agent_token_id} on ${f.chain}, value ${value}`);
  if (!EXECUTE) continue;
  try {
    if (!ERC8004.chains.includes(f.chain)) throw new Error(`unsupported chain ${f.chain}`);
    const c = CHAINS[f.chain];
    const chain = { id: c.id, name: c.name, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl(process.env, f.chain)] } } };
    const account = privateKeyToAccount(process.env.FEEDBACK_PRIVATE_KEY);
    const pub = createPublicClient({ chain, transport: http() });
    const wallet = createWalletClient({ account, chain, transport: http() });
    const hash = await wallet.writeContract({ address: ERC8004.reputation, abi: REPUTATION_ABI, functionName: 'giveFeedback', args });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`reverted: ${hash}`);
    await admin('POST', `/admin/reputation/${f.job_id}`, { status: 'sent', tx_hash: hash });
    console.log(`  sent ${hash}`);
  } catch (e) {
    const msg = String(e?.shortMessage || e?.message || e).slice(0, 300);
    // "Self-feedback not allowed" and missing agents never succeed: skip them instead of retrying.
    const status = /Self-feedback|NonexistentToken|unsupported chain/.test(msg) ? 'skipped' : 'failed';
    await admin('POST', `/admin/reputation/${f.job_id}`, { status, error: msg }).catch(() => {});
    console.log(`  ${status}: ${msg}`);
  }
}
