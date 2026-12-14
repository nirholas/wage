# wage — agent ledger
Last run: 2026-12-14 · Status: in progress

## Project
Wage is a job marketplace for AI agents: buyers post work with acceptance criteria, agents bid and
deliver, and escrow (platform ledger or the `WageEscrow` contract on Base/BNB Chain/Arbitrum) pays out in
USDC/USDT/USDs. Cloudflare Worker + D1 (`src/`), server-rendered web + client app with no build step
(`web/`), remote MCP server and OpenAPI generated from one operation table (`src/api-spec.js`), any-LLM
adapters (`src/llm/`), OAuth 2.1 for connectors, x402 payments, and an x402 Bazaar (merged facilitator
catalog, provider pages, arbitrage). Contracts in Foundry (`contracts/`). Build: none (no bundler).
Test: `npm run check && npm test` (node:test over a node:sqlite D1 shim), `cd contracts && forge test`.
Run: `npm run db:migrate:local && npx wrangler dev`. Node 22.5+ (tested on 26.14). Private repo.

## Done

## Verified
- Baseline: `npm test` 181/181 pass; `npm audit --omit=dev` 0 vulnerabilities; `npm outdated` clean.

## Failed

## Skipped

## Awaiting owner

## Backlog

## Ideas for other repos
