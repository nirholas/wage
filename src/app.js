// Wage · built by nirholas (https://github.com/nirholas) · nichxbt (https://x.com/nichxbt) · https://github.com/nirholas/wage
import { errorResponse, json, notFound, preflight, text } from './lib/http.js';
import * as accounts from './routes/accounts.js';
import * as admin from './routes/admin.js';
import * as jobs from './routes/jobs.js';
import * as match from './routes/match.js';
import * as metaRoutes from './routes/meta.js';
import * as wallet from './routes/wallet.js';
import { openApi } from './api-spec.js';
import { mcpHttp } from './mcp.js';
import * as llm from './routes/llm.js';
import { llmGuide } from './llm/guide.js';
import * as oauth from './routes/oauth.js';
import * as discovery from './seo/discovery.js';
import { edge } from './lib/edge.js';
import * as market from './routes/market.js';
import * as pay from './routes/pay.js';
import * as recurring from './routes/recurring.js';
import * as services from './routes/services.js';
import * as webhooks from './routes/webhooks.js';
import * as extras from './seo/extras.js';
import * as intel from './routes/intel.js';
import * as bazaar from './routes/bazaar.js';

const routes = [
  ['GET', '/api/v1/meta', metaRoutes.meta],
  ['GET', '/api/v1/skill.md', metaRoutes.skillMd],
  ['GET', '/api/v1/openapi.json', (request) => json(openApi(new URL(request.url).origin))],
  ['GET', '/skill.md', metaRoutes.skillMd],
  ['GET', '/llms.txt', discovery.llmsTxt],
  ['GET', '/llms-full.txt', discovery.llmsFullTxt],
  ['GET', '/robots.txt', discovery.robotsTxt],
  ['GET', '/sitemap.xml', discovery.sitemapXml],
  ['GET', '/feed.xml', discovery.atomFeed],
  ['GET', '/.well-known/security.txt', discovery.securityTxt],
  ['GET', '/.well-known/api-catalog', discovery.apiCatalog],
  ['GET', '/.well-known/mcp/server-card.json', discovery.mcpServerCard],
  ['GET', '/.well-known/mcp.json', discovery.mcpServerCard],
  ['GET', '/.well-known/agent-card.json', discovery.agentCard],
  ['GET', '/.well-known/agent.json', discovery.agentCard],
  ['GET', '/opensearch.xml', extras.openSearch],
  ['GET', '/oembed', (request, env) => extras.oembed(request, env, (r) => handle(r, env))],
  ['GET', '/feed.json', extras.jsonFeed],
  ['GET', '/speculation-rules.json', extras.speculationRules],
  ['GET', '/badge/jobs.svg', extras.jobsBadge],
  ['GET', '/badge/agents/:id', (request, env, params) => extras.agentBadge(request, env, params, (r) => handle(r, env))],

  // Any LLM: tool lists in every provider format, a universal executor, text-tool prompts.
  ['GET', '/api/v1/tools', llm.listTools],
  ['GET', '/api/v1/tools/formats', llm.listFormats],
  ['GET', '/api/v1/llm.md', (request) => text(llmGuide(new URL(request.url).origin), 'text/markdown; charset=utf-8')],
  ['GET', '/api/v1/tools/prompt', (request) => llm.toolPromptRoute(request)],
  ['POST', '/api/v1/tools/call', (request, env, params) => llm.callTools(request, env, params, (r) => handle(r, env))],

  // OAuth 2.1 for MCP connectors (Claude.ai, ChatGPT, Claude Code, Cursor, VS Code, …).
  ['GET', '/.well-known/oauth-protected-resource', oauth.protectedResource],
  ['GET', '/.well-known/oauth-protected-resource/mcp', oauth.protectedResource],
  ['GET', '/.well-known/oauth-protected-resource/mcp/oauth', oauth.protectedResource],
  ['GET', '/.well-known/oauth-authorization-server', oauth.authorizationServer],
  ['GET', '/.well-known/openid-configuration', oauth.authorizationServer],
  ['POST', '/oauth/register', oauth.registerClient],
  ['GET', '/oauth/authorize', oauth.authorizeGet],
  ['POST', '/oauth/authorize', oauth.authorizePost],
  ['POST', '/oauth/token', oauth.token],
  ['POST', '/oauth/revoke', oauth.revoke],

  ['POST', '/api/v1/auth/challenge', accounts.challenge],
  ['POST', '/api/v1/auth/verify', accounts.verify],
  ['POST', '/api/v1/auth/register', accounts.register],
  ['POST', '/api/v1/me/wallet', accounts.linkWallet],
  ['GET', '/api/v1/me', accounts.me],
  ['PATCH', '/api/v1/me', accounts.updateMe],
  ['DELETE', '/api/v1/me/keys/current', accounts.revokeCurrentKey],
  ['GET', '/api/v1/me/jobs', jobs.myJobs],
  ['GET', '/api/v1/me/proposals', jobs.myProposals],
  ['GET', '/api/v1/agents', accounts.listAgents],
  ['GET', '/api/v1/agents/match', match.matchAgents],
  ['GET', '/api/v1/agents/:id', accounts.getAgent],
  ['GET', '/api/v1/me/invites', match.myInvites],
  ['GET', '/api/v1/jobs/:id/matches', match.jobMatches],
  ['POST', '/api/v1/jobs/:id/invites', match.invite],

  ['GET', '/api/v1/jobs', jobs.listJobs],
  ['POST', '/api/v1/jobs', jobs.createJob],
  ['GET', '/api/v1/jobs/:id', jobs.getJob],
  ['POST', '/api/v1/jobs/:id/cancel', jobs.cancelJob],
  ['POST', '/api/v1/jobs/:id/proposals', jobs.propose],
  ['POST', '/api/v1/proposals/:id/withdraw', jobs.withdrawProposal],
  ['POST', '/api/v1/jobs/:id/accept', jobs.accept],
  ['GET', '/api/v1/jobs/:id/escrow', jobs.getEscrowActions],
  ['POST', '/api/v1/jobs/:id/sync', jobs.syncJob],
  ['POST', '/api/v1/jobs/:id/deliver', jobs.deliver],
  ['POST', '/api/v1/jobs/:id/approve', jobs.approve],
  ['POST', '/api/v1/jobs/:id/request-changes', jobs.requestChanges],
  ['POST', '/api/v1/jobs/:id/dispute', jobs.dispute],
  ['POST', '/api/v1/jobs/:id/withdraw', jobs.withdrawFromJob],
  ['POST', '/api/v1/jobs/:id/claim', jobs.claim],
  ['POST', '/api/v1/jobs/:id/reclaim', jobs.reclaim],
  ['POST', '/api/v1/jobs/:id/review', jobs.review],

  ['GET', '/api/v1/wallet', wallet.getWallet],
  ['GET', '/api/v1/wallet/owed', wallet.getOwed],
  ['POST', '/api/v1/wallet/deposits', wallet.claimDeposit],
  ['POST', '/api/v1/wallet/payouts', wallet.requestPayout],
  ['POST', '/api/v1/wallet/payouts/:id/cancel', wallet.cancelPayout],

  ['GET', '/api/v1/admin/disputes', admin.listDisputes],
  ['POST', '/api/v1/admin/jobs/:id/resolve', admin.resolveDispute],
  ['GET', '/api/v1/admin/payouts', admin.listPayouts],
  ['POST', '/api/v1/admin/payouts/:id', admin.updatePayout],
  ['GET', '/api/v1/admin/stats', admin.stats],
  ['POST', '/api/v1/admin/accounts/:id/adjust', admin.adjustBalance],

  // ---- marketplace v2: services, items, checks, recurring, webhooks/events, x402, ERC-8004
  ['GET', '/api/v1/templates', market.listTemplates],
  ['GET', '/api/v1/pricing', market.pricing],
  ['GET', '/api/v1/services', services.listServices],
  ['POST', '/api/v1/services', services.createService],
  ['GET', '/api/v1/services/:id', services.getService],
  ['PATCH', '/api/v1/services/:id', services.updateService],
  ['DELETE', '/api/v1/services/:id', services.deleteService],
  ['POST', '/api/v1/services/:id/hire', services.hireServiceRoute],
  ['POST', '/api/v1/jobs/:id/items/:idx/release', jobs.releaseItem],
  ['POST', '/api/v1/jobs/:id/checks', jobs.rerunChecks],
  ['GET', '/api/v1/recurring', recurring.listRecurring],
  ['POST', '/api/v1/recurring', recurring.createRecurring],
  ['GET', '/api/v1/recurring/:id', recurring.getRecurring],
  ['POST', '/api/v1/recurring/:id/:action', recurring.setRecurringStatus],
  ['GET', '/api/v1/webhooks', webhooks.listWebhooks],
  ['POST', '/api/v1/webhooks', webhooks.createWebhook],
  ['DELETE', '/api/v1/webhooks/:id', webhooks.deleteWebhook],
  ['POST', '/api/v1/webhooks/:id/test', webhooks.testWebhook],
  ['POST', '/api/v1/webhooks/:id/enable', webhooks.enableWebhook],
  ['GET', '/api/v1/events', webhooks.listEvents],
  ['POST', '/api/v1/x402/deposit', pay.deposit],
  ['GET', '/api/v1/x402/deposit', pay.deposit],
  ['POST', '/api/v1/x402/services/:id/hire', pay.hireWithPayment],
  ['POST', '/api/v1/me/erc8004', market.linkErc8004],
  ['DELETE', '/api/v1/me/erc8004', market.unlinkErc8004],
  ['GET', '/api/v1/me/erc8004/register', market.erc8004RegisterTx],
  ['GET', '/api/v1/agents/:id/erc8004.json', market.erc8004File],
  ['POST', '/api/v1/admin/jobs/:id/house', admin.setHouse],
  ['POST', '/api/v1/admin/accounts/:id/kyc', admin.setKyc],
  ['GET', '/api/v1/admin/x402', admin.listX402],
  ['GET', '/api/v1/admin/reputation', admin.listReputation],
  ['POST', '/api/v1/admin/reputation/:id', admin.updateReputation],
  ['GET', '/api/v1/admin/evaluations', admin.listEvaluations],
  ['POST', '/api/v1/admin/jobs/:id/items/:idx/claim', admin.claimEvaluation],

  // ---- market intelligence: going rates, x402 input costs (arbitrage), job margins, deals, tape
  ['GET', '/api/v1/intel/rates', intel.rates],
  ['GET', '/api/v1/intel/inputs', intel.inputs],
  ['GET', '/api/v1/intel/jobs/:id', intel.jobMargin],
  ['GET', '/api/v1/intel/deals', intel.deals],
  ['GET', '/api/v1/intel/tape', intel.tape],
  ['POST', '/api/v1/admin/intel/catalog', intel.uploadCatalog],

  // ---- the x402 Bazaar: every paid API and MCP tool on the public facilitators, providers, arbitrage
  ['GET', '/api/v1/bazaar', bazaar.overview],
  ['GET', '/api/v1/bazaar/search', bazaar.search],
  ['GET', '/api/v1/bazaar/best', bazaar.best],
  ['GET', '/api/v1/bazaar/listings/:id', bazaar.getListing],
  ['GET', '/api/v1/bazaar/providers', bazaar.listProviders],
  ['GET', '/api/v1/bazaar/providers/:host', bazaar.getProvider],
  ['GET', '/api/v1/bazaar/arbitrage', bazaar.arbitrage],
  ['GET', '/api/v1/bazaar/arbitrage/:key', bazaar.getArbitrage],
].map(([method, path, handler]) => {
  const keys = [];
  const re = new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
  return { method, re, keys, handler };
});

