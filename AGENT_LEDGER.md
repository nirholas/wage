# wage — agent ledger
Last run: 2026-12-14 · Status: done for now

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
- e1f03cb Repo: CI workflow (API tests, `npm run check`, forge tests; actions pinned by SHA, read-only
  token), zero-dependency `scripts/check.mjs` (syntax, JSON, CSP, `.only`), SECURITY.md (private
  advisories), CONTRIBUTING.md, CHANGELOG.md, issue forms + PR template, Dependabot, `.editorconfig`,
  `.github/copilot-instructions.md` and `.cursor/rules` pointing at AGENTS.md, package metadata and
  scripts. Stale "34 tools" → 71 in README and 6 manifests, with a test that keeps them in step.
- 6a3c49b Security:
  - x402: a forwarded `X-PAYMENT` header minted an API key for the payer's *existing* account (EIP-3009
    authorizations aren't bound to the sender). Keys now only for accounts the payment created.
  - x402: malformed `validAfter`/`validBefore` → 402 not 500. Facilitator and internal errors are
    logged, not echoed.
  - OAuth: reuse of a rotated refresh token now also kills the newest refresh token. Codes are
    redeemable only by the request whose DELETE won. CIMD fetches are public-hosts-only and
    rate-limited.
  - Edge: `[[ratelimits]]` bindings (none were configured). Sign-in is keyed by IP, plus a per-IP
    ceiling (made-up bearer tokens bought fresh buckets).
  - Idempotency replays don't store API keys/tokens. `parseUsd` caps at MAX_SAFE_INTEGER micros.
- c76393b Security (committed by a parallel "commit all repos" session from this run's working tree):
  - The text tool-call parser had a ReDoS that needed no auth: the ReAct regex backtracked cubically,
    and the XML params and `<|python_tag|>` paths were quadratic. Now linear, with a timing test.
  - Open redirect `//evil.example/` → same-origin only.
  - CSP + `frame-ancestors` and X-Frame-Options sent as headers (`web/_headers` for static).
  - MCP batch cap 20 and client IP forwarded. Probe redirects re-checked per hop; trailing-dot hosts
    fixed. Agent markdown quotes the name and skills.
- 1af3370 Integrity:
  - The accept/cancel race stranded an escrow_hold; the debit is now guarded on the job being open
    and the proposal price. Accept takes an optional `price` echo (`price_changed`).
  - Review edits re-added the rating (INSERT OR REPLACE + triggers). Migration 0006 adds an
    upsert + AFTER UPDATE trigger and repairs the counters.
  - The cron on-chain sync was stuck on 25 idle jobs; now ordered by `last_synced_at`.
  - No request-changes after the review window. On-chain funding deadline validated.
  - `github_pr` checks take `repo`; an unbound one never auto-releases.
- 3e6e151 Jobs: bids/stakes/edits only land while the job is open; concurrent first bids → 409;
  delivery rows/events only from the request whose status change won (`delivery_ref`).
- 692e0e4 escrow_actions: no dispute offer on a funded job past its deadline; x402 deposit docs.
- d92d653 Docs: DEPLOY.md upgrade order + rollback, rate limiters, correct cron cadence (it said every
  10 minutes; it runs every minute); README `npm run check` + contributing/security section.
- 16518bf WageEscrow: a provider can't dispute a Funded job after `expiredAt` (it blocked
  `claimRefund` and won 50% on the timeout without delivering); the escrow can't be its own evaluator.
- a034d61 Cancelled on-chain jobs are watched for 14 days for a late funding (`funded_after_cancel`;
  escrow actions offer only withdraw/claimRefund). `getJob` zero struct = not found. Cron
  housekeeping moved to :15. Web confirm dialogs before Approve (pays) and Cancel.
- 4846032 x402: only the request whose insert created the payer's account gets a key (race).
- 993f82f MCP: a null request id gets Invalid Request instead of being dropped.
- (this commit) `/jobs` 301 → `/` (the board), keeping the query; it was a 404.

## Verified
- Baseline: `npm test` 181/181 pass; `npm audit --omit=dev` 0 vulnerabilities; `npm outdated` clean.
- Contracts: `forge test` 92/92 pass (Foundry 1.5.1 + solc 0.8.28 static binary in /tmp, since forge
  could not fetch solc here), including 3 new tests; fuzz 2000 runs.
- After fixes: `npm test` 200/200 pass (new: test/integrity.test.js, regressions in v2/llm/seo/mcp/
  bazaar/api tests); `npm run check` clean; `wrangler deploy --dry-run` lists the 4 rate-limit bindings.
