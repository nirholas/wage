import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  toHex,
  parseEventLogs,
} from 'viem';
import { CHAINS, onchainChains, rpcUrl, settings } from '../config.js';
import { bad } from './http.js';

/**
 * WageEscrow v2: ERC-8183 (Agentic Commerce) job escrow plus Wage extensions: one-tx openJob,
 * a review window after which the agent can claim, per-item partial release, disputes with an
 * arbiter (optionally Kleros) and a 30-day timeout split. Jobs are found by (buyer, ref), where
 * ref is a random bytes32 we hand out at hire, so no one can front-run a buyer's job id.
 */
export const ESCROW_ABI = parseAbi([
  'function openJob(address provider, address evaluator, uint48 expiredAt, string description, uint256 providerAgentId, address token, uint256 amount, uint32 reviewWindow, bytes32 ref) returns (uint256)',
  'function submit(uint256 jobId, bytes32 deliverable, bytes optParams)',
  'function complete(uint256 jobId, bytes32 reason, bytes optParams)',
  'function reject(uint256 jobId, bytes32 reason, bytes optParams)',
  'function claimRefund(uint256 jobId)',
  'function release(uint256 jobId, uint256 amount)',
  'function withdraw(uint256 jobId)',
  'function claim(uint256 jobId)',
  'function dispute(uint256 jobId, bytes32 reason)',
  'function resolve(uint256 jobId, uint16 providerBps, bytes32 reason)',
  'function resolveTimeout(uint256 jobId)',
  'function jobIdByRef(address client, bytes32 ref) view returns (uint256)',
  'function getJob(uint256 jobId) view returns ((address client, uint8 status, address provider, uint48 expiredAt, address evaluator, uint48 submittedAt, uint256 budget, address hook, address paymentToken, uint256 providerAgentId, string description, uint256 settledAmount, address payoutReceiver))',
  'function termsOf(uint256 jobId) view returns ((uint32 reviewWindow, uint16 feeBps, uint16 evaluatorFeeBps, uint40 disputedAt, bytes32 ref))',
  'function platformFeeBP() view returns (uint256)',
  'function owed(address token, address account) view returns (uint256)',
  'function claimOwed(address token)',
]);

export const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

/** ERC-8183 JobStatus. Disputes are a separate flag (terms.disputedAt), not a status. */
export const CHAIN_STATUS = ['Open', 'Funded', 'Submitted', 'Completed', 'Rejected', 'Expired'];

/** bytes32 for short labels (reasons, deliverable hashes): keccak256 of the text. */
export const b32 = (text) => keccak256(toHex(String(text)));

export function escrowAddress(env, chain) {
  const addr = settings(env).escrow[chain];
  if (!addr || !onchainChains(env).includes(chain)) throw bad(`On-chain escrow is not live on ${chain}.`);
  return getAddress(addr);
}

export function tokenOn(chain, currency) {
  const t = CHAINS[chain]?.tokens?.[currency];
  if (!t) throw bad(`${currency} is not supported on ${chain}.`);
  return { ...t, address: getAddress(t.address) };
}

/** A transaction for the user's wallet to send: {chain_id, to, data, value, description}. */
export function tx(chain, to, data, description) {
  return { chain, chain_id: CHAINS[chain].id, to, data, value: '0x0', description };
}

export const calldata = {
  approve: (spender, amount) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, amount] }),
  openJob: ({ provider, evaluator, expiredAt, description, providerAgentId, token, amount, reviewWindow, ref }) =>
    encodeFunctionData({
      abi: ESCROW_ABI,
      functionName: 'openJob',
      args: [getAddress(provider), getAddress(evaluator), expiredAt, description, BigInt(providerAgentId || 0), token, amount, reviewWindow, ref],
    }),
  byId: (fn, jobId) => encodeFunctionData({ abi: ESCROW_ABI, functionName: fn, args: [BigInt(jobId)] }),
  submit: (jobId, deliverable) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'submit', args: [BigInt(jobId), deliverable, '0x'] }),
  complete: (jobId, reason) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'complete', args: [BigInt(jobId), reason, '0x'] }),
  release: (jobId, amount) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'release', args: [BigInt(jobId), amount] }),
  dispute: (jobId, reason) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'dispute', args: [BigInt(jobId), reason] }),
  resolve: (jobId, providerBps, reason) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'resolve', args: [BigInt(jobId), providerBps, reason] }),
  transfer: (to, amount) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [getAddress(to), amount] }),
  claimOwed: (token) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'claimOwed', args: [getAddress(token)] }),
};

function client(env, chain) {
  return createPublicClient({ transport: http(rpcUrl(env, chain), { timeout: 10_000, retryCount: 1 }) });
}

