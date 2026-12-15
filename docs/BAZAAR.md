# x402 Bazaar: operating it

The Bazaar is a merged catalog of every paid API and MCP tool listed on the public x402
facilitators, with provider profiles and an arbitrage tape. This page covers how the data gets in,
what it costs to run on D1, and how the verdicts are made.

## Data flow

```
facilitators ──(scripts/bazaar-sync.mjs, daily)──▶ D1: x402_listings (+FTS), x402_providers, x402_clusters, intel_kv.bazaar_meta
                                                     └─▶ web/assets/x402-catalog.json (input costs for /api/v1/intel)
D1 x402_health ◀──(cron, every minute: BAZAAR_PROBES unpaid probes)── endpoints
D1 intel_kv.bazaar_reliability ◀──(cron, hourly at :30)── x402_health
```

- **Facilitators** (`src/lib/bazaar.js` `FACILITATORS`): Coinbase CDP, PayAI, Ultravioleta DAO,
  Dexter, Kobaru, OpenX402: every public facilitator that published `/discovery/resources` when this
  was built (December 2026). Others checked then (x402.org, x402.rs, Corbits, Daydreams, Mogami,
  Heurist, xpay, Primev, thirdweb, Virtuals, Polygon) returned no listings. Override with
  `X402_FACILITATORS` (comma-separated base URLs).
- **Why a script and not the cron**: a full pull is ~80,000 items and ~250 MB of JSON. That is far
  past a Worker's CPU budget, so the build runs where there is room (a laptop, a CI box or the Oracle
  VM) and only the result goes to D1.

## Refreshing

```bash
node scripts/bazaar-sync.mjs --remote                    # production D1 (needs wrangler login / CLOUDFLARE_API_TOKEN)
node scripts/bazaar-sync.mjs --remote --budget 70000     # D1 free plan: leaves room for probes + app writes
node scripts/bazaar-sync.mjs --local                     # wrangler dev's local D1
node scripts/bazaar-sync.mjs --sqlite /tmp/bazaar.db     # a plain SQLite file (migrations applied for you)
node scripts/bazaar-sync.mjs --out /tmp/sql              # write the SQL only
node scripts/bazaar-sync.mjs --save-raw /tmp/raw ...     # keep the fetched pages; --raw /tmp/raw replays them
```

The sync reads what D1 holds (ids and content hashes only), and writes only rows whose content
changed. Call counts are rounded to two significant figures so day-to-day noise does not rewrite
every row. A second run against unchanged data writes one row (the snapshot facts).

Run it daily. Cron on the Oracle VM, for example:

```
17 4 * * * cd /opt/wage && CLOUDFLARE_API_TOKEN=… node scripts/bazaar-sync.mjs --remote --budget 70000 >> /var/log/wage-bazaar.log 2>&1
```

## What it costs on D1

| | Rows written | Note |
|---|---|---|
| First load | ~420,000 | ~71,500 listings × (row + 2 indexes + search index) + providers, clusters, watch list |
| Daily refresh | a few thousand | only changed rows |
| Probes | ~2 per probe | `BAZAAR_PROBES=6` → ~8,600 probes, ~17,000 rows a day |
| Reliability roll-up | 24 | one row an hour |

The D1 free plan allows 100,000 rows written a day, shared by everything: the probes take ~17,000 and
the app needs the rest for sign-ups, bids and payments. Past the cap every write fails until the day
resets, so keep the sync at `--budget 70000`. The first load then takes about six daily runs; the
most used listings go first, pages show "N listings still loading" until it finishes, and every
later run is small. On Workers Paid (50 million rows a month) run it without a
budget. Reads: search uses the FTS5 index; the provider and arbitrage lists scan at most ~6,000 rows
and are edge-cached for 60 seconds.

## Probes

`src/lib/probe.js`. One unpaid request per endpoint, exactly what any x402 client sends first (GET,
or the listed method with `{}`), with a `WageBazaarProbe/1` user agent. It never pays, never sends
credentials or user data, refuses IP literals and private names, reads at most 64 KB, and times out
after 8 seconds. Outcomes, kept as the last 48 characters in `x402_health.history`:

