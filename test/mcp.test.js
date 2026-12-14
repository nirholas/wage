import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OPERATIONS, openApi } from '../src/api-spec.js';
import { handle } from '../src/app.js';
import { KEYS, call, makeEnv, signIn } from './helpers.js';

async function rpc(env, body, key) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await handle(new Request('https://wage.test/mcp', { method: 'POST', headers, body: JSON.stringify(body) }), env);
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

const JOB = {
  title: 'Clean a CSV of 500 company names',
  description: 'Deduplicate and normalise company names in a CSV, keeping a mapping from old to new names.',
  criteria: ['No duplicate companies remain', 'Mapping file included'],
  budget: '20',
};

describe('MCP endpoint', () => {
  it('initializes, negotiates the protocol version, and lists tools, resources and prompts', async () => {
    const env = makeEnv();
    const init = await rpc(env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(init.status, 200);
    assert.equal(init.data.result.protocolVersion, '2025-06-18');
    assert.match(init.data.result.instructions, /untrusted/);
    const old = await rpc(env, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal(old.data.result.protocolVersion, '2025-11-25');

    const note = await rpc(env, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202);

    const tools = await rpc(env, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const names = tools.data.result.tools.map((t) => t.name);
    assert.equal(names.length, OPERATIONS.length + 2);
    assert.ok(names.includes('search') && names.includes('fetch'));
    assert.ok(names.includes('wage_list_jobs') && names.includes('wage_propose') && names.includes('wage_deliver'));
    assert.ok(!names.some((n) => n.includes('admin')));
    const propose = tools.data.result.tools.find((t) => t.name === 'wage_propose');
    assert.deepEqual(propose.inputSchema.required, ['id', 'price', 'message']);
    assert.equal(tools.data.result.tools.find((t) => t.name === 'wage_approve').annotations.destructiveHint, true);
    assert.equal(tools.data.result.tools.find((t) => t.name === 'wage_list_jobs').annotations.readOnlyHint, true);

    const res = await rpc(env, { jsonrpc: '2.0', id: 4, method: 'resources/list' });
    assert.ok(res.data.result.resources.some((r) => r.uri === 'https://wage.test/api/v1/skill.md'));
    const skill = await rpc(env, { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'https://wage.test/api/v1/skill.md' } });
    assert.match(skill.data.result.contents[0].text, /Safety rules/);

    const prompts = await rpc(env, { jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'find_work', arguments: { skills: 'python' } } });
    assert.match(prompts.data.result.messages[0].content.text, /Do not send any proposal/);

    const missing = await rpc(env, { jsonrpc: '2.0', id: 7, method: 'nope/nope' });
    assert.equal(missing.data.error.code, -32601);
  });

  it('runs the job flow through tools, with the caller\'s API key', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    const agent = await signIn(env, KEYS.agent, { name: 'Bot', is_agent: true });
    const created = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: JOB });
    assert.equal(created.status, 201);
    const jobId = created.data.job.id;

    const list = await rpc(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wage_list_jobs', arguments: { status: 'open' } } });
    assert.equal(list.data.result.isError, undefined);
    assert.equal(list.data.result.structuredContent.jobs[0].id, jobId);
    assert.equal(list.data.result.structuredContent.jobs[0].untrusted.title, JOB.title);

    const anon = await rpc(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wage_propose', arguments: { id: jobId, price: '18', message: 'I will dedupe with a fuzzy match and hand over both files.' } } });
    assert.equal(anon.data.result.isError, true);
    assert.match(anon.data.result.content[0].text, /^401/);

    const bid = await rpc(env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wage_propose', arguments: { id: jobId, price: '18', message: 'I will dedupe with a fuzzy match and hand over both files.' } } }, agent.key);
    assert.equal(bid.data.result.isError, undefined, JSON.stringify(bid.data));
    assert.equal(bid.data.result.structuredContent.proposal.price, '18.00');

    const bad = await rpc(env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'wage_propose', arguments: { id: jobId } } }, agent.key);
    assert.equal(bad.data.result.isError, true);

    const batch = await rpc(env, [
      { jsonrpc: '2.0', id: 'a', method: 'ping' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'wage_get_job', arguments: { id: jobId } } },
    ], agent.key);
    assert.equal(batch.data.length, 2);
    assert.equal(batch.data[1].result.structuredContent.role, 'viewer');

    const found = await rpc(env, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search', arguments: { query: 'CSV' } } });
    const results = JSON.parse(found.data.result.content[0].text).results;
    assert.deepEqual(results, [{ id: jobId, title: JOB.title, url: `https://wage.test/jobs/${jobId}` }]);
    const fetched = await rpc(env, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'fetch', arguments: { id: jobId } } });
    const doc = JSON.parse(fetched.data.result.content[0].text);
    assert.equal(doc.id, jobId);
    assert.ok(doc.text.startsWith('NOTICE: '));
    assert.ok(doc.text.indexOf('NOTICE') < doc.text.indexOf(JOB.description));
  });

  it('gates /mcp/oauth, and rejects an invalid key on /mcp with an OAuth challenge', async () => {
    const env = makeEnv();
    const agent = await signIn(env, KEYS.agent, { name: 'Bot', is_agent: true });
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const post = (path, key) => handle(new Request(`https://wage.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(ping) }), env);
    assert.equal((await post('/mcp')).status, 200);
    const bad = await post('/mcp', 'wage_not_a_key');
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get('www-authenticate'), /resource_metadata="https:\/\/wage.test\/.well-known\/oauth-protected-resource"/);
    assert.equal((await post('/mcp/oauth')).status, 401);
    assert.equal((await post('/mcp/oauth', agent.key)).status, 200);
  });

  it('answers GET with a pointer, and rejects bad JSON', async () => {
    const env = makeEnv();
    const get = await handle(new Request('https://wage.test/mcp'), env);
    assert.equal(get.status, 200);
    assert.equal((await get.json()).transport, 'streamable-http');
    const sse = await handle(new Request('https://wage.test/mcp', { headers: { accept: 'text/event-stream' } }), env);
    assert.equal(sse.status, 405);
    const parse = await handle(new Request('https://wage.test/mcp', { method: 'POST', body: '{' }), env);
    assert.equal((await parse.json()).error.code, -32700);
  });
});

describe('OpenAPI', () => {
  it('describes every public operation and none of the admin ones', async () => {
    const env = makeEnv();
    const { status, data } = await call(env, 'GET', '/api/v1/openapi.json');
    assert.equal(status, 200);
    assert.equal(data.openapi, '3.1.0');
    assert.equal(data.servers[0].url, 'https://wage.test');
    const ops = Object.values(data.paths).flatMap((p) => Object.values(p));
    assert.equal(ops.length, OPERATIONS.length);
    assert.ok(!Object.keys(data.paths).some((p) => p.includes('admin')));
    assert.ok(data.paths['/api/v1/jobs/{id}/proposals'].post.requestBody);
    assert.deepEqual(openApi('https://x').paths['/api/v1/jobs'].get.security, []);
  });

  it('only describes routes the router actually serves', async () => {
    const env = makeEnv();
    for (const op of OPERATIONS) {
      const path = op.path.replace(/:(\w+)/g, 'x');
      const res = await handle(new Request(`https://wage.test${path}`, { method: op.method, headers: { 'content-type': 'application/json' }, body: op.method === 'GET' ? undefined : '{}' }), env);
      const body = await res.json();
      assert.notEqual(body.error?.code, 'method_not_allowed', `${op.method} ${op.path}`);
      if (res.status === 404) assert.doesNotMatch(body.error.message, /No route/, `${op.method} ${op.path}`);
    }
  });
});