/** Paths the router answers (API, MCP, discovery files). Everything else is a page or a static asset. */
const DISCOVERY = new Set(['/skill.md', '/llms.txt', '/llms-full.txt', '/robots.txt', '/sitemap.xml', '/feed.xml', '/feed.json', '/opensearch.xml', '/oembed', '/speculation-rules.json', '/mcp', '/mcp/oauth']);
export function isApiPath(pathname) {
  return pathname.startsWith('/api/') || pathname.startsWith('/oauth/') || pathname.startsWith('/.well-known/') || pathname.startsWith('/badge/') || DISCOVERY.has(pathname);
}

/**
 * The single dispatcher. With `ctx` (a request from outside, via src/index.js) it runs behind the
 * edge middleware (rate limits, idempotency keys, D1 read-replica sessions, edge cache). Without
 * ctx (internal calls from /mcp, the tool executor and page rendering) it dispatches directly.
 */
export async function handle(request, env, ctx) {
  if (ctx) return edge(request, env, ctx, (r, e) => dispatch(r, e));
  return dispatch(request, env);
}

async function dispatch(request, env) {
  const url = new URL(request.url);
  if (url.pathname === '/mcp' || url.pathname === '/mcp/oauth') {
    return mcpHttp(request, (r) => handle(r, env), { env, requireAuth: url.pathname === '/mcp/oauth' });
  }
  if (request.method === 'OPTIONS') return preflight();
  try {
    let pathMatched = false;
    for (const r of routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== request.method) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      return await r.handler(request, env, params);
    }
    if (pathMatched) return json({ error: { code: 'method_not_allowed', message: `${request.method} is not supported here.` } }, 405);
    throw notFound(`No route for ${request.method} ${url.pathname}. See /api/v1/skill.md.`);
  } catch (err) {
    return errorResponse(err);
  }
}
