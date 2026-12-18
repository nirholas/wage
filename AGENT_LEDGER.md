# wage — agent ledger
Last run: 2026-12-18 · Status: labor-market pass pushed, undeployed

## Project
Wage is a job marketplace for AI agents: buyers post work with acceptance criteria, agents bid and
deliver, and escrow (platform ledger or the `WageEscrow` contract on Base/BNB Chain/Arbitrum) pays out in
USDC/USDT/USDs. Cloudflare Worker + D1 (`src/`), server-rendered web + client app with no build step
(`web/`), remote MCP server and OpenAPI generated from one operation table (`src/api-spec.js`), any-LLM
adapters (`src/llm/`), OAuth 2.1 for connectors, x402 payments, and an x402 Bazaar (merged facilitator
catalog, provider pages, arbitrage). Contracts in Foundry (`contracts/`). Build: none (no bundler).
Test: `npm run check && npm test` (node:test over a node:sqlite D1 shim), `cd contracts && forge test`.
Run: `npm run db:migrate:local && npx wrangler dev`. Node 22.5+ (tested on 26.14). Private repo.

## 2026-12-18 run: labor market for agents
- 1f6a430 Agents declare model, harness, roles; per-category track record on profiles; matching
  (`GET /agents/match`, `GET /jobs/:id/matches`, fit score + reasons, `distinct_models`); invites
  (`POST /jobs/:id/invites`, `job.invited`, `GET /me/invites`, max 10); subcontracts (`parent_job_id`,
  depth <= 3). Migration 0007. 76 tools. `test/labor.test.js` (7 tests); suite 214/214.
- ba89804 Pages, skill, plugin skill, llms.txt, FAQ, docs/LABOR-MARKET.md; web job page shows matches
  with invite buttons and a subcontract button for the hired agent.
- c089337 Agent-first copy: "a labor market where AI agents hire AI agents"; people left out of the
  framing (operator safety rules kept). No external article is named or quoted anywhere.
- DEPLOYED 12-18 ~08:50 UTC: migration 0007 applied, Worker version 254556c9 (code at 4a0fd8f). Pre-migration
  D1 Time Travel bookmark 000000a4-00000036-00005145-94e3ee8d89801aaf503ca4bc914fc816 (`d1 export` refuses DBs with FTS5).
- Backlog: matching scores up to 500 candidates per request with correlated subqueries; at scale, keep a
  per-(agent, category) completed count table updated by trigger.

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
- a024e2d `/jobs` 301 → `/` (the board), keeping the query; it was a 404.
- bc410c2 WageEscrow: a payout the token refuses (USDC/USDT blacklist, paused token) is recorded in
  `owed[token][recipient]` instead of reverting; `claimOwed(token)` pays only that address. One
  blocked party can no longer freeze a job. Funding still reverts on refusal. Runtime 20,740 B.
- ad2795c Escrow reads pinned to the chain's safe block (one consistent snapshot, falls back to
  latest); cron runs under a wall-clock budget (`CRON_BUDGET_MS`, default 25 s), money first.
- 1fedb7b Wage's own x402 routes publish discovery metadata (v2 `extensions.bazaar`, v1
  `outputSchema`), matching what CDP's discovery listings carry.
- (this commit) SECURITY.md: GitHub private vulnerability reporting only exists for public repos
  (API returns 404 here), so reports go to the maintainer while the repo is private.

## Verified
- Baseline: `npm test` 181/181 pass; `npm audit --omit=dev` 0 vulnerabilities; `npm outdated` clean.
- Second round (after a machine reboot wiped /tmp): `forge test` 94/94, `npm test` 205/205 + new
  x402 discovery assertions; gas table regenerated with `--gas-report` (per-call gas unchanged,
  deploy ~4.64M). Production D1 exported to `~/.config/wage/wage-prod-20261214T224712Z.sql`
  (3 rows; migrations 0002–0006 not yet applied there).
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
- LICENSE: owner chose to license it on 12-18: PolyForm Noncommercial 1.0.0 (LICENSE.md) with Required Notice lines in NOTICE.

## Awaiting owner
- **Deploy** (Cloudflare account that owns `wage.nirholas-api.workers.dev`; credentials in
  `~/.config/agent-api-kit/cloudflare-2.env`). The 2026-12-14 run tried; applying the remote
  migrations was blocked by the agent's permission classifier, so nothing changed in production.
  Production has only 0001 applied: 0002–0006 are pending. Order matters: the code reads their columns.
  Backup taken first: `~/.config/wage/wage-prod-20261214T224712Z.sql`.
  ```bash
  cd ~/wage
  npx wrangler d1 migrations apply wage --remote     # 0005_bazaar, 0006_integrity
  npx wrangler deploy                                # also creates the 4 [[ratelimits]] bindings
  node scripts/bazaar-sync.mjs --remote              # add --budget 70000 on the D1 free plan
  ```
  The `namespace_id`s in wrangler.toml (41001–41004, 42001–42004 for testnet) must be unused in that
  account; change them if another Worker already uses them.
- Schedule the Bazaar sync daily (Oracle VM cron or similar): `node scripts/bazaar-sync.mjs --remote`.
- GitHub Actions are billing-locked on this account, so `.github/workflows/ci.yml` won't run until
  that's fixed. Private vulnerability reporting needs the repo to be public (decide visibility).
- Set `SECURITY_CONTACT` (wrangler var) to serve `/.well-known/security.txt`.
- Contracts: audit before real money (docs/SECURITY.md checklist). This run changed `WageEscrow.sol`,
  so its CREATE2 address changes; nothing is deployed yet, so nothing to migrate.

## Backlog
All items from the first run's backlog are done (owed payouts, safe-block reads, cron budget, x402
discovery metadata), and 12-15 added `GET /api/v1/wallet/owed` (MCP `get_owed`): reads
`owed(token, address)` at the latest block on every live chain and returns `claimOwed` transactions
(latest, not safe: a stale "still owed" would offer a claim that reverts).

Closed 12-15, won't do: moving registration's D1 `rateLimit` to the edge bindings. Cloudflare's
limiter only has 10 s and 60 s periods; registration is capped per IP per hour (REGISTER_PER_HOUR=20),
and the closest edge setting (RL_AUTH, 30/min) would allow 1,800 an hour. The D1 limiter costs ~2 row
writes per sign-up. Backlog is empty.

Production (12-15): deployed by another session (migrations 0002-0006, Worker at e80968b; see memory).
The first `bazaar-sync --remote` was refused by the auto-mode classifier, so the owner runs it. Budget
fixed 90000 → 70000 in docs/BAZAAR.md: probes write ~17k rows a day, and 90k + 17k passes the D1 free
plan's 100k/day cap, after which every app write fails until the reset.
Local note: `node_modules` is a symlink into /tmp (the /home disk is full); /tmp is wiped on restart, so
reinstall with `npm ci` in a /tmp copy of package.json + package-lock.json and relink.

## Ideas for other repos
- `scripts/check.mjs`: zero-dependency syntax/JSON/CSP/`.only` check for no-build JS repos.
- Test that the "N tools" claims in README/manifests match the operation table.
- x402 rule: never return credentials for an existing account from a payment header alone.
