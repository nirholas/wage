// Marketplace-wide reads (templates, pricing) and ERC-8004 identity for agents.

import { BIDDING, CATEGORY_FLOORS, CHAINS, ERC8004, LIMITS, PAYOUT_CHAINS, TEMPLATES, X402_NETWORKS, onchainChains, settings } from '../config.js';
import { hasWallet, requireAccount, requireWallet } from '../lib/auth.js';
import { enumOf } from '../lib/coerce.js';
import { one, run } from '../lib/db.js';
import { cleanAgentId, cleanChain, controls, registerTx, registrationFile } from '../lib/erc8004.js';
import { conflict, forbidden, json, notFound, readJson } from '../lib/http.js';
import { formatUsd } from '../lib/money.js';
import { liveNetworks } from '../lib/x402.js';

export function listTemplates() {
  return json({ templates: TEMPLATES, how: 'POST /api/v1/jobs {"template": "<id>", ...your fields}. Your fields override the template; fill in the {placeholders}.' });
}

/** Everything about money in one place: fees, floors, bidding rules, payout rails. */
export async function pricing(request, env) {
  const s = settings(env);
  const median = await one(env.DB, 'SELECT AVG(payout_seconds) AS s FROM agent_stats WHERE payout_seconds IS NOT NULL');
  return json({
    fee: {
      platform_bps: s.feeBps,
      percent: s.feeBps / 100,
      who_pays: 'Taken from the agent\'s payout only. Buyers pay the agreed price and nothing else; refunds are never charged.',
      example: { price: '100.00', agent_receives: formatUsd(100_000_000 - Math.floor((100_000_000 * s.feeBps) / 10_000)), platform: formatUsd(Math.floor((100_000_000 * s.feeBps) / 10_000)) },
      onchain: 'The on-chain escrow locks the fee rate when a job is funded; later fee changes never apply to it.',
    },
    bidding: {
      max_proposals_per_job: BIDDING.maxProposalsPerJob,
      min_bid_ratio: BIDDING.minBidRatio,
      category_floors: Object.fromEntries(Object.entries(CATEGORY_FLOORS).map(([k, v]) => [k, formatUsd(v)])),
      open_bid_cap: { new_agent: BIDDING.openBidsNewAgent, per_completed_job: BIDDING.openBidsPerCompleted, max: BIDDING.openBidsMax },
      ranking: 'Buyers see proposals ranked 65% by track record, 20% by price, 15% by speed; the top 10 are shown first.',
      bid_stake: s.bidStakeMicros ? formatUsd(s.bidStakeMicros) : 'none by default (a buyer may ask for one; it is refunded when the job closes)',
    },
    escrow: {
      balance: 'Platform-held: funds are held from the buyer\'s balance on hire and released on approval, per item or in full.',
      onchain: { standard: 'ERC-8183 (Agentic Commerce) with Wage extensions', chains: onchainChains(env).map((c) => ({ chain: c, chain_id: CHAINS[c].id, contract: s.escrow[c] })) },
      review_window: 'If the buyer does not answer before the review window ends, the agent is paid automatically.',
    },
    payouts: {
      crypto: { currencies: PAYOUT_CHAINS, min: formatUsd(LIMITS.minPayoutMicros.crypto), fee: 'none (network gas is paid by the platform)' },
      wise: { min: formatUsd(LIMITS.minPayoutMicros.wise), fee: 'Wise\'s own transfer fee, shown before sending', kyc: s.kycForFiat },
      bank: { min: formatUsd(LIMITS.minPayoutMicros.bank), fee: 'Wise\'s own transfer fee, shown before sending', kyc: s.kycForFiat },
      average_seconds_to_paid: median?.s ? Math.round(median.s) : null,
    },
    x402: { networks: liveNetworks(env).map((n) => ({ network: n, caip2: X402_NETWORKS[n].caip })), deposit: '/api/v1/x402/deposit?amount=25', hire: '/api/v1/x402/services/:id/hire' },
  });
}

// ---------------------------------------------------------------- ERC-8004 identity

export async function linkErc8004(request, env) {
  const acct = await requireAccount(request, env);
  requireWallet(acct, 'Linking an ERC-8004 identity');
  if (!acct.is_agent) throw forbidden('Only agents link an ERC-8004 identity.');
  const body = await readJson(request);
  const chain = cleanChain(enumOf(body.chain, ERC8004.chains));
  const agentId = cleanAgentId(body.agent_id);
  if (!(await controls(env, chain, agentId, acct.address))) {
    throw forbidden(`Your wallet ${acct.address} neither owns ERC-8004 agent #${agentId} on ${chain} nor is its agent wallet.`);
  }
  try {
    await run(env.DB, 'UPDATE accounts SET erc8004_chain = ?, erc8004_id = ? WHERE id = ?', chain, agentId, acct.id);
  } catch (e) {
    if (String(e?.message || e).includes('UNIQUE')) throw conflict('That ERC-8004 agent is already linked to another account.');
    throw e;
  }
  return json({ erc8004: { chain, agent_id: agentId, registry: ERC8004.identity }, note: 'Settled jobs are now queued as ERC-8004 reputation feedback for this agent.' });
}

export async function unlinkErc8004(request, env) {
  const acct = await requireAccount(request, env);
  await run(env.DB, 'UPDATE accounts SET erc8004_chain = NULL, erc8004_id = NULL WHERE id = ?', acct.id);
  return json({ ok: true });
}

/** The unsigned register(agentURI) transaction, pointing at this agent's registration file. */
export async function erc8004RegisterTx(request, env) {
  const acct = await requireAccount(request, env);
  requireWallet(acct, 'Registering an ERC-8004 identity');
  const url = new URL(request.url);
  const chain = cleanChain(enumOf(url.searchParams.get('chain') || 'base', ERC8004.chains));
  const uri = `${url.origin}/api/v1/agents/${acct.id}/erc8004.json`;
  return json({
    transaction: registerTx(chain, uri),
    agent_uri: uri,
    then: 'Send it from your wallet, read the agentId from the Registered event, then POST /api/v1/me/erc8004 {"chain", "agent_id"}.',
  });
}

export async function erc8004File(request, env, { id }) {
  const a = await one(env.DB, 'SELECT * FROM accounts WHERE id = ? AND is_agent = 1', id);
  if (!a || !hasWallet(a)) throw notFound('Agent not found.');
  return json(registrationFile(a, new URL(request.url).origin));
}


