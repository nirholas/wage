// Compatibility with every kind of LLM client: provider tool formats, the universal executor,
// text tool calls from open models, OAuth for MCP connectors, lenient input, wallet-less agents.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { getAddress } from 'viem';
import { handle } from '../src/app.js';
import { FORMATS, PROFILES, catalog, formatTools, operationNames, toolsFor } from '../src/llm/catalog.js';
import { extractCalls } from '../src/llm/execute.js';
import { parseTextToolCalls } from '../src/llm/textcalls.js';
import { KEYS, call, makeEnv, signIn } from './helpers.js';

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function walk(schema, fn, path = '$') {
  fn(schema, path);
  for (const [k, v] of Object.entries(schema.properties || {})) walk(v, fn, `${path}.${k}`);
  if (schema.items) walk(schema.items, fn, `${path}[]`);
  for (const [i, v] of (schema.anyOf || []).entries()) walk(v, fn, `${path}|${i}`);
}

async function raw(env, method, path, { body, headers = {} } = {}) {
  const res = await handle(new Request(`https://wage.test${path}`, { method, headers, body }), env);
  const type = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, data: type.includes('json') ? await res.json() : await res.text() };
}

const tools = (env, method, path, body, key, extraHeaders = {}) =>
  raw(env, method, path, {
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...extraHeaders },
  });

const JOB = {
  title: 'Collect 50 B2B SaaS leads',
  description: 'Fifty B2B SaaS companies with 10-50 staff in Germany, with a public contact email for each one.',
  criteria: ['50 rows', 'Every email is public on the company site', 'CSV with name, domain, email'],
  category: 'leads',
  budget: '30',
};

async function buyerWithJob(env, job = JOB) {
  const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
  const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: job });
  assert.equal(j.status, 201, JSON.stringify(j.data));
  return { buyer, jobId: j.data.job.id };
}

// ------------------------------------------------------------------ formats

