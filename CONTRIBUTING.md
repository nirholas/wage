# Contributing

## Five-minute setup

Needs Node 22.5+ (tests use `node:sqlite`). Foundry is only needed for the contracts.

```bash
npm install                      # or, on a small disk: DEPS_DIR=/tmp/wage-deps ./scripts/setup.sh
npm run check                    # syntax, JSON and CSP checks (no dependencies)
npm test                         # API, MCP, LLM, SEO and Bazaar tests over an in-memory D1 shim
npm run db:migrate:local && npx wrangler dev --var ADMIN_TOKEN:dev-admin   # http://localhost:8787
```

Contracts: `cd contracts && forge test`. End-to-end against a real chain: `ANVIL_BIN=$(which anvil) npm test`.

## Rules

[AGENTS.md](AGENTS.md) lists the rules every change must keep (money in integer micros, the append-only
ledger, user text under `untrusted`, strict CSP, one operation table for OpenAPI and MCP). Read it first.

## Pull requests

- One change per pull request, with a test for every fixed bug.
- `npm run check` and `npm test` pass; `forge test` too if `contracts/` changed.
- A new public route goes in `src/api-spec.js` (`OPERATIONS`); a new page goes in both `src/seo/pages.js`
  and the `routes` table in `web/app.js`.
- Update the README, `docs/` and `AGENTS.md` when behaviour changes.
- Database changes are new files in `migrations/`; never edit an applied migration.