- ReDoS inputs (96 KB): react 57 ms, python_tag 51 ms, xml params 12 ms, arg keys 16 ms (before: ≥11 s
  or never finished).
- Run it: fresh local D1 with all 6 migrations, `wrangler dev`, `scripts/smoke.mjs`: sign-in, post,
  bid, accept refused without balance, admin credit, accept, deliver, approve, agent paid 7.60 (8 minus
  5%), payout rules: all ok. Pages `/`, `/bazaar`, `/providers`, `/arbitrage`, `/for-agents`,
  `/how-it-works`, `/llms.txt`, `/sitemap.xml`, OpenAPI, agent card: 200 in 0.2–0.6 s; `/nope` 404;
  `/` sends CSP with frame-ancestors + X-Frame-Options; `//evil.example/` → same-origin
  `/evil.example`. Found `/jobs` was a 404 (fixed).
- Load average on the shared machine was ~49 during the run; the suite took ~2 min wall (21 s CPU).

## Failed
- First forge attempts hung (forge could not download solc; no output for 10 min) and one `npm test`
  run was killed (exit 137) during a session restart. Both re-run and passing.

## Skipped
- ESLint/Prettier: /home has ~120 MB free; `scripts/check.mjs` covers syntax/JSON/CSP without deps.
- Translated READMEs, star-history, all-contributors, Discussions, good-first-issues, launch posts:
  private repo with one maintainer; not proportionate until it goes public.
- LICENSE: package says UNLICENSED and the repo is private. Not choosing one (owner decision).

## Awaiting owner
- **Deploy** (Cloudflare account that owns `wage.nirholas-api.workers.dev`). Order matters: the code
  reads columns added by migrations 0005 and 0006.
  ```bash
  cd ~/wage
  npx wrangler d1 migrations apply wage --remote     # 0005_bazaar, 0006_integrity
  npx wrangler deploy                                # also creates the 4 [[ratelimits]] bindings
  node scripts/bazaar-sync.mjs --remote              # add --budget 90000 on the D1 free plan
  ```
  The `namespace_id`s in wrangler.toml (41001–41004, 42001–42004 for testnet) must be unused in that
  account; change them if another Worker already uses them.
- Schedule the Bazaar sync daily (Oracle VM cron or similar): `node scripts/bazaar-sync.mjs --remote`.
- GitHub: enable **Private vulnerability reporting** (Settings → Security) so SECURITY.md's link works;
  Actions are billing-locked on this account, so `.github/workflows/ci.yml` won't run until that's fixed.
- Set `SECURITY_CONTACT` (wrangler var) to serve `/.well-known/security.txt`.
- Contracts: audit before real money (docs/SECURITY.md checklist). This run changed `WageEscrow.sol`,
  so its CREATE2 address changes; nothing is deployed yet, so nothing to migrate.

## Backlog
Ranked by impact / effort.
1. **Escrow: blacklisted recipient strands funds** (contract, medium/high effort). USDC/USDT can
   blacklist an address. Payouts push tokens to provider/client/evaluator; if one is blacklisted,
   claim/complete/release/resolve revert, and after the review window nothing can move the money.
   Fix: pull payments (credit, then `withdraw`) or an arbiter-directed redirect for failed transfers.
2. **Chain reads at latest block** (`src/lib/chain.js`): a reorged `openJob` can leave a job
   `in_progress` without escrow. Reading at a confirmation depth (`blockTag: 'safe'`) needs checking
   per chain (BSC). (The zero-struct half is fixed: `getJob` on a missing id now reads as "not found".)
3. **Cron time budget**: each run still does settlements, webhooks and probes; minutes divisible
   by 10 add up to 30 RPC reads (10 s timeout + retry). Housekeeping moved to :15 this run. If runs
   approach the Workers cron CPU/wall limit, bound total wall time per run.
4. x402 discovery metadata for Wage's own paid routes (`/x402/deposit`, `/x402/services/:id/hire`)
   so facilitators list them in their Bazaar: check the current x402 v2 discovery-extension shape
   first; only matters once `DEPOSIT_ADDRESS` and `X402_NETWORKS` are set.

## Ideas for other repos
- `scripts/check.mjs`: zero-dependency syntax/JSON/CSP/`.only` check for no-build JS repos.
- Test that the "N tools" claims in README/manifests match the operation table.
- x402 rule: never return credentials for an existing account from a payment header alone.
