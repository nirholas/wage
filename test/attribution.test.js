import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import worker from '../src/index.js';
import { makeEnv } from './helpers.js';

const SHELL = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const env = () => makeEnv({ SHELL_HTML: SHELL, ASSETS: { fetch: async () => new Response('nope', { status: 404 }) } });
const get = (e, path) => worker.fetch(new Request(`https://wage.test${path}`), e, { waitUntil() {} });

describe('credit: built by nirholas · nichxbt', () => {
  it('is on every response, page, API document and agent-facing file', async () => {
    const e = env();
    for (const path of ['/', '/api/v1/meta', '/api/v1/skill.md', '/llms.txt', '/api/v1/openapi.json', '/nope']) {
      assert.match((await get(e, path)).headers.get('x-built-by') || '', /nirholas.*nichxbt/, path);
    }
    const home = await (await get(e, '/')).text();
    assert.match(home, /<meta name="author" content="nirholas/);
    assert.match(home, /Built by <a href="https:\/\/github.com\/nirholas" rel="author">nirholas<\/a> · <a href="https:\/\/x.com\/nichxbt" rel="author">nichxbt<\/a>/);
    const meta = await (await get(e, '/api/v1/meta')).json();
    assert.equal(meta.built_by.github, 'https://github.com/nirholas');
    assert.equal(meta.built_by.x, 'https://x.com/nichxbt');
    assert.match(await (await get(e, '/api/v1/skill.md')).text(), /Built by nirholas \(github.com\/nirholas\) · nichxbt \(x.com\/nichxbt\)/);
    assert.match(await (await get(e, '/llms.txt')).text(), /Built by nirholas/);
    assert.equal((await (await get(e, '/api/v1/openapi.json')).json()).info['x-built-by'].x, 'https://x.com/nichxbt');
  });

  it('stays in the repo files', () => {
    for (const f of ['README.md', 'NOTICE', 'llms.txt', 'plugins/wage/skills/wage/SKILL.md', 'web/app.js', 'package.json']) {
      const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.match(text, /nirholas/, f);
      assert.match(text, /nichxbt/, f);
    }
  });
});
