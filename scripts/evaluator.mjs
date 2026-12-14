// Platform evaluator for on-chain jobs that opted into auto-release: pays items (or the whole job)
// whose automatic checks passed, by calling WageEscrow.release from the evaluator wallet. Jobs
// only use the platform evaluator when the buyer chose auto_release; everyone else evaluates
// their own jobs. The key stays on the operator's machine.
//
//   BASE=https://… ADMIN_TOKEN=… node scripts/evaluator.mjs                        # dry run
//   BASE=https://… ADMIN_TOKEN=… EVALUATOR_PRIVATE_KEY=0x… node scripts/evaluator.mjs --execute
//
// Each item is claimed through the admin API ("releasing") before the transaction is sent, so a
// crash or a second runner can never pay the same item twice. The cron's chain sync then marks it
// released. The address of EVALUATOR_PRIVATE_KEY must equal the Worker's EVALUATOR_ADDRESS.
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAINS, rpcUrl } from '../src/config.js';
import { ESCROW_ABI, tokenOn } from '../src/lib/chain.js';
import { microsToUnits } from '../src/lib/money.js';

const EXECUTE = process.argv.includes('--execute');
const { BASE, ADMIN_TOKEN: ADMIN } = process.env;
if (!BASE || !ADMIN) {
  console.error('Set BASE (the marketplace URL) and ADMIN_TOKEN.');
  process.exit(2);
}
const REMAINING_ABI = parseAbi(['function remaining(uint256 jobId) view returns (uint256)']);

async function admin(method, path, body) {
  const r = await fetch(`${BASE}/api/v1${path}`, { method, headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

const meta = await (await fetch(`${BASE}/api/v1/meta`)).json();
const escrows = Object.fromEntries((meta.escrow?.onchain || []).map((c) => [c.chain, c.contract]));
const { evaluations } = await admin('GET', '/admin/evaluations');
console.log(`${evaluations.length} release(s) due${EXECUTE ? '' : ' (dry run: add --execute to send)'}`);

for (const ev of evaluations) {
  const what = ev.item == null ? 'the whole job' : `item ${ev.item}`;
  console.log(`${ev.job_id} (#${ev.chain_job_id} on ${ev.chain}): ${what}`);
  if (!EXECUTE) continue;
  try {
    const escrow = process.env[`ESCROW_${ev.chain.toUpperCase().replace(/-/g, '_')}`] || escrows[ev.chain];
    if (!escrow) throw new Error(`no escrow address for ${ev.chain}: set ESCROW_${ev.chain.toUpperCase()}`);
    const c = CHAINS[ev.chain];
    const chain = { id: c.id, name: c.name, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl(process.env, ev.chain)] } } };
    const account = privateKeyToAccount(process.env.EVALUATOR_PRIVATE_KEY);
    const pub = createPublicClient({ chain, transport: http() });
    const wallet = createWalletClient({ account, chain, transport: http() });
    let amount;
    if (ev.item == null) {
      amount = await pub.readContract({ address: escrow, abi: REMAINING_ABI, functionName: 'remaining', args: [BigInt(ev.chain_job_id)] });
      if (amount === 0n) continue; // already paid
    } else {
      await admin('POST', `/admin/jobs/${ev.job_id}/items/${ev.item}/claim`);
      amount = microsToUnits(ev.amount_micros, tokenOn(ev.chain, ev.currency).decimals);
    }
    const hash = await wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'release', args: [BigInt(ev.chain_job_id), amount] });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    console.log(`  ${receipt.status} ${hash}`);
  } catch (e) {
    console.log(`  error: ${String(e?.shortMessage || e?.message || e).slice(0, 300)} (a claimed item stays "releasing"; check the chain before retrying)`);
  }
}