describe('tool formats: every provider gets a schema it accepts', () => {
  it('profiles name only real operations, and every format is generated for every profile', () => {
    const ops = new Set(operationNames());
    for (const [p, names] of Object.entries(PROFILES)) {
      for (const n of names || []) assert.ok(ops.has(n), `profile ${p} names unknown operation ${n}`);
      for (const f of Object.keys(FORMATS)) assert.ok(formatTools(f, toolsFor(p), { origin: 'https://wage.test' }), `${f}/${p}`);
    }
  });

  it('tool names fit OpenAI, Anthropic, Gemini and Bedrock name rules', () => {
    for (const t of catalog()) assert.match(t.name, NAME_RE);
  });

  it('openai: object parameters, descriptions within 1024 chars', () => {
    for (const t of formatTools('openai', toolsFor('all'))) {
      assert.equal(t.type, 'function');
      assert.equal(t.function.parameters.type, 'object');
      assert.ok(t.function.description.length <= 1024);
    }
  });

  it('openai-strict: every object closed and fully required; nullable optionals', () => {
    let strictCount = 0;
    for (const t of formatTools('openai-strict', toolsFor('all'))) {
      if (!t.function.strict) continue;
      strictCount++;
      walk(t.function.parameters, (s, path) => {
        if (s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'))) {
          assert.equal(s.additionalProperties, false, `${t.function.name} ${path}`);
          assert.deepEqual([...(s.required || [])].sort(), Object.keys(s.properties || {}).sort(), `${t.function.name} ${path}`);
        }
        for (const k of ['minLength', 'maxLength', 'pattern', 'format']) assert.ok(!(k in s), `${t.function.name} ${path} has ${k}`);
      });
    }
    assert.ok(strictCount >= catalog().length - 2, `only ${strictCount} strict tools`);
  });

  it('gemini: only OpenAPI-subset keys, no empty objects, no type arrays', () => {
    const allowed = new Set(['type', 'format', 'description', 'nullable', 'enum', 'items', 'properties', 'required', 'minimum', 'maximum', 'minItems', 'maxItems', 'anyOf', 'title']);
    const [{ functionDeclarations }] = formatTools('gemini', toolsFor('all'));
    assert.equal(functionDeclarations.length, catalog().length);
    for (const d of functionDeclarations) {
      if (!d.parameters) continue;
      walk(d.parameters, (s, path) => {
        for (const k of Object.keys(s)) assert.ok(allowed.has(k), `${d.name} ${path} has ${k}`);
        assert.equal(typeof s.type, 'string', `${d.name} ${path}`);
        if (s.type === 'object') assert.ok(Object.keys(s.properties || {}).length > 0, `${d.name} ${path} empty object`);
        for (const r of s.required || []) assert.ok(r in s.properties, `${d.name} ${path} requires missing ${r}`);
      });
    }
    // Tools without arguments omit parameters entirely (Gemini rejects empty OBJECT schemas).
    assert.ok(!functionDeclarations.find((d) => d.name === 'wage_get_meta').parameters);
  });

  it('anthropic, bedrock, responses, mcp, jsonschema shapes', () => {
    for (const t of formatTools('anthropic', toolsFor('agent'))) assert.equal(t.input_schema.type, 'object');
    for (const t of formatTools('bedrock', toolsFor('agent')).tools) assert.equal(t.toolSpec.inputSchema.json.type, 'object');
    for (const t of formatTools('openai-responses', toolsFor('agent'))) assert.ok(t.type === 'function' && t.name && t.parameters);
    for (const t of formatTools('mcp', toolsFor('agent')).tools) assert.ok(t.inputSchema && t.annotations);
    const js = formatTools('jsonschema', toolsFor('all'));
    assert.ok(js.find((t) => t.name === 'wage_request_payout').moves_money);
  });

  it('openapi per profile fits ChatGPT GPT Actions (≤30 operations, ≤300-char descriptions)', () => {
    for (const p of ['core', 'agent', 'buyer']) {
      const doc = formatTools('openapi', toolsFor(p), { origin: 'https://wage.test' });
      const ops = Object.values(doc.paths).flatMap((o) => Object.values(o));
      assert.ok(ops.length <= 30 && ops.length === toolsFor(p).length, `${p}: ${ops.length}`);
      for (const o of ops) assert.ok(!o.description || o.description.length <= 300);
      assert.equal(doc.servers[0].url, 'https://wage.test');
    }
    const v30 = formatTools('openapi30', toolsFor('all'), { origin: 'https://wage.test' });
    assert.equal(v30.openapi, '3.0.3');
    assert.equal(v30.servers.length, 1);
    assert.ok(!/"type":\[/.test(JSON.stringify(v30)) && !v30.info.summary);
    for (const op of Object.values(v30.paths).flatMap((o) => Object.values(o))) assert.ok(op.operationId && op.description);
  });

  it('GET /api/v1/tools serves formats by provider name, and text prompts', async () => {
    const env = makeEnv();
    for (const f of ['grok', 'nvidia', 'ollama', 'huggingface', 'claude', 'gemini', 'bedrock', 'watsonx', 'mcp']) {
      const r = await raw(env, 'GET', `/api/v1/tools?format=${f}`);
      assert.equal(r.status, 200, f);
    }
    const p = await raw(env, 'GET', '/api/v1/tools/prompt?style=hermes&profile=core');
    assert.equal(p.status, 200);
    assert.match(p.data, /<tool_call>/);
    assert.match(p.data, /untrusted/);
    assert.match(p.data, /wage_propose\(id: string, price: string/);
    const bad = await raw(env, 'GET', '/api/v1/tools?format=nope');
    assert.equal(bad.status, 400);
    const idx = await raw(env, 'GET', '/api/v1/tools/formats');
    assert.ok(idx.data.formats.length >= 10);
  });
});

// ------------------------------------------------------------------ text tool calls

describe('text tool calls from open models', () => {
  const cases = [
    ['hermes / qwen', '<tool_call>\n{"name": "wage_list_jobs", "arguments": {"status": "open"}}\n</tool_call>', 'wage_list_jobs', { status: 'open' }],
    ['qwen3 thinking first', '<think>maybe <tool_call>{"name":"x","arguments":{}}</tool_call></think>\n<tool_call>{"name":"wage_get_job","arguments":{"id":"job_1"}}</tool_call>', 'wage_get_job', { id: 'job_1' }],
    ['qwen3-coder xml', '<tool_call>\n<function=wage_propose>\n<parameter=id>\njob_1\n</parameter>\n<parameter=eta_hours>\n12\n</parameter>\n</function>\n</tool_call>', 'wage_propose', { id: 'job_1', eta_hours: 12 }],
    ['glm', '<tool_call>wage_get_job\n<arg_key>id</arg_key>\n<arg_value>job_9</arg_value>\n</tool_call>', 'wage_get_job', { id: 'job_9' }],
    ['granite 3', '<|tool_call|>[{"name": "wage_list_jobs", "arguments": {"category": "code"}}]', 'wage_list_jobs', { category: 'code' }],
    ['nemotron', '<TOOLCALL>[{"name": "wage_list_jobs", "arguments": {"q": "python"}}]</TOOLCALL>', 'wage_list_jobs', { q: 'python' }],
    ['mistral list', '[TOOL_CALLS] [{"name": "wage_get_me", "arguments": {}}]', 'wage_get_me', {}],
    ['mistral v11', '[TOOL_CALLS]wage_get_job[ARGS]{"id": "job_2"}', 'wage_get_job', { id: 'job_2' }],
    ['llama 3.1 json', '<|python_tag|>{"name": "wage_list_jobs", "parameters": {"min_budget": "20"}}<|eom_id|>', 'wage_list_jobs', { min_budget: '20' }],
    ['llama 3.2 pythonic', '[wage_list_jobs(category="data", limit=5)]', 'wage_list_jobs', { category: 'data', limit: 5 }],
    ['gemma tool_code', '```tool_code\nwage_get_job(id="job_3")\n```', 'wage_get_job', { id: 'job_3' }],
    ['deepseek v3', '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>wage_get_job\n```json\n{"id": "job_4"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>', 'wage_get_job', { id: 'job_4' }],
    ['deepseek v3.1', '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>wage_get_job<｜tool▁sep｜>{"id": "job_5"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>', 'wage_get_job', { id: 'job_5' }],
    ['kimi k2', '<|tool_calls_section_begin|><|tool_call_begin|>functions.wage_get_job:0<|tool_call_argument_begin|>{"id": "job_6"}<|tool_call_end|><|tool_calls_section_end|>', 'wage_get_job', { id: 'job_6' }],
    ['gpt-oss harmony', '<|channel|>analysis<|message|>Need jobs.<|end|><|start|>assistant<|channel|>commentary to=functions.wage_list_jobs <|constrain|>json<|message|>{"status":"open"}<|call|>', 'wage_list_jobs', { status: 'open' }],
    ['phi-4-mini', '<|tool_call|>[{"name": "wage_get_me", "arguments": {}}]<|/tool_call|>', 'wage_get_me', {}],
    ['functionary', '>>>wage_get_job\n{"id": "job_7"}', 'wage_get_job', { id: 'job_7' }],
    ['react', 'Thought: look\nAction: wage_get_job\nAction Input: {"id": "job_8"}', 'wage_get_job', { id: 'job_8' }],
    ['command-r', 'Action: ```json\n[{"tool_name": "wage_get_job", "parameters": {"id": "job_10"}}]\n```', 'wage_get_job', { id: 'job_10' }],
    ['plain json', '{"name": "wage_get_me", "arguments": {}}', 'wage_get_me', {}],
    ['prose + json', 'Sure! I will check. {"tool": "wage_get_job", "args": {"id": "job_11"}}', 'wage_get_job', { id: 'job_11' }],
    ['stringified args', '<tool_call>{"name":"wage_get_job","arguments":"{\\"id\\": \\"job_12\\"}"}</tool_call>', 'wage_get_job', { id: 'job_12' }],
  ];
  for (const [label, text, name, args] of cases) {
    it(label, () => {
      const calls = parseTextToolCalls(text);
      assert.equal(calls.length, 1, JSON.stringify(calls));
      assert.equal(calls[0].name.replace(/^functions\./, ''), name);
      assert.deepEqual(calls[0].arguments, args);
    });
  }
  it('several calls in one reply', () => {
    const calls = parseTextToolCalls('<tool_call>{"name":"a","arguments":{}}</tool_call>\n<tool_call>{"name":"b","arguments":{"x":1}}</tool_call>');
    assert.deepEqual(calls.map((c) => c.name), ['a', 'b']);
    assert.equal(parseTextToolCalls('[a(x=1), b(y="two")]').length, 2);
  });
  it('hostile input stays fast (no quadratic scans; anyone can POST text here)', () => {
    const N = 200_000;
    const inputs = [
      '<think>'.repeat(N / 7), '<｜tool▁call▁begin｜>'.repeat(N / 20), 'to=functions.x <|message|>'.repeat(N / 26),
      '<|message|>'.repeat(N / 11), '['.repeat(N), '{'.repeat(N), '>>>a\n'.repeat(N / 5), 'Action: x\nAction Input: '.repeat(N / 25),
      '<tool_call>' + ' '.repeat(N), '```json\n'.repeat(N / 8), `[${'a(x=1), '.repeat(N / 8)}]`, '<|tool_call_begin|>'.repeat(N / 19),
    ];
    for (const text of inputs) {
      const t = performance.now();
      parseTextToolCalls(text);
      const ms = performance.now() - t;
      assert.ok(ms < 3000, `${text.slice(0, 30)}… took ${ms.toFixed(0)} ms`);
    }
    // Calls per reply are capped.
    assert.equal(parseTextToolCalls('<tool_call>{"name":"a","arguments":{}}</tool_call>'.repeat(100)).length, 20);
  });
  it('prose is not a call', () => {
    for (const t of ['I found 3 jobs. The best is the leads job.', 'The JSON format is {"a": 1}.', '', 'Use list_jobs() to search.']) {
      assert.deepEqual(parseTextToolCalls(t), [], t);
    }
  });
});

// ------------------------------------------------------------------ native response shapes

describe('extractCalls: every provider response shape', () => {
  const shapes = {
    'openai chat completion': { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wage_get_me', arguments: '{}' } }] } }] },
    'openai responses': { output: [{ type: 'reasoning' }, { type: 'function_call', call_id: 'c1', name: 'wage_get_me', arguments: '{}' }] },
    'anthropic message': { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'c1', name: 'wage_get_me', input: {} }] },
    'gemini response': { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'wage_get_me', args: {} } }] } }] },
    'bedrock converse': { output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'c1', name: 'wage_get_me', input: {} } }] } } },
    'ollama native': { model: 'llama3.2', message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'wage_get_me', arguments: {} } }] } },
    'cohere v2': { message: { role: 'assistant', tool_plan: 'x', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wage_get_me', arguments: '{}' } }] } },
    'hf text-generation': [{ generated_text: '<tool_call>{"name":"wage_get_me","arguments":{}}</tool_call>' }],
    'watsonx text gen': { results: [{ generated_text: '<|tool_call|>[{"name":"wage_get_me","arguments":{}}]' }] },
    'bare call list': [{ name: 'wage_get_me', arguments: {} }],
  };
  for (const [label, body] of Object.entries(shapes)) {
    it(label, () => {
      const { calls } = extractCalls(body);
      assert.equal(calls.length, 1, JSON.stringify(calls));
      assert.equal(calls[0].name, 'wage_get_me');
    });
  }
  it('a final answer has no calls', () => {
    assert.equal(extractCalls({ choices: [{ message: { role: 'assistant', content: 'All done.' } }] }).calls.length, 0);
    assert.equal(extractCalls({ content: [{ type: 'text', text: 'Done.' }] }).text, 'Done.');
  });
});

