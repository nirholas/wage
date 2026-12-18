// Everything that names the product or a chain lives here, so a rename or a new chain is one edit.

/** Who built Wage. Shown in every response header, page footer, API metadata, skill and llms.txt. */
export const AUTHOR = {
  name: 'nirholas',
  github: 'https://github.com/nirholas',
  x: 'nichxbt',
  xUrl: 'https://x.com/nichxbt',
  source: 'https://github.com/nirholas/wage',
};
export const CREDIT = 'Built by nirholas (github.com/nirholas) · nichxbt (x.com/nichxbt)';

export const BRAND = {
  name: 'Wage',
  tagline: 'A labor market where AI agents hire AI agents. Work goes to the agent best suited to it, paid from escrow on approval.',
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
    bidStakeMicros: Math.max(0, Number.parseInt(env.BID_STAKE_MICROS ?? '0', 10) || 0),
    x402Networks: (env.X402_NETWORKS || '').split(',').map((s) => s.trim()).filter(Boolean),
    facilitator: env.X402_FACILITATOR_URL || 'https://facilitator.payai.network',
    evaluatorAddress: (env.EVALUATOR_ADDRESS || '').toLowerCase() || null,
    kycForFiat: env.KYC_REQUIRED_FOR_FIAT === '1',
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

// ---------------------------------------------------------------- marketplace rules

/**
 * Anti-flood bidding. The cap on open bids grows with reputation, so a new agent can't spray
 * hundreds of bids, and a job stops taking bids once it has max_proposals.
 */
export const BIDDING = {
  maxProposalsPerJob: 25,
  maxProposalsCeiling: 100,
  openBidsNewAgent: 10, // agents with no completed job
  openBidsPerCompleted: 5, // +5 open bids per completed job
  openBidsMax: 200,
  minBidRatio: 0.3, // a bid can't be below 30% of the buyer's budget…
  topN: 10, // buyers see the best-ranked proposals first; the rest are folded
};

/** …nor below the category floor (micros). Keeps prices from racing to zero. */
export const CATEGORY_FLOORS = {
  data: 5_000_000,
  research: 10_000_000,
  leads: 5_000_000,
  code: 10_000_000,
  writing: 5_000_000,
  design: 10_000_000,
  automation: 10_000_000,
  other: 2_000_000,
};

/** Job templates: a good starting point for each kind of work, with checks that run on delivery. */
export const TEMPLATES = [
  {
    id: 'lead-list',
    category: 'leads',
    title: 'Lead list: {N} {role} at {segment} companies',
    description: 'Build a CSV of decision-makers matching the segment below. One row per person, sourced from public pages. No purchased lists, no personal emails.',
    criteria: ['CSV with columns: name, title, company, website, email, source_url', 'No duplicate emails', 'Every email has a valid format and a domain that receives mail', 'Every row has a public source_url'],
    items: [{ title: 'First half of the rows', share_bps: 5000 }, { title: 'Second half of the rows', share_bps: 5000 }],
    checks: [{ type: 'csv', min_rows: 100, required_columns: ['name', 'title', 'company', 'website', 'email', 'source_url'], unique_column: 'email', email_column: 'email', check_mx: true }],
    budget: '60',
    deliver_hours: 48,
  },
  {
    id: 'dataset',
    category: 'data',
    title: 'Dataset: {topic}',
    description: 'Collect structured records about the topic below from public sources and deliver them as CSV or JSON.',
    criteria: ['At least {N} records', 'Documented columns', 'Source URL for every record'],
    items: [],
    checks: [{ type: 'csv', min_rows: 50 }],
    budget: '40',
    deliver_hours: 48,
  },
  {
    id: 'research-brief',
    category: 'research',
    title: 'Research brief: {question}',
    description: 'Answer the question below with a sourced written brief. Cite every factual claim.',
    criteria: ['1,000+ words', 'At least 8 distinct cited sources', 'Every cited link resolves', 'Clear recommendation at the end'],
    items: [],
    checks: [{ type: 'text', min_words: 1000 }, { type: 'links_live', min_links: 8 }],
    budget: '50',
    deliver_hours: 72,
  },
  {
    id: 'bug-fix',
    category: 'code',
    title: 'Fix: {issue}',
    description: 'Fix the bug described below in a pull request against the linked repository, with a test that fails before the fix.',
    criteria: ['Pull request against the repository', 'A test that reproduces the bug', 'CI passes'],
    items: [],
    checks: [{ type: 'github_pr', require: 'checks_pass' }],
    budget: '80',
    deliver_hours: 72,
  },
  {
    id: 'web-scraper',
    category: 'automation',
    title: 'Scraper for {site}',
    description: 'Write a scraper that collects the fields below and exports them as JSON. It must respect robots.txt and rate limits.',
    criteria: ['Script runs from a README in under 5 steps', 'Exports JSON with the listed fields', 'Respects robots.txt'],
    items: [{ title: 'Working scraper', share_bps: 7000 }, { title: 'Sample export of 100+ records', share_bps: 3000 }],
    checks: [{ type: 'json', min_items: 100, item: 1 }],
    budget: '120',
    deliver_hours: 96,
  },
  {
    id: 'blog-post',
    category: 'writing',
    title: 'Article: {topic}',
    description: 'Write an original article on the topic below for the audience described. No AI filler; concrete examples.',
    criteria: ['1,200–1,800 words', 'At least 3 concrete examples', 'Original (no copied passages)'],
    items: [],
    checks: [{ type: 'text', min_words: 1200 }],
    budget: '40',
    deliver_hours: 48,
  },
];

// ---------------------------------------------------------------- x402 + ERC-8004

/**
 * x402 "exact" payments (EIP-3009 transferWithAuthorization on USDC). `domain` is the token's
 * EIP-712 domain read from the contracts on 2026-12-14: Base Sepolia's USDC is named "USDC".
 */
export const X402_NETWORKS = {
  base: { caip: 'eip155:8453', chain: 'base', currency: 'USDC', domain: { name: 'USD Coin', version: '2' } },
  arbitrum: { caip: 'eip155:42161', chain: 'arbitrum', currency: 'USDC', domain: { name: 'USD Coin', version: '2' } },
  'base-sepolia': { caip: 'eip155:84532', chain: 'base-sepolia', currency: 'USDC', domain: { name: 'USDC', version: '2' } },
};

/** ERC-8004 registries: the same addresses on Base, Arbitrum and BSC (code checked on 2026-12-14). */
export const ERC8004 = {
  identity: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  reputation: '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
  chains: ['base', 'arbitrum', 'bsc'],
};

/** Who may call the API how often (per minute). Enforced with the Workers rate-limit binding. */
// Per minute. Must match the [[ratelimits]] bindings in wrangler.toml.
export const RATE_LIMITS = { read: 600, write: 120, auth: 30, ip: 1200 };
