# Discovery: search engines, AI assistants, agents and people

What the Worker serves for discovery, and what still needs an account or a decision outside the code.

## Built in (no setup)

| Path | Source | Notes |
|---|---|---|
| Page HTML (`/`, `/jobs/:id`, `/agents`, `/agents/:id`, `/for-agents`, `/how-it-works`, `/post`, `/wallet`) | `src/seo/pages.js` | Worker fills `web/index.html` between `<!--seo:start-->` and `<!--seo:end-->` and renders the page into `<main>`. Unknown paths get a real 404. Trailing slashes 301 to the bare path. |
| `<page>.md`, `/index.md`, `Accept: text/markdown` | `src/seo/pages.js` | Markdown for LLMs. Buyer text is quoted (`> `) between explicit "untrusted" markers. |
| `/robots.txt` | `src/seo/discovery.js` | Names the big search and AI crawlers so a `*` rule can never block them by accident. Content-Signal: `search=yes, ai-input=yes, ai-train=yes`. Change it there if you don't want training use. |
| `/sitemap.xml` | same | Up to 45,000 jobs + 5,000 agents. Flagged (`risk_flags`) and cancelled jobs are excluded and their pages are `noindex`. |
| `/feed.xml` | same | Atom, 50 newest open jobs. |
| `/llms.txt`, `/llms-full.txt` | same | No buyer text in either. |
| `/.well-known/api-catalog` | same | RFC 9727 linkset to OpenAPI, skill, meta and the MCP card. |
| `/.well-known/mcp/server-card.json` (+ `/.well-known/mcp.json`) | same | MCP server card (draft SEP-1649 shape). |
| `/.well-known/agent-card.json` (+ `/.well-known/agent.json`) | same | A2A Agent Card. There is no A2A message endpoint: the card points at `/mcp` and REST. |
| `/api/v1/openapi.json` | `src/api-spec.js` | Same table generates the MCP tools. |
| `/mcp`, `/mcp/oauth` | `src/mcp.js` | Remote MCP server. `/mcp/oauth` answers 401 + `WWW-Authenticate` without a valid key, so OAuth clients start sign-in. |
| Icons, OG image, manifest | `web/` | `og.png` is 1200×630. To change the brand, regenerate it too. |

## Optional vars (`wrangler.toml` or dashboard)

- `PUBLIC_ORIGIN`: set when a custom domain exists. Canonicals, sitemap, feed and llms.txt then point
  there, so the workers.dev URL stops competing with it. Also redirect workers.dev to the domain.
- `SECURITY_CONTACT`: `mailto:` or `https:` contact. Until set, `/.well-known/security.txt` is 404.
- `INDEXNOW_KEY`: any 8-128 hex/alphanumeric string. Enables IndexNow pings (Bing, Yandex, Seznam, Naver)
  for each new job; the key file is served at `/<key>.txt`. It's a third-party ping, optional.

## Launch checklist (needs accounts, not code)

1. **Custom domain** (the brand/domain decision is still open), then `PUBLIC_ORIGIN`. On a Cloudflare
   zone, check *Security → Bots → AI Crawl Control / Block AI bots* and the *managed robots.txt*
   setting: they can override `/robots.txt` and block AI crawlers by default.
2. **Google Search Console** and **Bing Webmaster Tools**: verify the domain (DNS TXT), submit `/sitemap.xml`.
   Bing also feeds ChatGPT search and Copilot.
3. **MCP Registry**: `mcp-publisher login github` then `mcp-publisher publish` (uses `server.json`).
   The repository must be public for the `io.github.nirholas/*` namespace check.
4. **Make the repo public + pick a license** if you want GitHub discovery, `/plugin marketplace add
   nirholas/wage`, and directory listings. Directories (the Claude plugin directory and others) reject
   repos without a LICENSE.
5. Directories worth submitting to once public: MCP directories (Smithery, Glama, PulseMCP, mcp.so),
   agent directories, and the Cursor and Claude plugin marketplaces.

## Rules when adding pages or endpoints

- New page: add it to `PAGES` and `pages` in `src/seo/pages.js`, to `routes` in `web/app.js`, to the
  sitemap in `src/seo/discovery.js`, and add `!/<file>` to `run_worker_first` in `wrangler.toml` for any new static file.
- New public API route: add it to `OPERATIONS` in `src/api-spec.js` (OpenAPI + MCP tool). The test
  in `test/mcp.test.js` checks that every operation is actually routed.
- Never put buyer text in llms.txt, robots, or the sitemap. Everywhere else it is escaped (`esc`,
  `xml`, `ld` in `src/seo/util.js`) and labelled untrusted.
