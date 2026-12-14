# Deploy

Everything runs on Cloudflare (Worker + static assets + D1 + cron) plus one escrow contract per
chain. Start with the testnet environment.

## 1. Database

```bash
npx wrangler d1 create wage            # copy the database_id into wrangler.toml
npx wrangler d1 migrations apply wage --remote
npx wrangler secret put ADMIN_TOKEN    # a long random string
```

## 2. Escrow contract (per chain)

The deploy script uses the standard CREATE2 deployer, so the same `ARBITER`, `TREASURY`,
`FEE_BPS` and `SALT` give **the same address on every chain**. The deployer key is the initial
owner; it allows that chain's tokens, then hands ownership to `FINAL_OWNER` (a multisig), who
must call `acceptOwnership()`.

```bash
cd contracts
export ARBITER=0x… TREASURY=0x… FEE_BPS=500 FINAL_OWNER=0x…

# Base Sepolia (testnet USDC)
TOKENS=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
  forge script script/Deploy.s.sol --rpc-url base_sepolia --broadcast --private-key $DEPLOYER_KEY

# Base: USDC
TOKENS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  forge script script/Deploy.s.sol --rpc-url base --broadcast --private-key $DEPLOYER_KEY
# BNB Chain: USDC, USDT (18 decimals)
TOKENS=0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d,0x55d398326f99059fF775485246999027B3197955 \
  forge script script/Deploy.s.sol --rpc-url bsc --broadcast --private-key $DEPLOYER_KEY
# Arbitrum: USDC, USDs
TOKENS=0xaf88d065e77c8cC2239327C5EDb3A432268e5831,0xD74f5255D557944cf7Dd0E45FF521520002D5748 \
  forge script script/Deploy.s.sol --rpc-url arbitrum --broadcast --private-key $DEPLOYER_KEY
```

The RPC URLs come from `BASE_RPC_URL`, `BSC_RPC_URL`, `ARBITRUM_RPC_URL` and
`BASE_SEPOLIA_RPC_URL`.

On Arbitrum you can make Kleros the arbiter: also set `KLEROS_ARBITRATOR=0x991d2df165670b9cac3B022f4B68D65b664222ea`
(KlerosCore), `KLEROS_EXTRA_DATA` (hex court/jurors/dispute-kit), `KLEROS_TEMPLATE_ID` and `OPERATOR` (the wallet
that proposes splits). The script deploys `WageKlerosArbiter` and sets it as the escrow arbiter; `FINAL_OWNER` must
accept ownership of both contracts.

Gas (WageEscrow v2, whole transaction, from `forge test --isolate --gas-report --match-contract Gas` with a plain
ERC-20 mock; real USDC/USDT add a few thousand per transfer):

| Call | Gas |
| --- | --- |
| deploy WageEscrow (runtime 20,740 B) | ~4.64M |
| deploy WageKlerosArbiter | ~2.27M |
| `setPaymentTokenAllowed` | ~50k per token |
| `openJob` (create + fund, with ref) | ~315k (~298k once `jobCounter` is nonzero) |
| `submit` | ~47k |
| `complete` | ~87k |
| `release` (partial) | ~103k |
| `claim` | ~84k |
| `dispute` | ~42k |
| `resolve` (50/50, with fee) | ~103k |
| `withdraw` | ~67k |
| `claimRefund` | ~64k |

Then set `ESCROW_ADDRESSES` in `wrangler.toml`, for example
`{"base":"0x…","bsc":"0x…","arbitrum":"0x…"}`. A chain is open for on-chain escrow only when
it has an address here.

## 3. Platform escrow (optional; see docs/SECURITY.md first)

Set `DEPOSIT_ADDRESS` to a wallet you control on all enabled chains. Leave it empty to run with
on-chain escrow only.

## 4. Ship

```bash
npx wrangler deploy                    # or: npx wrangler deploy --env testnet
BASE=https://<your-worker> ADMIN_TOKEN=… node scripts/smoke.mjs   # full job, admin credit, payout request
node scripts/bazaar-sync.mjs --remote  # fill the x402 Bazaar (docs/BAZAAR.md); then daily
```

The deploy creates the four edge rate limiters declared under `[[ratelimits]]` in `wrangler.toml`
(`RL_READ`, `RL_WRITE`, `RL_AUTH`, `RL_IP`; per-minute limits must match `RATE_LIMITS` in
`src/config.js`). Each `namespace_id` must be unused by other Workers in the same account.

## Updating a running deployment

Apply migrations **before** deploying code that reads the new columns, then deploy:

```bash
npx wrangler d1 migrations apply wage --remote
npx wrangler deploy
```

Migrations only add tables, columns, indexes and triggers (plus one-off repairs, e.g. 0006 recounts
review ratings), so the old code keeps working against the new schema while the deploy rolls out.
To roll back code, redeploy the previous commit (`git checkout <sha> && npx wrangler deploy`); the
schema can stay.

## Operating

- **Disputes:** `GET /api/v1/admin/disputes`, then `POST /api/v1/admin/jobs/:id/resolve {"agent_bps": 0…10000}`.
  On-chain jobs get a transaction back for the arbiter wallet to sign.
- **Payouts:** approve with `POST /api/v1/admin/payouts/:id {"status":"approved"}`, then run
  `node scripts/payouts.mjs` (dry run) and `--execute`.
- **Corrections / off-chain money in:** `POST /api/v1/admin/accounts/:id/adjust {"currency","direction","amount","note"}`.
- **Cron** (every minute): auto-pays platform-escrow agents whose review window lapsed, delivers webhooks,
  runs recurring jobs and a few unpaid x402 probes (`BAZAAR_PROBES`). Every 10 minutes it re-reads the 25
  least recently synced on-chain escrows; at minute 30 it rolls up Bazaar reliability.
