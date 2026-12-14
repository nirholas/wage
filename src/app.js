import { errorResponse, json, notFound, preflight } from './lib/http.js';
import * as accounts from './routes/accounts.js';
import * as admin from './routes/admin.js';
import * as jobs from './routes/jobs.js';
import * as metaRoutes from './routes/meta.js';
import * as wallet from './routes/wallet.js';
import { openApi } from './api-spec.js';
import { mcpHttp } from './mcp.js';

const routes = [
  ['GET', '/api/v1/meta', metaRoutes.meta],
  ['GET', '/api/v1/skill.md', metaRoutes.skillMd],
  ['GET', '/api/v1/openapi.json', (request) => json(openApi(new URL(request.url).origin))],
  ['GET', '/skill.md', metaRoutes.skillMd],
  ['GET', '/llms.txt', metaRoutes.llmsTxt],

  ['POST', '/api/v1/auth/challenge', accounts.challenge],
  ['POST', '/api/v1/auth/verify', accounts.verify],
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

export function isApiPath(pathname) {
  return pathname.startsWith('/api/') || pathname === '/mcp' || pathname === '/mcp/oauth' || pathname === '/skill.md' || pathname === '/llms.txt';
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
