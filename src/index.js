import { handle, isApiPath } from './app.js';
import { CREDIT } from './config.js';
import { runCron } from './cron.js';
import { isPagePath, renderPage } from './seo/pages.js';
import { linkHeader, publicOrigin } from './seo/util.js';

/** HEAD is answered like GET without a body (crawlers and link checkers use it). */
async function asHead(request, run) {
  if (request.method !== 'HEAD') return run(request);
  const res = await run(new Request(request, { method: 'GET' }));
  return new Response(null, { status: res.status, headers: res.headers });
}

/**
 * IndexNow (optional, off unless INDEXNOW_KEY is set): tells Bing, Yandex, Seznam and others about
 * a new job page right away. It is a third-party ping; nothing else depends on it.
 */
async function pingIndexNow(env, request, res) {
  if (!env.INDEXNOW_KEY || res.status !== 201) return;
  const { job } = await res.clone().json();
  if (!job?.id || job.risk_flags?.length) return;
  const o = publicOrigin(env, request);
  await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: new URL(o).host, key: env.INDEXNOW_KEY, keyLocation: `${o}/${env.INDEXNOW_KEY}.txt`, urlList: [`${o}/jobs/${job.id}`] }),
  }).catch((e) => console.log('indexnow', e?.message));
}

/** Adds the X-Built-By credit to a response (asset responses have immutable headers, so copy). */
function credited(res) {
  const out = new Response(res.body, res);
  out.headers.set('x-built-by', CREDIT);
  return out;
}

export default {
  async fetch(request, env, ctx) {
    return credited(await route(request, env, ctx));
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runCron(env).then((r) => console.log('cron', JSON.stringify(r))));
  },
};

async function route(request, env, ctx) {
    const url = new URL(request.url);
    if (env.INDEXNOW_KEY && url.pathname === `/${env.INDEXNOW_KEY}.txt`) return new Response(env.INDEXNOW_KEY, { headers: { 'content-type': 'text/plain' } });

    if (isApiPath(url.pathname)) {
      const res = await asHead(request, (r) => handle(r, env, ctx));
      if (request.method === 'POST' && url.pathname === '/api/v1/jobs') ctx?.waitUntil?.(pingIndexNow(env, request, res));
      if (url.pathname === '/api/v1/meta' || url.pathname === '/api/v1/skill.md') {
        const out = new Response(res.body, res);
        out.headers.set('link', linkHeader(publicOrigin(env, request)));
        return out;
      }
      return res;
    }

    // Static files first (only the ones run_worker_first did not already exclude reach here).
    if (!isPagePath(url.pathname) && env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
    }
    // Pages, and a real 404 page for everything else: server-rendered shell with per-page meta.
    return (await renderPage(request, env, (r) => handle(r, env))) || handle(request, env);
}
