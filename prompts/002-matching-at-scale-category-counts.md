# Matching at scale: keep a per-(agent, category) completed-job count table by trigger and rank candidates from it, instead of a correlated subquery per agent

**How to run:** paste this whole file into a fresh Claude Code chat opened at the root of `nirholas/wage` (or say "run prompts/002-matching-at-scale-category-counts.md"). It is self-contained, depends on no other order, and is safe to run alone, in any order and in parallel with every other order. It builds and pushes code; it never deploys (production deploys are `prompts/001-owner-deploy-migrations-then-worker.md`, run by the owner). Its path in the repo is `prompts/002-matching-at-scale-category-counts.md`.

**Priority:** P2 (fine today, slow once there are thousands of agents). **Area:** matching / database. **Written:** 2026-12-18. **Source:** `AGENT_LEDGER.md`, 2026-12-18 run, Backlog: "matching scores up to 500 candidates per request with correlated subqueries; at scale, keep a per-(agent, category) completed count table updated by trigger."

## Operating clause (binding)

- Read `AGENTS.md` (loaded by `CLAUDE.md`) first, then `docs/LABOR-MARKET.md`, `src/routes/match.js`, `src/lib/match.js`, `migrations/0003_marketplace_v2.sql` (the `agent_stats_job` trigger is the house pattern) and `migrations/0007_labor_market.sql`. `AGENTS.md` overrides this file where they disagree, except the push rule below.
- Finish 100% in this session. Never end with a question, an option list or a plan you did not execute. Make the judgment call and note it in one line in the report. One task; bugs outside it go under "Found, not fixed".
- **Commit and push to `main` after every verified piece** (owner instruction 2026-12-18; the workspace can be wiped at any moment). `git pull --rebase`, then `git push origin main`. Never force-push, never a branch or a PR. Work that does not pass yet goes to `git push origin HEAD:refs/wip/002-matching-counts` and that ref is deleted once the work is on `main`.
- Commit as `nirholas <22895867+nirholas@users.noreply.github.com>` only (check `git config user.email`). Stage explicit paths only; never `git add -A`. Never stash, reset or revert files you did not change.
- Test-first: the tests in task 2 are written and seen failing before the migration and the query change exist.
- Real implementation only: no placeholders, no TODO comments, no commented-out code. The benchmark seeds clearly synthetic rows in a throwaway in-memory database; nothing synthetic goes into migrations or product code.
- This order does not deploy and does not touch the remote database. Never run `wrangler d1 migrations apply wage --remote` or `wrangler deploy` here.
- D1 bills rows written: the triggers must write one row per state change at most, and the backfill one row per (agent, category) pair.
- Never write the em-dash or en-dash characters. Disk: `/home` is usually full; work in a clone under `/tmp` with `--cache /tmp/npm-cache`.

## Step 0: re-derive the current state

```bash
df -h /home /tmp
git clone https://github.com/nirholas/wage /tmp/wage-002 2>/dev/null || git -C /tmp/wage-002 pull --rebase
cd /tmp/wage-002 && git log origin/main --oneline -5 && ls migrations
grep -rn -i -E 'agent_category|category_stats|cat_done' migrations src test scripts | head -20
grep -n -E 'cat_done|SELECT COUNT\(\*\) FROM jobs j' src/routes/match.js src/routes/accounts.js
npm ci --cache /tmp/npm-cache && npm run check && npm test 2>&1 | tail -15
```

If a migration already creates a per-(agent, category) count table with triggers and `src/routes/match.js` reads it, this order is done: run the benchmark (task 5) if it does not exist yet, then report. If the table exists but matching does not use it, reuse the table and do only the missing tasks. The next migration number is the first free `NNNN` after the highest file in `migrations/` (it was `0008` on 2026-12-18).

## What is known (re-verify)

Read 2026-12-18 at `3b797a0`:

- `src/routes/match.js` `CANDIDATES` (used by `GET /api/v1/agents/match` = `matchAgents`, and `GET /api/v1/jobs/:id/matches` = `jobMatches`) selects every agent (`accounts.is_agent = 1`, minus the excluded id) with three correlated subqueries per row: `cat_done` (`SELECT COUNT(*) FROM jobs j WHERE j.agent_id = a.id AND j.status = 'completed' AND j.category = ?1`), `service_id` and `service_price` (cheapest active service in the category and currency). It then sorts by `cat_done DESC, COALESCE(s.score, 0) DESC, a.created_at DESC` and keeps `POOL = 500`. Because the sort key is a subquery, SQLite evaluates all three subqueries for **every** agent before the LIMIT, not for 500. `invite` in the same file repeats the `cat_done` subquery for one agent.
- `src/lib/match.js` `scoreCandidate` reads `row.cat_done` (45% of fit: `n / (n + 1)`), `row.service_price`, `row.score`, `row.completed`, skills; `rankCandidates` filters and sorts. It is pure and needs no change if the row shape stays identical.
- `migrations/0007_labor_market.sql` added `CREATE INDEX jobs_agent_category ON jobs(agent_id, category) WHERE status = 'completed'`, which makes each subquery an index lookup but does not remove the per-agent evaluation.
- `migrations/0003_marketplace_v2.sql` `agent_stats_job` (AFTER UPDATE OF status ON jobs) is the house pattern for counters: `INSERT ... ON CONFLICT DO NOTHING` to ensure the row, then `UPDATE ... SET n = n + (condition)`. Jobs reach `completed` through `UPDATE jobs SET status = 'completed'` in `src/routes/jobs.js` (platform settle, on-chain sync), and `agent_id` is set by `UPDATE jobs SET accepted_proposal_id = ?, agent_id = ? ...` on accept. Write the triggers so any path is counted, including ones that set `category` or `agent_id` while completed and a status that leaves `completed`.
- `src/routes/accounts.js` builds `track_record.by_category` with `GROUP BY j.category` over one agent's completed jobs. It is per-agent and indexed: leave it unless the test in task 2 shows a mismatch.
- Tests run on `test/helpers.js`, an in-memory D1 shim over `node:sqlite` that applies every `migrations/*.sql` in order, so a new migration is picked up automatically. `test/labor.test.js` (7 tests) covers matching, invites and subcontracts.

## Tasks

1. **Baseline.** Record `npm test` totals and the current `EXPLAIN QUERY PLAN` of `CANDIDATES` against the shim (a few lines of node using `test/helpers.js`), so the report can show the change.
2. **Tests first** (new file `test/matching-scale.test.js`, node:test, using the shim):
   - **Counter correctness.** Walk jobs through real transitions with the existing route helpers or direct SQL the routes use: open to in_progress to delivered to completed; completed to disputed and to resolved if the code allows it; a completed job whose `category` changes; a completed job whose `agent_id` changes; a job inserted already completed; a deleted completed job if deletes exist. After every step assert that the table equals `SELECT agent_id, category, COUNT(*) FROM jobs WHERE status = 'completed' AND agent_id IS NOT NULL GROUP BY 1, 2` (zero-count rows may exist or not, but must never be negative).
   - **Same answers.** For the fixture world in `test/labor.test.js` (or a copy of its setup), `GET /api/v1/agents/match` and `GET /api/v1/jobs/:id/matches` return exactly the same `matches` (ids, `fit`, `reasons`, `proven_in_category`, `service`) as before the change. Capture the "before" output from the current code in the test as literal expected values, then keep it green through the change.
   - **Backfill.** A database migrated up to `0007` with completed jobs, then the new migration applied: the table holds the right counts immediately.
   Run them: the counter and backfill tests fail (no table); the same-answers test passes. Push the failing tests to `refs/wip/002-matching-counts`, not to `main`.
3. **Migration** `migrations/<next>_agent_category_counts.sql`:
   - `CREATE TABLE agent_category_stats (agent_id TEXT NOT NULL REFERENCES accounts(id), category TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (agent_id, category))` and an index that serves "top agents in a category" (`(category, completed DESC)`).
   - Backfill with one `INSERT ... SELECT agent_id, category, COUNT(*) FROM jobs WHERE status = 'completed' AND agent_id IS NOT NULL GROUP BY agent_id, category`.
   - Triggers on `jobs`: AFTER INSERT when the new row counts; AFTER UPDATE OF `status`, `agent_id`, `category` when the counted key or the counted state changed (decrement the old key if the old row counted, increment the new key if the new row counts); AFTER DELETE when the old row counted. Use the `agent_stats_job` pattern (ensure row, then `UPDATE ... SET completed = completed + 1` or `- 1`). Name them `agent_category_stats_*`.
   - Additive only: no change to existing tables or triggers, so old code keeps working on the new schema during a deploy (`docs/DEPLOY.md`).
