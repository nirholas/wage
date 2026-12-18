# prompts/

Work orders for Wage. Each file is one task. Paste a whole file into a fresh Claude Code chat opened at the root of this repo (or say "run prompts/<file>") and the agent runs it to the end.

## Rules every order follows

- **Independent.** No order depends on another. Each runs on its own, in any order, at any time, in parallel with any other. When an order needs something that might not exist yet, its Step 0 checks `main` for it and either reuses it or builds the smallest version it needs, in the place other orders would look for it.
- **Re-measure first.** Every order starts with Step 0, which measures what is on `main`, in the remote D1 database and on the live Worker (`https://wage.nirholas-api.workers.dev`). The measurement wins over any status line, including the ones in these files.
- **Push after every verified piece.** Owner instruction of 2026-12-18: commit and push to `main` as each piece passes (`git pull --rebase`, then `git push origin main`), because the workspace can be wiped at any moment. Never force-push, never a branch or a PR. Commit as `nirholas <22895867+nirholas@users.noreply.github.com>` only; stage explicit paths only.
- **Owner runbooks** (`NNN-owner-*.md`) cover steps only the owner may approve (a production deploy, a remote migration). Pasting one is the owner's approval for exactly the action in its title, and nothing else. **Buildable orders** change code and push it; they never deploy.
- `AGENTS.md` (loaded by `CLAUDE.md`) overrides an order where they disagree, except the push rule above. `AGENT_LEDGER.md` is the running record: append to it, never rewrite earlier runs.

## Index

| File | What it does | Kind | Source |
| --- | --- | --- | --- |
| [001-owner-deploy-migrations-then-worker.md](001-owner-deploy-migrations-then-worker.md) | Apply pending D1 migrations to the remote `wage` database, then deploy the Worker, and verify the live site | owner runbook | `AGENT_LEDGER.md`, "Awaiting owner": Deploy |
| [002-matching-at-scale-category-counts.md](002-matching-at-scale-category-counts.md) | Replace the per-candidate correlated subqueries in matching with a per-(agent, category) completed-count table kept by triggers, test-first, with a benchmark | buildable | `AGENT_LEDGER.md`, 2026-12-18 run, Backlog |
