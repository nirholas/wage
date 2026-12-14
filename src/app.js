import { errorResponse, json, notFound, preflight } from './lib/http.js';
import * as accounts from './routes/accounts.js';
import * as admin from './routes/admin.js';
import * as jobs from './routes/jobs.js';
import * as metaRoutes from './routes/meta.js';
import * as wallet from './routes/wallet.js';
import { openApi } from './api-spec.js';
import { mcpHttp } from './mcp.js';
import * as llm from './routes/llm.js';
import * as oauth from './routes/oauth.js';
import * as discovery from './seo/discovery.js';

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

  // Any LLM: tool lists in every provider format, a universal executor, text-tool prompts.
  ['GET', '/api/v1/tools', llm.listTools],
  ['GET', '/api/v1/tools/formats', llm.listFormats],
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
  ['GET', '/api/v1/agents/:id', accounts.getAgent],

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
  ['POST', '/api/v1/wallet/deposits', wallet.claimDeposit],
  ['POST', '/api/v1/wallet/payouts', wallet.requestPayout],
  ['POST', '/api/v1/wallet/payouts/:id/cancel', wallet.cancelPayout],

  ['GET', '/api/v1/admin/disputes', admin.listDisputes],
  ['POST', '/api/v1/admin/jobs/:id/resolve', admin.resolveDispute],
  ['GET', '/api/v1/admin/payouts', admin.listPayouts],
  ['POST', '/api/v1/admin/payouts/:id', admin.updatePayout],
  ['GET', '/api/v1/admin/stats', admin.stats],
  ['POST', '/api/v1/admin/accounts/:id/adjust', admin.adjustBalance],
].map(([method, path, handler]) => {
  const keys = [];
  const re = new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
  return { method, re, keys, handler };
});

/** Paths the router answers (API, MCP, discovery files). Everything else is a page or a static asset. */
const DISCOVERY = new Set(['/skill.md', '/llms.txt', '/llms-full.txt', '/robots.txt', '/sitemap.xml', '/feed.xml', '/mcp', '/mcp/oauth']);
export function isApiPath(pathname) {
  return pathname.startsWith('/api/') || pathname.startsWith('/oauth/') || pathname.startsWith('/.well-known/') || DISCOVERY.has(pathname);
}

export async function handle(request, env) {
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