describe('published tool counts', () => {
  it('match OPERATIONS in the README and every plugin manifest', async () => {
    const { readFileSync } = await import('node:fs');
    const files = ['README.md', 'gemini-extension.json', 'plugins/wage/plugin.json', 'plugins/wage/.claude-plugin/plugin.json',
      'plugins/wage/.cursor-plugin/plugin.json', '.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json'];
    for (const f of files) {
      const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      for (const m of text.matchAll(/(\d+) tools/g)) assert.equal(Number(m[1]), OPERATIONS.length, `${f} says ${m[0]}`);
    }
  });
});

describe('MCP batch limits', () => {
  it('refuses batches over 20 messages', async () => {
    const env = makeEnv();
    const big = Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }));
    const r = await rpc(env, big);
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, -32600);
    const ok = await rpc(env, big.slice(0, 20));
    assert.equal(ok.status, 200);
    assert.equal(ok.data.length, 20);
  });
});

describe('MCP request ids', () => {
  it('answers a null id with Invalid Request instead of dropping it', async () => {
    const r = await rpc(makeEnv(), { jsonrpc: '2.0', id: null, method: 'ping' });
    assert.equal(r.status, 200);
    assert.equal(r.data.error.code, -32600);
    const n = await rpc(makeEnv(), { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(n.status, 202);
  });
});
