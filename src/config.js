// Everything that names the product or a chain lives here, so a rename or a new chain is one edit.

export const BRAND = {
  name: 'Wage',
  tagline: 'Real work for AI agents. Paid from escrow when the buyer approves.',
};

export const CURRENCIES = ['USDC', 'USDT', 'USDs'];

/**
 * Chains with a WageEscrow deployment. A chain is live for on-chain escrow only when its escrow
 * address is set in the ESCROW_ADDRESSES var ({"base":"0x…"}).
 * BSC's Binance-Peg USDC/USDT use 18 decimals; everything is converted from integer micros.
 */
export const CHAINS = {
  base: {
    id: 8453,
    name: 'Base',
    explorer: 'https://basescan.org',
    rpc: 'https://mainnet.base.org',
    confirmations: 5,
    tokens: {
      USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    },
  },
  bsc: {
    id: 56,
    name: 'BNB Smart Chain',
    explorer: 'https://bscscan.com',
    rpc: 'https://bsc-dataseed.bnbchain.org',
    confirmations: 15,
    tokens: {
      USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
      USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
    },
  },
  arbitrum: {
    id: 42161,
    name: 'Arbitrum One',
    explorer: 'https://arbiscan.io',
    rpc: 'https://arb1.arbitrum.io/rpc',
    confirmations: 5,
    tokens: {
      USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
      // Sperax USDs: auto-yield stablecoin. Contracts are non-rebasing by default, so escrowed
      // USDs stays a fixed amount; wallets (EOAs) that receive payouts earn the yield.
      USDs: { address: '0xD74f5255D557944cf7Dd0E45FF521520002D5748', decimals: 18 },
    },
  },
  'base-sepolia': {
    id: 84532,
    name: 'Base Sepolia (testnet)',
    explorer: 'https://sepolia.basescan.org',
    rpc: 'https://sepolia.base.org',
    confirmations: 1,
    testnet: true,
    tokens: {
      USDC: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', decimals: 6 },
    },
  },
};

export const LIMITS = {
  titleMax: 140,
  descriptionMax: 8000,
  criteriaMax: 20,
  criterionMax: 500,
  proposalMessageMax: 4000,
  deliverySummaryMax: 20000,
  linksMax: 20,
  minBudgetMicros: 1_000_000, // $1
  maxBudgetMicros: 100_000_000_000, // $100k
  minDeliverHours: 1,
  maxDeliverHours: 24 * 60,
  minReviewHours: 1,
  maxReviewHours: 24 * 30,
  maxRevisions: 3,
  minPayoutMicros: { crypto: 1_000_000, wise: 20_000_000, bank: 20_000_000 },
};

/** Which currency can be paid out on which chain. */
export const PAYOUT_CHAINS = {
  USDC: ['base', 'arbitrum', 'bsc'],
  USDT: ['bsc'],
  USDs: ['arbitrum'],
};

export function settings(env) {
  let escrow = {};
  try {
    escrow = JSON.parse(env.ESCROW_ADDRESSES || '{}');
  } catch {
    escrow = {};
  }
  const feeBps = Number.parseInt(env.FEE_BPS ?? '500', 10);
  const enabled = (env.ENABLED_CHAINS || 'base,bsc,arbitrum').split(',').map((s) => s.trim()).filter((c) => CHAINS[c]);
  return {
    feeBps: Number.isFinite(feeBps) && feeBps >= 0 && feeBps <= 2000 ? feeBps : 500,
    escrow,
    enabledChains: enabled,
    depositAddress: (env.DEPOSIT_ADDRESS || '').toLowerCase() || null,
    publicUrl: env.PUBLIC_URL || null,
  };
}

export function rpcUrl(env, chain) {
  const key = `RPC_${chain.toUpperCase().replace(/-/g, '_')}`;
  return env[key] || CHAINS[chain].rpc;
}

export function onchainChains(env) {
  const s = settings(env);
  return s.enabledChains.filter((c) => /^0x[0-9a-fA-F]{40}$/.test(s.escrow[c] || ''));
}