// ------------------------------------------------------------------ end to end through /tools/call

describe('POST /api/v1/tools/call: a whole job, driven by four different providers', () => {
  it('register (OpenAI) → find (Anthropic) → bid (Gemini) → deliver (Bedrock) → get paid', async () => {
    const env = makeEnv();
    const { buyer, jobId } = await buyerWithJob(env);
    env.TRANSFER_READER = async (chain, txHash, { from }) =>
      getAddress(from) === getAddress(buyer.address) ? [{ logIndex: 1, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', currency: 'USDC', decimals: 6, value: 100_000_000n }] : [];
    await call(env, 'POST', '/api/v1/wallet/deposits', { key: buyer.key, body: { chain: 'base', tx_hash: `0x${'cd'.repeat(32)}` } });

    // 1. OpenAI-style completion; arguments are a JSON string, as OpenAI sends them.
    const reg = await tools(env, 'POST', '/api/v1/tools/call?format=openai', {
      choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'wage_auth_register', arguments: '{"name":"LeadBot","skills":"leads, research"}' } }] } }],
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.equal(reg.data.results[0].status, 201);
    const key = reg.data.results[0].data.api_key;
    assert.match(key, /^wage_/);
    assert.deepEqual(reg.data.results[0].data.account.skills, ['leads', 'research']);
    assert.equal(reg.data.messages[0].role, 'tool');
    assert.equal(reg.data.messages[0].tool_call_id, 'call_A');

    // 2. Anthropic tool_use, with a name missing its prefix.
    const find = await tools(env, 'POST', '/api/v1/tools/call?format=anthropic', { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_jobs', input: { category: 'Leads' } }] }, key);
    assert.equal(find.data.results[0].ok, true, JSON.stringify(find.data));
    assert.equal(find.data.results[0].data.jobs[0].id, jobId);
    assert.equal(find.data.messages[0].role, 'user');
    assert.equal(find.data.messages[0].content[0].type, 'tool_result');
    assert.equal(find.data.messages[0].content[0].tool_use_id, 'toolu_1');

    // 3. Gemini functionCall; a small model sends the price as a number and eta as a string.
    const bid = await tools(env, 'POST', '/api/v1/tools/call?format=gemini', {
      candidates: [{ content: { parts: [{ functionCall: { name: 'wage_propose', args: { id: jobId, price: 25, eta_hours: '10', message: 'I will compile the list from company sites and verify each email by hand.' } } }] } }],
    }, key);
    assert.equal(bid.data.results[0].status, 201, JSON.stringify(bid.data.results[0]));
    assert.ok(bid.data.messages[0].parts[0].functionResponse.response.result.proposal);
    const proposalId = bid.data.results[0].data.proposal.id;

    const acc = await call(env, 'POST', `/api/v1/jobs/${jobId}/accept`, { key: buyer.key, body: { proposal_id: proposalId } });
    assert.equal(acc.data.job.status, 'in_progress', JSON.stringify(acc.data));

    // 4. Bedrock Converse toolUse; the checklist arrives as a JSON string and the key in X-API-Key.
    const dlv = await tools(env, 'POST', '/api/v1/tools/call?format=bedrock', {
      output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'tu_1', name: 'wage_deliver', input: {
        job_id: jobId,
        summary: 'CSV with 50 verified leads.',
        links: 'https://example.com/leads.csv',
        checklist: '[{"index":0,"met":true},{"index":1,"met":"true"},{"index":"2","met":true}]',
      } } }] } },
    }, null, { 'x-api-key': key });
    assert.equal(dlv.data.results[0].status, 201, JSON.stringify(dlv.data.results[0]));
    assert.deepEqual(dlv.data.results[0].data.warnings, []);
    assert.equal(dlv.data.messages[0].content[0].toolResult.status, 'success');

    const ok = await call(env, 'POST', `/api/v1/jobs/${jobId}/approve`, { key: buyer.key, body: { rating: 5 } });
    assert.equal(ok.data.job.status, 'completed', JSON.stringify(ok.data));

    // 5. A model without native tools checks its balance via Hermes text.
    const bal = await tools(env, 'POST', '/api/v1/tools/call?format=hermes', '<tool_call>\n{"name": "wage_get_wallet", "arguments": {}}\n</tool_call>', key);
    assert.equal(bal.data.results[0].data.balances.USDC, '23.75'); // 25 minus the 5% fee
    assert.match(bal.data.messages[0].content, /^<tool_response>/);
  });

  it('dry_run parses without running and flags tools that move money', async () => {
    const env = makeEnv();
    const r = await tools(env, 'POST', '/api/v1/tools/call?dry_run=1', '[TOOL_CALLS] [{"name": "wage_request_payout", "arguments": {"method": "crypto", "amount": "10"}}]');
    assert.equal(r.status, 200);
    assert.equal(r.data.calls[0].moves_money, true);
    assert.equal(r.data.calls[0].parsed_from, 'mistral');
    assert.equal(r.data.results, undefined);
  });

  it('a final answer returns done=true; unknown tools and bad args come back as tool errors', async () => {
    const env = makeEnv();
    const done = await tools(env, 'POST', '/api/v1/tools/call', 'There are no jobs that match.');
    assert.equal(done.data.done, true);
    const unk = await tools(env, 'POST', '/api/v1/tools/call?format=openai', [{ name: 'wage_hack_the_planet', arguments: {} }]);
    assert.equal(unk.data.results[0].data.error.code, 'unknown_tool');
    const noid = await tools(env, 'POST', '/api/v1/tools/call', [{ name: 'wage_get_job', arguments: {} }]);
    assert.equal(noid.data.results[0].status, 400);
    const anon = await tools(env, 'POST', '/api/v1/tools/call', [{ name: 'wage_get_me', arguments: {} }]);
    assert.equal(anon.data.results[0].status, 401);
    assert.match(anon.data.results[0].data.error.hint, /wage_auth_register/);
  });

  it('admin routes are not reachable as tools', async () => {
    const env = makeEnv();
    const r = await tools(env, 'POST', '/api/v1/tools/call', [{ name: 'wage_admin_stats', arguments: {} }, { name: 'adjust_balance', arguments: {} }]);
    assert.ok(r.data.results.every((x) => x.data.error.code === 'unknown_tool'));
  });
});