/**
 * Reads one escrow job by (client, ref) or by jobId. Returns null if it doesn't exist yet, else
 * {jobId, status, disputed, client, provider, evaluator, token, budget, settled, submittedAt,
 *  expiredAt, reviewWindow, feeBps, ref}. Tests replace this with env.CHAIN_READER.
 */
/**
 * The block escrow reads are pinned to: the chain's "safe" head, so a funding or payout that a reorg
 * could still undo is not acted on (Base/Arbitrum: usually a few minutes behind; BNB Chain: seconds).
 * Every read in one sync uses the same block, so the three calls see one consistent state. An RPC
 * without the "safe" tag falls back to the latest block.
 */
export async function safeBlock(c) {
  try {
    const b = await c.getBlock({ blockTag: 'safe' });
    return b?.number ?? undefined;
  } catch (e) {
    console.warn('safe block unavailable, reading latest:', e?.shortMessage || e?.message || e);
    return undefined;
  }
}

/**
 * What the escrow on `chain` holds for `account` in `token` because a payout to it reverted (a token
 * blacklist): `owed(token, account)` in base units. Reads the latest block, not the safe one: it only
 * decides whether to offer a claimOwed transaction, and a stale "still owed" after a claim would
 * offer one that reverts. Tests replace this with env.OWED_READER.
 */
export async function readOwed(env, chain, token, account) {
  if (env.OWED_READER) return env.OWED_READER(chain, token, account);
  const c = env.CHAIN_CLIENT || client(env, chain);
  return c.readContract({ address: escrowAddress(env, chain), abi: ESCROW_ABI, functionName: 'owed', args: [getAddress(token), getAddress(account)] });
}

export async function readEscrowJob(env, chain, { client: buyer, ref, jobId }) {
  if (env.CHAIN_READER) return env.CHAIN_READER(chain, { client: buyer, ref, jobId });
  const c = env.CHAIN_CLIENT || client(env, chain);
  const address = escrowAddress(env, chain);
  const blockNumber = await safeBlock(c);
  const read = (functionName, args) => c.readContract({ address, abi: ESCROW_ABI, functionName, args, ...(blockNumber != null ? { blockNumber } : {}) });
  let id = jobId != null ? BigInt(jobId) : 0n;
  if (!id) id = await read('jobIdByRef', [getAddress(buyer), ref]);
  if (!id) return null;
  const [j, t] = await Promise.all([read('getJob', [id]), read('termsOf', [id])]);
  // getJob on an id that doesn't exist (e.g. a reorged openJob) returns a zeroed struct, not a revert.
  if (/^0x0{40}$/i.test(String(j.client))) return null;
  return {
    jobId: id.toString(),
    status: CHAIN_STATUS[Number(j.status)] || 'Open',
    disputed: Number(t.disputedAt) > 0,
    client: j.client,
    provider: j.provider,
    evaluator: j.evaluator,
    token: j.paymentToken,
    budget: j.budget,
    settled: j.settledAmount,
    submittedAt: Number(j.submittedAt),
    expiredAt: Number(j.expiredAt),
    reviewWindow: Number(t.reviewWindow),
    feeBps: Number(t.feeBps),
    ref: t.ref,
  };
}

/**
 * Finds ERC-20 transfers of an allowed token to `to` from `from` in a confirmed, successful tx.
 * Returns [{logIndex, token, currency, decimals, value}]. Tests replace this with env.TRANSFER_READER.
 */
export async function readTransfers(env, chain, txHash, { from, to }) {
  if (env.TRANSFER_READER) return env.TRANSFER_READER(chain, txHash, { from, to });
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw bad('tx_hash must be a 32-byte hex string.');
  const c = client(env, chain);
  const [receipt, head] = await Promise.all([c.getTransactionReceipt({ hash: txHash }), c.getBlockNumber()]);
  if (receipt.status !== 'success') throw bad('That transaction failed on-chain.');
  const confirmations = Number(head - receipt.blockNumber) + 1;
  if (confirmations < CHAINS[chain].confirmations) {
    throw bad(`Wait for ${CHAINS[chain].confirmations} confirmations (have ${confirmations}), then try again.`);
  }
  const byAddress = new Map(
    Object.entries(CHAINS[chain].tokens).map(([currency, t]) => [t.address.toLowerCase(), { currency, ...t }]),
  );
  const logs = parseEventLogs({ abi: ERC20_ABI, eventName: 'Transfer', logs: receipt.logs });
  return logs
    .filter((l) => byAddress.has(l.address.toLowerCase()))
    .filter((l) => isAddressEqual(l.args.to, to) && isAddressEqual(l.args.from, from))
    .map((l) => {
      const t = byAddress.get(l.address.toLowerCase());
      return { logIndex: l.logIndex, token: l.address.toLowerCase(), currency: t.currency, decimals: t.decimals, value: l.args.value };
    });
}