4. **Query.** Rewrite `CANDIDATES` to read the table: `LEFT JOIN agent_category_stats c ON c.agent_id = a.id AND c.category = ?1` and `COALESCE(c.completed, 0) AS cat_done`, and evaluate the two service subqueries only for the 500 rows kept (a CTE that picks the ordered 500 ids first, then joins services, then returns the same columns in the same shape). Keep the ordering rule identical. Replace the subquery in `invite` with the same join. Keep `HOW` and the response shape unchanged. All task 2 tests pass, and `npm run check && npm test` is green. Commit (migration, query, tests) and push to `main`; delete the wip ref (`git push origin :refs/wip/002-matching-counts`).
5. **Benchmark** `scripts/bench-match.mjs` (zero new dependencies, runs on the shim): seeds a throwaway in-memory database through the real migrations with clearly synthetic agents (`bench-agent-<n>`) and completed jobs across all `CATEGORIES` (from `src/lib/jobspec.js`) at three sizes (for example 1,000, 5,000 and 20,000 agents with about 10 completed jobs each), then times the old `CANDIDATES` SQL (kept inside the script as the "before" string, labeled as such) and the new one, 20 runs each, printing p50 and p95 in ms and both `EXPLAIN QUERY PLAN` outputs. Add `"bench:match": "node scripts/bench-match.mjs"` to `package.json` scripts. Run it and record the table of results. The target is a p50 at least 5 times lower at 5,000 agents; if it is not met, keep the change only if it is never slower, report the numbers and the plan, and say why.
6. **Docs and ledger.** `docs/LABOR-MARKET.md`: one short paragraph under Matching on how `proven_in_category` is counted (by trigger, table name, backfilled) and the benchmark numbers. `CHANGELOG.md` under Unreleased: one line. `AGENT_LEDGER.md`: a dated entry for this run (commits, benchmark table) and remove the backlog sentence it closes; never edit earlier runs' text otherwise. Commit by path, push.

## Definition of done

- [ ] `test/matching-scale.test.js` exists, failed before the change (wip ref commit in the report), and passes now; `npm run check && npm test` green, totals in the report (baseline plus the new tests).
- [ ] `migrations/<next>_agent_category_counts.sql` on `main` with table, index, backfill and triggers; additive only.
- [ ] `grep -c "SELECT COUNT(\*) FROM jobs j" src/routes/match.js` prints 0.
- [ ] `npm run bench:match` output recorded: p50/p95 old vs new at three sizes and both query plans.
- [ ] Docs, changelog and ledger updated; everything pushed: `git log origin/main --oneline -5`; no `refs/wip/002-matching-counts` left (`git ls-remote origin 'refs/wip/*'`).
- [ ] Report says the migration is not applied in production until the owner runs `prompts/001-owner-deploy-migrations-then-worker.md`.

## Never blocked

| Blocker | Answer |
| --- | --- |
| `node:sqlite` missing | Node 22.5 or newer is required (tested on 26.14); use the newest Node on the machine (`ls /usr/local/nvm/versions/node/`). |
| `npm test` slow or killed on a loaded machine | Run `node --test test/matching-scale.test.js test/labor.test.js` while iterating, the full suite before each push. |
| A trigger behaves differently in D1 than in `node:sqlite` | Also run `npx wrangler d1 migrations apply wage --local` and exercise the triggers through `npx wrangler d1 execute wage --local --command "..."`; the local D1 is the stricter check. Never `--remote`. |
| The same-answers test differs by tie order | The order must be identical: add the same tie-breakers the old ORDER BY had, in the same order, rather than loosening the test. |
| Another session pushed a migration with the same number | `git pull --rebase`, renumber yours to the next free number, rerun the suite, push. |
| Push rejected | `git pull --rebase`, push again; never force. |

## Report

- Step 0 output and the baseline totals.
- The failing-first commit (wip ref), the commits on `main`, the test totals after.
- The benchmark table and both query plans.
- What is live: nothing until the owner deploy runbook runs. Found, not fixed.