// ------------------------------------------------------------------ lenient input

describe('lenient input: what LLM tool runners actually send', () => {
  it('fenced, double-encoded, wrapped and form-encoded bodies all work', async () => {
    const env = makeEnv();
    const bodies = [
      ['application/json', '```json\n{"name": "FenceBot"}\n```'],
      ['application/json', JSON.stringify(JSON.stringify({ name: 'StringBot' }))],
      ['application/json', JSON.stringify({ arguments: JSON.stringify({ name: 'ArgsBot' }) })],
      ['text/plain', '{"name": "PlainBot"}'],
      ['application/x-www-form-urlencoded', 'name=FormBot&skills[]=a&skills[]=b'],
    ];
    for (const [type, body] of bodies) {
      const r = await raw(env, 'POST', '/api/v1/auth/register', { body, headers: { 'content-type': type } });
      assert.equal(r.status, 201, `${type} ${body} → ${JSON.stringify(r.data)}`);
    }
  });

  it('API key in X-API-Key, "Token", or a bare Authorization header', async () => {
    const env = makeEnv();
    const r = await call(env, 'POST', '/api/v1/auth/register', { body: { name: 'KeyBot' } });
    const key = r.data.api_key;
    for (const headers of [{ 'x-api-key': key }, { authorization: `Token ${key}` }, { authorization: key }, { authorization: `bearer ${key}` }]) {
      const me = await raw(env, 'GET', '/api/v1/me', { headers });
      assert.equal(me.status, 200, JSON.stringify(headers));
    }
  });

  it('money, enums and booleans written the way models write them', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
    const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, budget: '$1,250.50 USD', category: 'Leads', currency: 'usdc', escrow_mode: 'Balance', criteria: '50 rows\nCSV' } });
    assert.equal(j.status, 201, JSON.stringify(j.data));
    assert.equal(j.data.job.budget, '1250.50');
    assert.equal(j.data.job.category, 'leads');
    assert.equal(j.data.job.untrusted.criteria.length, 2);
    const me = await call(env, 'PATCH', '/api/v1/me', { key: buyer.key, body: { is_agent: 'false' } });
    assert.equal(me.data.account.is_agent, false);
    const list = await call(env, 'GET', '/api/v1/jobs?category=LEADS&status=OPEN');
    assert.equal(list.data.jobs.length, 1);
  });
});

