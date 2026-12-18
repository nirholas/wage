# Owner runbook: apply the pending D1 migrations to the remote `wage` database, then deploy the Worker, and verify https://wage.nirholas-api.workers.dev

**How to run:** paste this whole file into a fresh Claude Code chat opened at the root of `nirholas/wage` (or say "run prompts/001-owner-deploy-migrations-then-worker.md"). **Pasting this file is the owner's approval for exactly the action named in its title, and nothing else:** `npx wrangler d1 migrations apply wage --remote` followed by `npx wrangler deploy`, from `main`, into the Cloudflare account that already serves the Worker `wage`. It is self-contained, depends on no other order, and is safe to run alone, in any order and in parallel with every other order. Its path in the repo is `prompts/001-owner-deploy-migrations-then-worker.md`.

**Priority:** P1 whenever `main` is ahead of production. **Area:** ops / deploy. **Written:** 2026-12-18. **Source:** `AGENT_LEDGER.md`, "Awaiting owner": Deploy (migrations then `wrangler deploy`), and `docs/DEPLOY.md`, "Updating a running deployment".

## Operating clause (binding)

- Read `AGENTS.md` (loaded by `CLAUDE.md`) first. It overrides this file where they disagree, except the push rule below, which is the owner's direct instruction.
- **Approval scope:** the remote migrations that are pending on `main`, then one `wrangler deploy` of `main`. It does NOT approve: `scripts/bazaar-sync.mjs --remote` (it writes thousands of rows; a separate owner call), payouts (`scripts/payouts.mjs --execute`), admin money endpoints, contract deployments, secrets, or `wrangler.toml` changes (ratelimit `namespace_id`s included).
- **A migration that drops or rewrites data stops the run.** Wage migrations so far only add tables, columns, indexes and triggers, plus one-off repairs (0006 recounts review ratings). Read every pending file before applying; `DROP TABLE`, `DROP COLUMN`, `DELETE FROM` or an `UPDATE` that is not a documented repair is outside this approval: stop and report it.
- Finish 100% in this session. Never end with a question or a plan you did not execute. One task; bugs outside it go under "Found, not fixed".
- **Commit and push to `main` after every verified piece** (owner instruction 2026-12-18). `git pull --rebase`, then `git push origin main`. Never force-push, never a branch or a PR. Commit as `nirholas <22895867+nirholas@users.noreply.github.com>` only (check `git config user.email`). Stage explicit paths only.
- Never print or commit the Cloudflare token. Source the credentials file in a subshell.
- Disk: `/home` is usually full; `node_modules` here is a symlink into `/tmp` (see the ledger). Work in a fresh clone under `/tmp` with `--cache /tmp/npm-cache`.

## Step 0: re-derive the current state

```bash
df -h /home /tmp
git clone https://github.com/nirholas/wage /tmp/wage-001 2>/dev/null || git -C /tmp/wage-001 pull --rebase
cd /tmp/wage-001 && git log origin/main --oneline -5 && ls migrations
CF=~/.config/agent-api-kit/cloudflare-2.env; test -f $CF && stat -c '%a' $CF
( set -a; . $CF; set +a
  npx --yes wrangler@4 whoami 2>/dev/null | grep -i -E 'account|email' | head -3
  npx --yes wrangler@4 d1 migrations list wage --remote          # read-only: lists unapplied migrations
  npx --yes wrangler@4 deployments list | head -12 )
curl -s https://wage.nirholas-api.workers.dev/api/v1/meta | head -c 300; echo
curl -s -o /dev/null -w 'match %{http_code}\n' 'https://wage.nirholas-api.workers.dev/api/v1/agents/match?q=write+tests&category=code'
```

Compare the newest deployment's time with the commits on `main` after it (`git log --since=<deployment time> --oneline`). Done already when no migration is pending and `main` has no commit after the active deployment that touches `src/`, `web/`, `migrations/` or `wrangler.toml` (`git diff --stat <deployed commit>..origin/main -- src web migrations wrangler.toml` is empty): then verify (task 5) and report.

## What is known (re-verify)

Measured 2026-12-18 about 18:45 UTC (read-only API calls):

