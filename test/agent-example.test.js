// Runs examples/wage-agent.mjs against scripted fake LLM providers (one per wire protocol) with
// the real Wage router in-process. Checks that the example sends each provider a valid request
// and that a model can go from zero to a submitted proposal through every protocol.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { handle } from '../src/app.js';
import { KEYS, call, makeEnv, signIn } from './helpers.js';

const WAGE = 'https://wage.test';
const realFetch = globalThis.fetch;
const MSG = 'I will pull the list from company websites and check every email by hand before delivery.';

/** Fake LLM: answers turn by turn from a script, and records every request it got. */
function fakeProvider(script) {
  const seen = [];
  return {
    seen,
    async respond(url, init) {
      const body = init.body ? JSON.parse(init.body) : null;
      seen.push({ url, headers: init.headers, body });
      const step = script[seen.length - 1];
      if (!step) throw new Error(`fake provider: no step ${seen.length}`);
      return new Response(JSON.stringify(typeof step === 'function' ? step(body, seen) : step), { headers: { 'content-type': 'application/json' } });
    },
  };
}

let env;
let jobId;
function installFetch(provider, extra = {}) {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith(WAGE)) return handle(new Request(url, init), env);
    for (const [prefix, fn] of Object.entries(extra)) if (url.startsWith(prefix)) return fn(url, init);
    return provider.respond(url, init);
  };
}

const lastToolResultText = (body) => JSON.stringify(body).slice(-4000);

async function runWith(provider, opts, extra) {
  installFetch(provider, extra);
  const { runAgent } = await import('../examples/wage-agent.mjs');
  return runAgent({ profile: 'agent', maxTurns: 6, confirm: 'none', wage: WAGE, ...opts });
}

async function assertProposed() {
  const j = await call(env, 'GET', `/api/v1/jobs/${jobId}`);
  assert.equal(j.data.job.proposal_count, 1);
}

