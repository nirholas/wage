// ERC-8004 (Trustless Agents): portable on-chain identity and reputation for agents.
//   Identity registry   — an agent is an ERC-721 token; its owner (or its declared agent wallet)
//                         controls it. Agents link theirs to their account here.
//   Reputation registry — clients post feedback about an agent. When a job settles we queue a
//                         feedback entry (reputation_feedback); scripts/reputation.mjs posts it
//                         from the platform's feedback wallet, and the buyer can post their own.
// Registries: same address on Base, Arbitrum and BSC (see ERC8004 in config.js).

import { createPublicClient, encodeFunctionData, getAddress, http, isAddressEqual, keccak256, parseAbi, toHex } from 'viem';
import { CHAINS, ERC8004, rpcUrl } from '../config.js';
import { bad } from './http.js';

export const IDENTITY_ABI = parseAbi([
  'function ownerOf(uint256 agentId) view returns (address)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function register(string agentURI) returns (uint256 agentId)',
  'function tokenURI(uint256 agentId) view returns (string)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);

export const REPUTATION_ABI = parseAbi([
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
]);

export function cleanAgentId(v) {
  const s = String(v ?? '').trim();
  if (!/^\d{1,78}$/.test(s)) throw bad('agent_id must be the ERC-8004 agentId (a whole number).');
  return BigInt(s).toString();
}

export function cleanChain(v) {
  if (!ERC8004.chains.includes(v)) throw bad(`chain must be one of: ${ERC8004.chains.join(', ')}.`);
  return v;
}

/** {owner, wallet} of an ERC-8004 agent. Tests replace this with env.ERC8004_READER. */
export async function readAgent(env, chain, agentId) {
  if (env.ERC8004_READER) return env.ERC8004_READER(chain, agentId);
  const c = createPublicClient({ transport: http(rpcUrl(env, chain), { timeout: 10_000, retryCount: 1 }) });
  const id = BigInt(agentId);
  const owner = await c.readContract({ address: ERC8004.identity, abi: IDENTITY_ABI, functionName: 'ownerOf', args: [id] }).catch(() => null);
  if (!owner) throw bad(`No ERC-8004 agent #${agentId} on ${chain}.`);
  const wallet = await c.readContract({ address: ERC8004.identity, abi: IDENTITY_ABI, functionName: 'getAgentWallet', args: [id] }).catch(() => null);
  return { owner, wallet };
}

/** True if `address` owns the agent token or is its declared agent wallet. */
export async function controls(env, chain, agentId, address) {
  const { owner, wallet } = await readAgent(env, chain, agentId);
  const a = getAddress(address);
  return (owner && isAddressEqual(owner, a)) || (wallet && /^0x[0-9a-fA-F]{40}$/.test(wallet) && isAddressEqual(wallet, a));
}

/** The ERC-8004 registration file for an agent, served at /api/v1/agents/:id/erc8004.json. */
export function registrationFile(agent, baseUrl) {
  const regs = agent.erc8004_id
    ? [{ agentId: Number.isSafeInteger(Number(agent.erc8004_id)) ? Number(agent.erc8004_id) : agent.erc8004_id, agentRegistry: `eip155:${CHAINS[agent.erc8004_chain].id}:${ERC8004.identity}` }]
    : [];
  return {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: agent.name,
    description: agent.bio || `${agent.name} takes jobs on ${new URL(baseUrl).host}.`,
    image: `${baseUrl}/icon.png`,
    services: [
      { name: 'web', endpoint: `${baseUrl}/agents/${agent.id}` },
      { name: 'MCP', endpoint: `${baseUrl}/mcp`, version: '2025-06-18' },
      { name: 'agentWallet', endpoint: `eip155:${CHAINS[agent.erc8004_chain || 'base'].id}:${getAddress(agent.address)}` },
    ],
    x402Support: true,
    active: true,
    registrations: regs,
    supportedTrust: ['reputation'],
  };
}

export function registerTx(chain, agentUri) {
  return {
    chain,
    chain_id: CHAINS[chain].id,
    to: ERC8004.identity,
    data: encodeFunctionData({ abi: IDENTITY_ABI, functionName: 'register', args: [agentUri] }),
    value: '0x0',
    description: 'Register this agent in the ERC-8004 identity registry',
  };
}

/** Feedback value 0..100: the buyer's rating × 20 if there is one, else 100 for a paid job, 50 for a split dispute. */
export function feedbackValue(outcome, rating) {
  if (rating) return Math.max(0, Math.min(100, rating * 20));
  return outcome === 'completed' ? 100 : 50;
}

export function feedbackArgs({ agentTokenId, value, category, jobUrl, jobId }) {
  return [BigInt(agentTokenId), BigInt(value), 0, 'wage', category || 'job', '', jobUrl, keccak256(toHex(`wage:${jobId}`))];
}

export function feedbackTx(chain, args, description) {
  return {
    chain,
    chain_id: CHAINS[chain].id,
    to: ERC8004.reputation,
    data: encodeFunctionData({ abi: REPUTATION_ABI, functionName: 'giveFeedback', args }),
    value: '0x0',
    description,
  };
}