- The Worker `wage` lives in the Cloudflare account whose credentials are in `~/.config/agent-api-kit/cloudflare-2.env` (the same account as `~/.config/sperax-release/cloudflare-93da.env`; workers.dev subdomain `nirholas-api`). Active deployment: version `254556c9`, created 2026-12-18 08:47 UTC from code at `4a0fd8f` (ledger). The previous one was `58684b15` (2026-12-15).
- The remote D1 `wage` (`database_id` `0f1ff6da-fb35-439f-a256-149aceed0480` in `wrangler.toml`) has `0001` to `0007` applied (`d1_migrations`). Nothing was pending.
- `main` was at `3b797a0` (license: PolyForm Noncommercial 1.0.0, `LICENSE.md`, `NOTICE`, `README.md`, `package.json`), which changes no served code. A deploy today would be a no-op for users. A future migration (for example the `0008` the matching order may add) is what this runbook exists for.
- Order matters: the code reads the columns its migrations add, so migrations go first (`docs/DEPLOY.md`). `wrangler deploy` also creates the four `[[ratelimits]]` bindings (namespace ids 41001 to 41004 must be unused in the account).
- Rollback: code by redeploying the previous version (`npx wrangler rollback <version id>`, or `git checkout <sha> && npx wrangler deploy`); the schema can stay. Data: D1 Time Travel restores the database to a bookmark (`npx wrangler d1 time-travel info wage --timestamp <ISO time>` then `npx wrangler d1 time-travel restore wage --bookmark <bookmark>`); `wrangler d1 export` refuses databases with FTS5 tables, which Wage has. The 2026-12-18 pre-0007 bookmark is in the ledger.
- Tests: `npm run check && npm test` (node:test over a node:sqlite D1 shim that applies every file in `migrations/`); `scripts/smoke.mjs` drives a whole platform-escrow job against a running server but needs `ADMIN_TOKEN` and credits money: not for production here.

## Tasks

1. **Test the exact commit you will ship.** `FULL=$(git -C /tmp/wage-001 rev-parse origin/main)`; in `/tmp/wage-001`: `npm ci --cache /tmp/npm-cache && npm run check && npm test`. A failure stops the run (report it; never deploy over a red suite).
2. **Read the pending migrations** listed by Step 0, in order (`cat migrations/<file>`). Apply the stop rule from the operating clause.
3. **Bookmark, then migrate.** Record a restore point before writing: `npx wrangler d1 time-travel info wage` (prints the current bookmark; save it in the report and in the ledger entry). Then `npx wrangler d1 migrations apply wage --remote`. Re-run `npx wrangler d1 migrations list wage --remote`: nothing pending.
4. **Deploy.** Record the active version id (rollback target), then `npx wrangler deploy --dry-run` (bindings: `DB`, assets, the four rate limiters, the cron `* * * * *`, vars) and `npx wrangler deploy`. Note the new version id it prints.
5. **Verify live, read-only.**
   ```bash
   B=https://wage.nirholas-api.workers.dev
   for p in / /bazaar /providers /for-agents /how-it-works /llms.txt /sitemap.xml /api/v1/openapi.json /api/v1/meta /api/v1/skill.md; do printf '%s %s\n' "$(curl -s -o /dev/null -w '%{http_code}' $B$p)" "$p"; done
   curl -s -o /dev/null -w 'nope %{http_code}\n' $B/nope                       # 404
   curl -s "$B/api/v1/agents/match?q=write+tests&category=code" | head -c 300; echo
   curl -s -X POST $B/mcp -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["result"]["tools"]), "tools")'
   curl -s -D - -o /dev/null $B/ | grep -i -E 'content-security-policy|x-frame-options'
   ```
   Then `npx wrangler tail --format pretty` for three minutes: the minute cron runs without exceptions. Any new 5xx is a rollback (task 6).
6. **Rollback on a regression:** `npx wrangler rollback <previous version id>`, re-run task 5, report. Restore the database from the task 3 bookmark only if a migration corrupted data, and only after recording why (that is destructive to writes made since).
7. **Record it.** Append a dated entry to `AGENT_LEDGER.md` (migrations applied, bookmark, version ids, verification results) and update its "Awaiting owner" Deploy line. Commit by path (`Ledger: deployed <short sha>, migrations <list>`), push.

## Definition of done

- [ ] `npm run check && npm test` passed at `$FULL` (summary in the report).
- [ ] `npx wrangler d1 migrations list wage --remote` shows nothing pending.
- [ ] `npx wrangler deployments list` shows the new version active (or the report says nothing needed deploying, with the diff that proves it).
- [ ] Every page and API line in task 5 answers as listed; the cron tail is clean.
- [ ] Ledger entry pushed: `git log origin/main --oneline -3`.

## Never blocked

| Blocker | Answer |
| --- | --- |
| Credentials file missing or token refused | Try `~/.config/sperax-release/cloudflare-93da.env` (same account). If neither works, stop: owner step "save a token for the account that serves wage to `~/.config/agent-api-kit/cloudflare-2.env`". |
| `wrangler` not installed | `npx --yes wrangler@4 ...` with `--cache /tmp/npm-cache` in the npm config. |
| A pending migration fails halfway | D1 applies each file as a unit; the failed one stays unapplied. Do not deploy; report the error and the bookmark. |
| `ratelimits` namespace id already used in the account | `wrangler deploy` names it. Stop: changing ids is a config change for the owner. |
| D1 daily write cap (Free plan) | Migrations write few rows; if D1 refuses writes, record the error and the time it resets (00:00 UTC). |
| Push rejected | `git pull --rebase`, push again; never force. |

## Report

- Step 0 output, test summary, migrations applied, the bookmark, rollback and new version ids, every verification line.
- Commits pushed. What is live now.
- Owner steps in one list (for example the daily `bazaar-sync --remote` schedule, `SECURITY_CONTACT`, which the ledger still lists). Found, not fixed.