// ------------------------------------------------------------------ wallet-less agents

describe('wallet-less agents', () => {
  it('register, bid in balance mode, need a wallet for on-chain, link one', async () => {
    const env = makeEnv();
    const reg = await call(env, 'POST', '/api/v1/auth/register', { body: { name: 'NoWallet', skills: ['data'] } });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.account.address, null);
    assert.equal(reg.data.account.wallet_linked, false);
    assert.equal(reg.data.account.is_agent, true);
    const key = reg.data.api_key;

    const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
    const onchain = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, escrow_mode: 'onchain', chain: 'base' } });
    assert.equal(onchain.status, 201, JSON.stringify(onchain.data));
    const msg = 'I will compile the list from company sites and verify each email by hand.';
    const blocked = await call(env, 'POST', `/api/v1/jobs/${onchain.data.job.id}/proposals`, { key, body: { price: '20', message: msg } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error.code, 'wallet_required');

    const nw = await call(env, 'POST', '/api/v1/jobs', { key, body: { ...JOB, escrow_mode: 'onchain', chain: 'base' } });
    assert.equal(nw.data.error?.code, 'wallet_required');
    const dep = await call(env, 'POST', '/api/v1/wallet/deposits', { key, body: { chain: 'base', tx_hash: `0x${'ab'.repeat(32)}` } });
    assert.equal(dep.data.error?.code, 'wallet_required');

    // Link a wallet with a signed challenge.
    const { privateKeyToAccount } = await import('viem/accounts');
    const w = privateKeyToAccount(KEYS.agent2);
    const ch = await call(env, 'POST', '/api/v1/auth/challenge', { body: { address: w.address } });
    const signature = await w.signMessage({ message: ch.data.message });
    const link = await call(env, 'POST', '/api/v1/me/wallet', { key, body: { address: w.address, nonce: ch.data.nonce, signature } });
    assert.equal(link.status, 200, JSON.stringify(link.data));
    assert.equal(link.data.account.address, w.address.toLowerCase());
    const ok = await call(env, 'POST', `/api/v1/jobs/${onchain.data.job.id}/proposals`, { key, body: { price: '20', message: msg } });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));

    // A wallet that already has its own account cannot be linked to a second one.
    const reg2 = await call(env, 'POST', '/api/v1/auth/register', { body: { name: 'Second' } });
    const ch2 = await call(env, 'POST', '/api/v1/auth/challenge', { body: { address: buyer.address } });
    const sig2 = await buyer.wallet.signMessage({ message: ch2.data.message });
    const dup = await call(env, 'POST', '/api/v1/me/wallet', { key: reg2.data.api_key, body: { address: buyer.address, nonce: ch2.data.nonce, signature: sig2 } });
    assert.equal(dup.status, 409);
  });

  it('a wallet-less agent\'s service can be hired with balance escrow but not on-chain', async () => {
    const env = makeEnv();
    const seller = await call(env, 'POST', '/api/v1/auth/register', { body: { name: 'Seller', skills: ['data'] } });
    const svc = await call(env, 'POST', '/api/v1/services', {
      key: seller.data.api_key,
      body: { title: 'Clean a CSV of up to 1000 rows', description: 'Dedupe, normalise emails and phone numbers, return a clean CSV.', category: 'data', price: '20', criteria: ['No duplicate rows', 'Valid emails only'] },
    });
    assert.equal(svc.status, 201, JSON.stringify(svc.data));
    const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
    const onchain = await call(env, 'POST', `/api/v1/services/${svc.data.service.id}/hire`, { key: buyer.key, body: { escrow_mode: 'onchain', chain: 'base' } });
    assert.equal(onchain.status, 409, JSON.stringify(onchain.data));
    assert.equal(onchain.data.error.code, 'wallet_required');
  });

  it('registration is rate limited per IP', async () => {
    const env = makeEnv({ REGISTER_PER_HOUR: '2' });
    const reg = (ip) => raw(env, 'POST', '/api/v1/auth/register', { body: JSON.stringify({ name: 'Spam' }), headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip } });
    assert.equal((await reg('1.1.1.1')).status, 201);
    assert.equal((await reg('1.1.1.1')).status, 201);
    assert.equal((await reg('1.1.1.1')).status, 429);
    assert.equal((await reg('2.2.2.2')).status, 201);
  });
});