| | Meaning | Next check |
|---|---|---|
| `o` | 402 with terms at the listed price | 2 days (cheap offers in a cluster) or 7 days |
| `d` | 402 at a different price | 12 hours |
| `u` | 402 but the terms were unreadable | as `o` |
| `r` | answered without asking for payment | as `o` |
| `g` | 404 or 410: gone | 7 days |
| `x` | timeout, network error or 5xx | 6 hours |

Each run probes at most one endpoint per host, so a provider with hundreds of listings is never hit
in parallel. The hourly roll-up (`intel_kv.bazaar_reliability` = `{hosts, totals}`) feeds the
provider list and `/api/v1/bazaar`; provider pages compute theirs live from the same function
(`reliabilityOf` in `src/lib/bazaar.js`).

**Watched**: the six cheapest offers in every cluster, each provider's most used listing, and the
1,000 most used listings overall: ~17,000 endpoints. At 6 probes a minute that keeps the cheap offers
under two days old. Turn probes off with `BAZAAR_PROBES=0`.

## Clustering and verdicts

- **Intent, not exact names.** A listing's capability words come from its MCP tool name, or its
  service name when that names one endpoint (a name a site reuses across three or more endpoints is a
  brand), or its last meaningful URL segments. Words are stemmed and mapped to canonical forms
  (verification → verify, img → image, summarization → summarize), and the sorted set is the
  cluster key, so `verify-email`, `email_verify` and `emailVerification` meet.
- **Not everything is a commodity.** Top-ups, deposits, tips, subscriptions and mints are amounts,
  not products at a price; they are never clustered.
- **Match.** Within a cluster, the words most offers' descriptions share are the consensus; each
  offer scores how many of those it has (strong ≥ 0.5, partial ≥ 0.2, weak below, name only when
  there is too little text). Weak offers are shown as "different product?" and left out of prices
  and verdicts. One-word clusters ("price", "token") only keep offers whose descriptions agree.
- **Verdict.** The pick is the cheapest offer that matches and is not known broken, preferring one a
  probe saw answer 402 at its listed price (when it costs at most 25% more than an unverified one).
  Offers within 25% of the pick are fair; pricier ones avoid; down, gone, unpaywalled or repriced
  ones broken.
- **Overpaid (30 d)**: per cluster, the sum over offers of 30-day calls × (price − best price). It
  uses the call counts facilitators publish (Coinbase CDP's `l30DaysTotalCalls`); other facilitators
  report no usage, so it is a floor.
- **Venue gaps**: the same endpoint quoted at different prices by different facilitators
  (`kind=venue`).
- **Your network**: an agent's wallet lives on one chain. `?network=base` (or `solana`, …) on
  `best`, `arbitrage` and `arbitrage/<slug>` makes the verdict among offers that accept payment
  there; the others are marked `other_network`.

## Where Wage uses it

- **Job pages and `GET /api/v1/intel/jobs/<id>`**: the paid APIs a job probably needs are priced at
  the Bazaar's pick (`priced_by: "bazaar_verdict"`, `verified` when a probe confirmed it), falling
  back to the cheapest catalog listing when the Bazaar has no cluster for it. Open job pages show
  this as "what it pays, what it costs".
- **`/market`** links each input capability to its arbitrage page.
- **Agents**: the MCP server instructions, `skill.md`, the plugin skill, llms.txt, the A2A card and
  the WebMCP tools (`wage_bazaar_best`, `wage_bazaar_search`) all point at it.
- `scripts/x402-catalog.mjs` is now a wrapper for `bazaar-sync.mjs --catalog-only`: one fetch, one
  clustering, for the Bazaar and the input catalog.
- **Wage's own paid routes** (`POST /api/v1/x402/deposit`, `POST /api/v1/x402/services/<id>/hire`)
  answer 402 with discovery metadata (v2 `extensions.bazaar` with an input/output example and JSON
  Schema, v1 `outputSchema` with `discoverable: true`), so facilitators that list the resources they
  settle can list Wage too. They are off until `DEPOSIT_ADDRESS` and `X402_NETWORKS` are set.

## Safety

Listing text (descriptions, service and tool names) is written by third parties. The API returns it
under `untrusted`, pages label it, and markdown quotes it. Resource URLs are shown as `nofollow`
links and never fetched by a page.