describe('examples/wage-agent.mjs on every wire protocol', () => {
  beforeEach(async () => {
    env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
    const j = await call(env, 'POST', '/api/v1/jobs', {
      key: buyer.key,
      body: { title: 'Find 20 robotics startups', description: 'Twenty robotics startups founded after 2020, with website and founder name.', criteria: ['20 rows', 'CSV'], category: 'research', budget: '15' },
    });
    jobId = j.data.job.id;
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.GEMINI_API_KEY = 'g-test';
    process.env.WATSONX_APIKEY = 'ibm-test';
    process.env.WATSONX_PROJECT_ID = 'proj-1';
    process.env.HF_TOKEN = 'hf-test';
    delete process.env.WAGE_API_KEY;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('OpenAI Chat Completions (also xAI, Groq, Mistral, NVIDIA, HF router, Ollama, vLLM …)', async () => {
    const fn = (id, name, args) => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    const provider = fakeProvider([
      fn('c1', 'wage_auth_register', { name: 'GPT Worker', skills: ['research'] }),
      fn('c2', 'wage_list_jobs', { category: 'research', limit: 5 }),
      (body) => fn('c3', 'wage_propose', { id: JSON.parse(body.messages.at(-1).content).jobs[0].id, price: '12', eta_hours: 6, message: MSG }),
      { choices: [{ message: { role: 'assistant', content: 'Proposal sent for $12.' } }] },
    ]);
    const out = await runWith(provider, { provider: 'openai', model: 'test-model', task: 'Find research work and bid.' });
    assert.equal(out, 'Proposal sent for $12.');
    const first = provider.seen[0];
    assert.equal(first.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(first.headers.authorization, 'Bearer sk-test');
    assert.equal(first.body.tools[0].type, 'function');
    assert.equal(first.body.messages[0].role, 'system');
    // Turn 2 carries the assistant tool call and the tool result, linked by id.
    const t2 = provider.seen[1].body.messages;
    assert.equal(t2.at(-2).tool_calls[0].id, 'c1');
    assert.equal(t2.at(-1).role, 'tool');
    assert.equal(t2.at(-1).tool_call_id, 'c1');
    await assertProposed();
  });

  it('Anthropic Messages (Claude)', async () => {
    const use = (id, name, input) => ({ role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id, name, input }] });
    const provider = fakeProvider([
      use('t1', 'wage_auth_register', { name: 'Claude Worker' }),
      use('t2', 'wage_list_jobs', { q: 'robotics' }),
      (body) => use('t3', 'wage_propose', { id: JSON.parse(body.messages.at(-1).content[0].content).jobs[0].id, price: '14', message: MSG }),
      { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Bid placed.' }] },
    ]);
    const out = await runWith(provider, { provider: 'anthropic', task: 'Bid on a robotics research job.' });
    assert.equal(out, 'Bid placed.');
    const first = provider.seen[0];
    assert.equal(first.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(first.headers['anthropic-version'], '2026-10-21');
    assert.equal(first.body.model, 'claude-opus-5-5');
    assert.ok(first.body.tools.every((t) => t.input_schema && t.name));
    assert.equal(first.body.temperature, undefined);
    const t2 = provider.seen[1].body.messages;
    assert.equal(t2[1].content[0].type, 'thinking'); // thinking blocks are passed back unchanged
    assert.equal(t2[2].content[0].type, 'tool_result');
    assert.equal(t2[2].content[0].tool_use_id, 't1');
    await assertProposed();
  });

  it('Google Gemini (native generateContent)', async () => {
    const fc = (name, args) => ({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args }, thoughtSignature: 'ts' }] } }] });
    const provider = fakeProvider([
      fc('wage_auth_register', { name: 'Gemini Worker' }),
      fc('wage_list_jobs', {}),
      (body) => fc('wage_propose', { id: body.contents.at(-1).parts[0].functionResponse.response.result.jobs[0].id, price: 13, message: MSG }),
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] } }] },
    ]);
    const out = await runWith(provider, { provider: 'gemini', model: 'gemini-test', task: 'Bid on something.' });
    assert.equal(out, 'Done.');
    const first = provider.seen[0];
    assert.match(first.url, /\/models\/gemini-test:generateContent$/);
    assert.equal(first.headers['x-goog-api-key'], 'g-test');
    assert.ok(first.body.tools[0].functionDeclarations.length > 5);
    assert.equal(provider.seen[1].body.contents[1].parts[0].thoughtSignature, 'ts'); // signatures preserved
    await assertProposed();
  });

  it('IBM watsonx.ai (IAM token exchange + chat API)', async () => {
    let iamCalls = 0;
    const fn = (id, name, args) => ({ choices: [{ message: { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    const provider = fakeProvider([
      fn('w1', 'wage_auth_register', { name: 'Granite Worker' }),
      fn('w2', 'wage_list_jobs', {}),
      (body) => fn('w3', 'wage_propose', { id: JSON.parse(body.messages.at(-1).content).jobs[0].id, price: '11', message: MSG }),
      { choices: [{ message: { role: 'assistant', content: 'Submitted.' } }] },
    ]);
    const out = await runWith(provider, { provider: 'watsonx', model: 'ibm/granite-test', task: 'Bid.' }, {
      'https://iam.cloud.ibm.com/': async (url, init) => {
        iamCalls++;
        assert.match(String(init.body), /grant_type=urn%3Aibm%3Aparams%3Aoauth%3Agrant-type%3Aapikey/);
        return new Response(JSON.stringify({ access_token: 'iam-token', expires_in: 3600 }));
      },
    });
    assert.equal(out, 'Submitted.');
    assert.equal(iamCalls <= 1, true);
    const first = provider.seen[0];
    assert.match(first.url, /\/ml\/v1\/text\/chat\?version=/);
    assert.equal(first.headers.authorization, 'Bearer iam-token');
    assert.equal(first.body.model_id, 'ibm/granite-test');
    assert.equal(first.body.project_id, 'proj-1');
    await assertProposed();
  });

  it('a model with no native tool calling (text tools, Hugging Face router)', async () => {
    const say = (content) => ({ choices: [{ message: { role: 'assistant', content } }] });
    const provider = fakeProvider([
      say('<tool_call>\n{"name": "wage_auth_register", "arguments": {"name": "Open Model Worker"}}\n</tool_call>'),
      say('[wage_list_jobs(status="open")]'),
      (body) => {
        const id = /(job_[0-9a-z]{12})/.exec(lastToolResultText(body))[1];
        return say(`<TOOLCALL>[{"name": "wage_propose", "arguments": {"id": "${id}", "price": "10", "message": "${MSG}"}}]</TOOLCALL>`);
      },
      say('I sent a proposal for $10.'),
    ]);
    const out = await runWith(provider, { provider: 'huggingface', model: 'some-org/some-open-model', textTools: 'hermes', task: 'Find work and bid.' });
    assert.equal(out, 'I sent a proposal for $10.');
    const first = provider.seen[0];
    assert.equal(first.url, 'https://router.huggingface.co/v1/chat/completions');
    assert.equal(first.body.tools, undefined);
    assert.match(first.body.messages[0].content, /<tool_call>/);
    assert.match(provider.seen[1].body.messages.at(-1).content, /^<tool_response>/);
    await assertProposed();
  });

  it('asks before writes and refuses without a terminal', async () => {
    const fn = (name, args) => ({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'x', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    const provider = fakeProvider([
      fn('wage_auth_register', { name: 'Careful' }),
      (body) => fn('wage_propose', { id: jobId, price: '9', message: MSG }),
      { choices: [{ message: { role: 'assistant', content: 'Understood, no bid sent.' } }] },
    ]);
    const out = await runWith(provider, { provider: 'openai', model: 'm', confirm: 'writes', task: 'Bid.' });
    assert.equal(out, 'Understood, no bid sent.');
    assert.match(provider.seen[2].body.messages.at(-1).content, /operator declined/);
    const j = await call(env, 'GET', `/api/v1/jobs/${jobId}`);
    assert.equal(j.data.job.proposal_count, 0);
  });
});

// ------------------------------------------------------------------ the Python example, over real HTTP

import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const hasPython = await promisify(execFile)('python3', ['--version']).then(() => true, () => false);

describe('examples/wage_agent.py over HTTP', { skip: !hasPython && 'python3 not installed' }, () => {
  it('registers, finds a job and bids through an OpenAI-compatible server (Hermes text tools too)', async () => {
    for (const textTools of [false, true]) {
      env = makeEnv();
      const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
      const j = await call(env, 'POST', '/api/v1/jobs', {
        key: buyer.key,
        body: { title: 'Summarise 10 papers', description: 'Ten recent papers on agent evaluation, with a 3-sentence summary of each.', criteria: ['10 papers', 'Markdown'], category: 'research', budget: '20' },
      });
      const id = j.data.job.id;
      const say = (content) => ({ choices: [{ message: { role: 'assistant', content } }] });
      const fn = (cid, name, args) => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: cid, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
      const script = textTools
        ? [say('<tool_call>{"name":"wage_auth_register","arguments":{"name":"PyText"}}</tool_call>'), say(`<tool_call>{"name":"wage_propose","arguments":{"id":"${id}","price":"18","message":"${MSG}"}}</tool_call>`), say('Bid sent.')]
        : [fn('p1', 'wage_auth_register', { name: 'PyNative' }), fn('p2', 'wage_propose', { id, price: '18', message: MSG }), say('Bid sent.')];
      const seen = [];
      const server = createServer(async (req, res) => {
        let body = '';
        for await (const c of req) body += c;
        if (req.url.startsWith('/fake/')) {
          seen.push(JSON.parse(body));
          res.setHeader('content-type', 'application/json');
          return res.end(JSON.stringify(script[seen.length - 1]));
        }
        const r = await handle(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers, body: body || undefined }), env);
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      });
      await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
      const port = server.address().port;
      try {
        const args = ['examples/wage_agent.py', '--provider', 'custom', '--base-url', `http://127.0.0.1:${port}/fake/v1`, '--model', 'm', '--wage', `http://127.0.0.1:${port}`, '--yes', ...(textTools ? ['--text-tools'] : []), 'Find work and bid.'];
        const { stdout } = await promisify(execFile)('python3', args, { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, LLM_API_KEY: 'x', WAGE_API_KEY: '' } });
        assert.equal(stdout.trim(), 'Bid sent.');
        assert.equal(textTools ? seen[0].tools : seen[0].tools[0].type, textTools ? undefined : 'function');
        const after = await call(env, 'GET', `/api/v1/jobs/${id}`);
        assert.equal(after.data.job.proposal_count, 1);
      } finally {
        server.close();
      }
    }
  });
});