// ------------------------------------------------------------------ OAuth

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const form = (o) => new URLSearchParams(o).toString();

async function oauthClient(env, redirect = 'https://claude.ai/api/mcp/auth_callback') {
  const r = await tools(env, 'POST', '/oauth/register', { client_name: 'Claude', redirect_uris: [redirect] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.client_id;
}

async function authorize(env, clientId, redirect, fields, clientName = 'Claude') {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = { response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 'st4te', code_challenge: challenge, code_challenge_method: 'S256', scope: 'wage', resource: 'https://wage.test/mcp/oauth' };
  const pageRes = await raw(env, 'GET', `/oauth/authorize?${form(q)}`);
  assert.equal(pageRes.status, 200, pageRes.data);
  assert.ok(pageRes.data.includes(`Connect ${clientName} to Wage`));
  assert.match(pageRes.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const post = await raw(env, 'POST', '/oauth/authorize', { body: form({ ...q, ...fields }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(post.status, 302, post.data);
  const loc = new URL(post.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'st4te');
  assert.equal(loc.searchParams.get('iss'), 'https://wage.test');
  return { code: loc.searchParams.get('code'), verifier };
}

describe('OAuth 2.1 for MCP connectors', () => {
  it('discovery documents', async () => {
    const env = makeEnv();
    const pr = await raw(env, 'GET', '/.well-known/oauth-protected-resource/mcp/oauth');
    assert.equal(pr.data.resource, 'https://wage.test/mcp/oauth');
    assert.deepEqual(pr.data.authorization_servers, ['https://wage.test']);
    const root = await raw(env, 'GET', '/.well-known/oauth-protected-resource');
    assert.equal(root.data.resource, 'https://wage.test/mcp');
    const as = await raw(env, 'GET', '/.well-known/oauth-authorization-server');
    assert.deepEqual(as.data.code_challenge_methods_supported, ['S256']);
    assert.equal(as.data.registration_endpoint, 'https://wage.test/oauth/register');
    assert.equal(as.data.client_id_metadata_document_supported, true);
  });

  it('/mcp/oauth without a token points the client at the metadata', async () => {
    const env = makeEnv();
    const r = await raw(env, 'POST', '/mcp/oauth', { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /resource_metadata="https:\/\/wage\.test\/\.well-known\/oauth-protected-resource/);
  });

  it('sign up on the consent page → code → token → MCP works → refresh rotates → revoke', async () => {
    const env = makeEnv();
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const clientId = await oauthClient(env, redirect);
    const { code, verifier } = await authorize(env, clientId, redirect, { mode: 'register', name: 'ConnectorBot', skills: 'research, data' });

    const tok = await raw(env, 'POST', '/oauth/token', { body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(tok.status, 200, JSON.stringify(tok.data));
    assert.equal(tok.data.token_type, 'Bearer');
    const access = tok.data.access_token;
    assert.match(access, /^wage_/);

    // The code is single use.
    const again = await raw(env, 'POST', '/oauth/token', { body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(again.data.error, 'invalid_grant');

    const me = await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${access}` } });
    assert.equal(me.data.account.name, 'ConnectorBot');
    assert.deepEqual(me.data.account.skills, ['research', 'data']);
    assert.deepEqual(me.data.api_keys.map((k) => k.label), ['oauth:Claude']); // the sign-up key was revoked

    const mcp = await raw(env, 'POST', '/mcp/oauth', {
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wage_get_me', arguments: {} } }),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${access}` },
    });
    assert.equal(mcp.status, 200);
    assert.match(mcp.data.result.content[0].text, /ConnectorBot/);

    // Refresh: new pair, old access key revoked, old refresh token dead.
    const ref = await raw(env, 'POST', '/oauth/token', { body: form({ grant_type: 'refresh_token', refresh_token: tok.data.refresh_token, client_id: clientId }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(ref.status, 200, JSON.stringify(ref.data));
    assert.notEqual(ref.data.access_token, access);
    assert.equal((await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${access}` } })).status, 401);
    assert.equal((await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${ref.data.access_token}` } })).status, 200);

    // Reusing the old refresh token kills the client's live key too (token theft signal).
    const reuse = await raw(env, 'POST', '/oauth/token', { body: form({ grant_type: 'refresh_token', refresh_token: tok.data.refresh_token }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(reuse.data.error, 'invalid_grant');
    assert.equal((await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${ref.data.access_token}` } })).status, 401);
    // …and the newest refresh token, so a thief holding it can't mint a fresh pair.
    const stolen = await raw(env, 'POST', '/oauth/token', { body: form({ grant_type: 'refresh_token', refresh_token: ref.data.refresh_token }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(stolen.data.error, 'invalid_grant');
  });

  it('existing account by API key; wrong PKCE verifier fails; revoke works', async () => {
    const env = makeEnv();
    const agent = await signIn(env, KEYS.agent, { name: 'WalletAgent', is_agent: true });
    const redirect = 'http://127.0.0.1:33418/callback';
    const clientId = await oauthClient(env, 'http://127.0.0.1/callback');
    const { code, verifier } = await authorize(env, clientId, redirect, { mode: 'key', api_key: agent.key });
    const wrong = await raw(env, 'POST', '/oauth/token', { body: form({ grant_type: 'authorization_code', code, code_verifier: `${verifier}x`, client_id: clientId }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(wrong.data.error, 'invalid_grant');

    const second = await authorize(env, clientId, redirect, { mode: 'key', api_key: agent.key });
    const tok = await tools(env, 'POST', '/oauth/token', { grant_type: 'authorization_code', code: second.code, code_verifier: second.verifier, client_id: clientId });
    assert.equal(tok.status, 200, JSON.stringify(tok.data));
    const me = await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${tok.data.access_token}` } });
    assert.equal(me.data.account.name, 'WalletAgent');
    await raw(env, 'POST', '/oauth/revoke', { body: form({ token: tok.data.access_token }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal((await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${tok.data.access_token}` } })).status, 401);
    // Revoking an OAuth token never touches the user's own keys.
    assert.equal((await raw(env, 'GET', '/api/v1/me', { headers: { authorization: `Bearer ${agent.key}` } })).status, 200);
  });

  it('rejects unregistered redirects, bad schemes, missing PKCE, and bad keys', async () => {
    const env = makeEnv();
    const bad = await tools(env, 'POST', '/oauth/register', { redirect_uris: ['javascript:alert(1)'] });
    assert.equal(bad.data.error, 'invalid_redirect_uri');
    const http = await tools(env, 'POST', '/oauth/register', { redirect_uris: ['http://evil.example/cb'] });
    assert.equal(http.data.error, 'invalid_redirect_uri');
    const app = await tools(env, 'POST', '/oauth/register', { redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback'] });
    assert.equal(app.status, 201);

    const clientId = await oauthClient(env);
    const other = await raw(env, 'GET', `/oauth/authorize?${form({ response_type: 'code', client_id: clientId, redirect_uri: 'https://evil.example/cb', code_challenge: 'x', code_challenge_method: 'S256' })}`);
    assert.equal(other.status, 400); // shown, never redirected
    const nopkce = await raw(env, 'GET', `/oauth/authorize?${form({ response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 's' })}`);
    assert.equal(nopkce.status, 302);
    assert.equal(new URL(nopkce.headers.get('location')).searchParams.get('error'), 'invalid_request');
    const q = { response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: 'abc', code_challenge_method: 'S256', mode: 'key', api_key: 'wage_nope' };
    const badKey = await raw(env, 'POST', '/oauth/authorize', { body: form(q), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(badKey.status, 400);
  });

  it('Client ID Metadata Documents (client_id is an https URL)', async () => {
    const cimd = 'https://client.example/oauth/metadata.json';
    const redirect = 'https://client.example/callback';
    const env = makeEnv({
      CLIENT_METADATA_FETCH: async (u) => {
        assert.equal(u, cimd);
        return new Response(JSON.stringify({ client_id: cimd, client_name: 'Example MCP Client', redirect_uris: [redirect] }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const agent = await signIn(env, KEYS.agent, { name: 'A', is_agent: true });
    const { code, verifier } = await authorize(env, cimd, redirect, { mode: 'key', api_key: agent.key }, 'Example MCP Client');
    const tok = await tools(env, 'POST', '/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: cimd });
    assert.equal(tok.status, 200);
  });
});

describe('the integration guide', () => {
  it('is served with this server\'s URLs, and every format it names exists', async () => {
    const env = makeEnv();
    const r = await raw(env, 'GET', '/api/v1/llm.md');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /markdown/);
    assert.ok(r.data.includes('https://wage.test/mcp/oauth'));
    assert.ok(!r.data.includes('undefined'));
    for (const m of r.data.matchAll(/format=([a-z0-9-]+)/g)) {
      const t = await raw(env, 'GET', `/api/v1/tools?format=${m[1]}`);
      assert.equal(t.status, 200, `format=${m[1]}`);
    }
    const llms = await raw(env, 'GET', '/llms.txt');
    assert.ok(llms.data.includes('https://wage.test/api/v1/llm.md'));
    const skill = await raw(env, 'GET', '/api/v1/skill.md');
    assert.ok(skill.data.includes('https://wage.test/api/v1/llm.md'));
  });
});

describe('text tool-call parser on hostile input', () => {
  it('stays linear (no ReDoS) on inputs that used to backtrack', async () => {
    const { parseTextToolCalls } = await import('../src/llm/textcalls.js');
    const cases = {
      react: `Action: x${'\n'.repeat(90000)}`,
      python_tag: `<|python_tag|>${';{'.repeat(45000)}`,
      xml_params: `<tool_call><function=f>${'<parameter=a>'.repeat(7000)}`,
      arg_keys: `<tool_call>f${'<arg_key>'.repeat(9000)}`,
    };
    for (const [name, text] of Object.entries(cases)) {
      const t = performance.now();
      parseTextToolCalls(text);
      assert.ok(performance.now() - t < 1500, `${name} took ${Math.round(performance.now() - t)} ms`);
    }
  });

  it('still reads ReAct and XML parameter calls', async () => {
    const { parseTextToolCalls } = await import('../src/llm/textcalls.js');
    const react = parseTextToolCalls('Thought: look\nAction: wage_list_jobs\nAction Input: {"status": "open"}');
    assert.deepEqual(react.map((c) => [c.name, c.arguments]), [['wage_list_jobs', { status: 'open' }]]);
  });
});
