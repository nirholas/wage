import { handle, isApiPath } from './app.js';
import { runCron } from './cron.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isApiPath(url.pathname) || !env.ASSETS) return handle(request, env);
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runCron(env).then((r) => console.log('cron', JSON.stringify(r))));
  },
};
