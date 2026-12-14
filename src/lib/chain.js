import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseEventLogs,
} from 'viem';
import { CHAINS, onchainChains, rpcUrl, settings } from '../config.js';
import { bad } from './http.js';

export const ESCROW_ABI = parseAbi([
  'function fund(bytes32 id, address agent, address token, uint256 amount, uint40 deliverBy, uint32 reviewWindow) returns (bytes32)',
  'function release(bytes32 key)',
  'function reclaim(bytes32 key)',
  'function markDelivered(bytes32 key)',
  'function cancel(bytes32 key)',
  'function claim(bytes32 key)',
  'function dispute(bytes32 key)',
  'function resolve(bytes32 key, uint16 agentBps)',
  'function resolveTimeout(bytes32 key)',
  'function keyOf(address buyer, bytes32 id) pure returns (bytes32)',
  'function feeBps() view returns (uint16)',
  'function getJob(bytes32 key) view returns ((address buyer, uint40 deliverBy, uint40 deliveredAt, uint8 status, address agent, uint32 reviewWindow, uint16 feeBps, uint40 disputedAt, address token, uint256 amount))',
]);

export const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export const CHAIN_STATUS = ['None', 'Funded', 'Delivered', 'Disputed', 'Released', 'Refunded', 'Resolved'];

export function escrowKey(buyer, escrowId) {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [getAddress(buyer), escrowId]));
}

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
  fund: (id, agent, token, amount, deliverBy, reviewWindow) =>
    encodeFunctionData({
      abi: ESCROW_ABI,
      functionName: 'fund',
      args: [id, getAddress(agent), token, amount, deliverBy, reviewWindow],
    }),
  byKey: (fn, key) => encodeFunctionData({ abi: ESCROW_ABI, functionName: fn, args: [key] }),
  resolve: (key, agentBps) => encodeFunctionData({ abi: ESCROW_ABI, functionName: 'resolve', args: [key, agentBps] }),
  transfer: (to, amount) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [getAddress(to), amount] }),
};

function client(env, chain) {
  return createPublicClient({ transport: http(rpcUrl(env, chain), { timeout: 10_000, retryCount: 1 }) });
}

/** Reads one escrow job. Tests replace this with env.CHAIN_READER. */
export async function readEscrowJob(env, chain, key) {
  if (env.CHAIN_READER) return env.CHAIN_READER(chain, key);
  const j = await client(env, chain).readContract({
    address: escrowAddress(env, chain),
    abi: ESCROW_ABI,
    functionName: 'getJob',
    args: [key],
  });
  return { ...j, status: CHAIN_STATUS[Number(j.status)] || 'None' };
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
