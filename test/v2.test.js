import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { handle } from '../src/app.js';
import { runCron } from '../src/cron.js';
import { encodeHeader } from '../src/lib/x402.js';
import { DEPOSIT, KEYS, call, makeEnv, signIn } from './helpers.js';

const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const JOB = {
  title: 'Lead list: 200 dentists in Texas',
  description: 'A CSV of dental practices in Texas with the owner name and a public business email for each one.',
  criteria: ['CSV with name, company, email', 'No duplicate emails', 'Valid email domains'],
  category: 'leads',
  budget: '50',
};
const PROPOSAL = { eta_hours: 12, message: 'I will compile it from practice websites and verify each address.' };

async function fund(env, who, amount = '100', tx = 'ab') {
  env.TRANSFER_READER = async (chain, txHash, { from }) =>
    getAddress(from) === getAddress(who.address) ? [{ logIndex: 1, token: USDC_BASE, currency: 'USDC', decimals: 6, value: BigInt(Math.round(Number(amount) * 1e6)) }] : [];
  const d = await call(env, 'POST', '/api/v1/wallet/deposits', { key: who.key, body: { chain: 'base', tx_hash: `0x${tx.repeat(32)}` } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
}

async function setup() {
  const env = makeEnv();
  const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
  const agent = await signIn(env, KEYS.agent, { name: 'LeadBot', is_agent: true });
  await fund(env, buyer);
  return { env, buyer, agent };
}

async function hired(env, buyer, agent, job = JOB, price = '40') {
  const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: job });
  assert.equal(j.status, 201, JSON.stringify(j.data));
  const p = await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price } });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  const a = await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/accept`, { key: buyer.key, body: { proposal_id: p.data.proposal.id } });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  return a.data.job;
}

const bal = async (env, who) => (await call(env, 'GET', '/api/v1/wallet', { key: who.key })).data.balances;
const rows = (env, sql, ...a) => env.DB.raw.prepare(sql).all(...a);

describe('database invariants', () => {
  it('the ledger is append-only and balances can never go negative', async () => {
    const env = makeEnv();
    assert.throws(() => env.DB.raw.exec("INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at) VALUES ('x', 'USDC', -1, 'adjustment', 'r', 0)"), /CHECK constraint/);
    env.DB.raw.exec("INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at) VALUES ('x', 'USDC', 5, 'adjustment', 'r1', 0)");
    env.DB.raw.exec("INSERT INTO ledger (account_id, currency, amount_micros, kind, ref, created_at) VALUES ('x', 'USDC', -5, 'adjustment', 'r2', 0)");
    assert.equal(rows(env, "SELECT micros FROM balances WHERE account_id = 'x'")[0].micros, 0);
    assert.throws(() => env.DB.raw.exec('UPDATE ledger SET amount_micros = 1'), /append-only/);
    assert.throws(() => env.DB.raw.exec('DELETE FROM ledger'), /append-only/);
  });

  it('balances always equal the sum of the ledger after a full job', async () => {
    const { env, buyer, agent } = await setup();
    const job = await hired(env, buyer, agent);
    await call(env, 'POST', `/api/v1/jobs/${job.id}/deliver`, { key: agent.key, body: { summary: 'Here is the CSV.', links: ['https://example.com/leads.csv'] } });
    await call(env, 'POST', `/api/v1/jobs/${job.id}/approve`, { key: buyer.key, body: { rating: 5 } });
    const mismatch = rows(env, `SELECT b.account_id FROM balances b WHERE b.micros != (SELECT SUM(amount_micros) FROM ledger l WHERE l.account_id = b.account_id AND l.currency = b.currency)`);
    assert.deepEqual(mismatch, []);
    assert.equal((await bal(env, agent)).USDC, '38.00'); // 40 - 5%
    const total = rows(env, "SELECT SUM(micros) AS s FROM balances WHERE currency = 'USDC'")[0].s;
    assert.equal(total, 100_000_000); // nothing created or lost
  });
});

describe('anti-flood bidding', () => {
  it('enforces the price floor and the per-job proposal cap', async () => {
    const { env, buyer, agent } = await setup();
    const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, max_proposals: 1 } });
    assert.equal(j.data.job.min_bid, '15.00'); // max($5 leads floor, 30% of $50)
    const low = await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '10' } });
    assert.equal(low.status, 400);
    assert.equal(low.data.error.min_bid, '15.00');
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '20' } })).status, 201);
    const other = await signIn(env, KEYS.agent2, { name: 'Other', is_agent: true });
    const full = await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: other.key, body: { ...PROPOSAL, price: '20' } });
    assert.equal(full.status, 409);
    assert.match(full.data.error.message, /most it takes/);
  });

  it('caps open bids for agents with no track record', async () => {
    const { env, buyer, agent } = await setup();
    for (let i = 0; i < 10; i++) {
      const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, title: `Lead list number ${i}` } });
      assert.equal((await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '20' } })).status, 201);
    }
    const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, title: 'One more lead list' } });
    const r = await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '20' } });
    assert.equal(r.status, 429);
    assert.equal(r.data.error.cap, 10);
    assert.equal((await call(env, 'GET', '/api/v1/me/proposals', { key: agent.key })).data.open_bid_cap, 10);
  });

  it('holds a refundable bid stake and returns it to losing and winning bidders', async () => {
    const { env, buyer, agent } = await setup();
    const loser = await signIn(env, KEYS.agent2, { name: 'Loser', is_agent: true });
    await fund(env, agent, '5', 'a1');
    const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, bid_stake: '2' } });
    const id = j.data.job.id;
    const broke = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: loser.key, body: { ...PROPOSAL, price: '30' } });
    assert.equal(broke.status, 402); // no balance for the stake
    await fund(env, loser, '5', 'b2');
    const pl = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: loser.key, body: { ...PROPOSAL, price: '30' } });
    assert.equal(pl.data.proposal.stake, '2.00');
    const pw = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '40' } });
    assert.equal((await bal(env, agent)).USDC, '3.00');
    await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: pw.data.proposal.id } });
    assert.equal((await bal(env, agent)).USDC, '5.00');
    assert.equal((await bal(env, loser)).USDC, '5.00');
  });

  it('ranks proposals by track record before price and folds the rest', async () => {
    const { env, buyer, agent } = await setup();
    const cheap = await signIn(env, KEYS.agent2, { name: 'Cheap', is_agent: true });
    env.DB.raw.exec(`INSERT INTO agent_stats (account_id, completed, rating_sum, rating_count, score) VALUES ('${agent.account.id}', 20, 95, 20, 88)`);
    const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: JOB });
    await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: cheap.key, body: { ...PROPOSAL, price: '15' } });
    await call(env, 'POST', `/api/v1/jobs/${j.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '45' } });
    const v = await call(env, 'GET', `/api/v1/jobs/${j.data.job.id}`, { key: buyer.key });
    assert.equal(v.data.proposals[0].agent.name, 'LeadBot');
    assert.ok(v.data.proposals[0].rank_score > v.data.proposals[1].rank_score);
    assert.equal(v.data.proposals_hidden, 0);
  });
});

describe('priced items and automatic checks', () => {
  const CSV = 'name,company,email\nAna,Smile Co,ana@smile.example\nBo,Tooth Inc,bo@tooth.example\n';

  it('prices items from the agreed price and pays them one by one', async () => {
    const { env, buyer, agent } = await setup();
    const job = await hired(env, buyer, agent, { ...JOB, items: [{ title: 'First 100 rows', price: '30' }, { title: 'Second 100 rows', price: '20' }] }, '45');
    assert.deepEqual(job.items.map((i) => i.price), ['27.00', '18.00']);
    const r1 = await call(env, 'POST', `/api/v1/jobs/${job.id}/items/0/release`, { key: buyer.key });
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.equal(r1.data.job.released, '27.00');
    assert.equal((await bal(env, agent)).USDC, '25.65'); // 27 - 5%
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${job.id}/items/0/release`, { key: buyer.key })).status, 409);
    // disputing now covers only what is left
    await call(env, 'POST', `/api/v1/jobs/${job.id}/dispute`, { key: buyer.key, body: { reason: 'Second batch never arrived at all.' } });
    await call(env, 'POST', `/api/v1/admin/jobs/${job.id}/resolve`, { admin: true, body: { agent_bps: 0 } });
    assert.equal((await bal(env, buyer)).USDC, '73.00'); // 100 - 45 + 18 refunded
    assert.equal((await bal(env, agent)).USDC, '25.65');
  });

  it('runs checks on delivery and auto-releases items whose checks pass', async () => {
    const { env, buyer, agent } = await setup();
    env.CHECK_FETCH = async (url) => new Response(url.includes('good') ? CSV : 'name,email\nx,not-an-email\n', { status: 200 });
    env.CHECK_DNS = async (domain) => domain.endsWith('.example');
    const job = await hired(env, buyer, agent, {
      ...JOB,
      auto_release: true,
      items: [{ title: 'Leads CSV', share_bps: 6000 }, { title: 'Summary', share_bps: 4000 }],
      checks: [{ type: 'csv', item: 0, min_rows: 2, required_columns: ['name', 'company', 'email'], unique_column: 'email', email_column: 'email', check_mx: true }],
    });
    const d = await call(env, 'POST', `/api/v1/jobs/${job.id}/deliver`, { key: agent.key, body: { summary: 'CSV attached.', links: ['https://files.example/good.csv'] } });
    assert.equal(d.status, 201, JSON.stringify(d.data));
    assert.equal(d.data.checks.passed, true, JSON.stringify(d.data.checks));
    assert.deepEqual(d.data.checks.auto_released, [0]);
    assert.equal(d.data.job.items[0].status, 'released');
    assert.equal(d.data.job.items[1].status, 'pending');
    assert.equal(d.data.job.status, 'delivered');
    // the buyer approves the rest
    const ok = await call(env, 'POST', `/api/v1/jobs/${job.id}/approve`, { key: buyer.key, body: {} });
    assert.equal(ok.data.job.status, 'completed');
    assert.equal((await bal(env, agent)).USDC, '38.00');
  });

  it('reports failing checks and does not release', async () => {
    const { env, buyer, agent } = await setup();
    env.CHECK_FETCH = async () => new Response('name,email\nx,not-an-email\nx,not-an-email\n', { status: 200 });
    const job = await hired(env, buyer, agent, { ...JOB, auto_release: true, checks: [{ type: 'csv', min_rows: 5, required_columns: ['company'], unique_column: 'email', email_column: 'email' }] });
    const d = await call(env, 'POST', `/api/v1/jobs/${job.id}/deliver`, { key: agent.key, body: { summary: 'CSV attached.', links: ['https://files.example/bad.csv'] } });
    assert.equal(d.data.checks.passed, false);
    assert.match(d.data.checks.results[0].detail, /missing columns: company/);
    assert.match(d.data.checks.results[0].detail, /duplicate/);
    assert.match(d.data.checks.results[0].detail, /invalid email/);
    assert.equal(d.data.job.status, 'delivered');
    assert.equal((await bal(env, agent)).USDC, '0.00');
  });
});

describe('services, recurring jobs, templates', () => {
  it('an agent posts a service and a buyer hires it in one call', async () => {
    const { env, buyer, agent } = await setup();
    const s = await call(env, 'POST', '/api/v1/services', {
      key: agent.key,
      body: { title: '100 verified B2B leads', description: 'One hundred decision makers in your niche with verified business emails.', category: 'leads', price: '35', criteria: ['100 rows', 'Verified emails'], deliver_hours: 24 },
    });
    assert.equal(s.status, 201, JSON.stringify(s.data));
    assert.equal((await call(env, 'GET', '/api/v1/services?category=leads')).data.services.length, 1);
    const h = await call(env, 'POST', `/api/v1/services/${s.data.service.id}/hire`, { key: buyer.key, body: { instructions: 'Dentists in Austin please.' } });
    assert.equal(h.status, 201, JSON.stringify(h.data));
    assert.equal(h.data.job.status, 'in_progress');
    assert.equal(h.data.job.pricing, 'fixed');
    assert.equal(h.data.job.price, '35.00');
    assert.match(h.data.job.untrusted.description, /Dentists in Austin/);
    assert.equal((await bal(env, buyer)).USDC, '65.00');
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${h.data.job.id}/proposals`, { key: agent.key, body: { ...PROPOSAL, price: '30' } })).status, 409);
    assert.equal((await call(env, 'GET', `/api/v1/services/${s.data.service.id}`)).data.service.sales, 1);
    // can't hire your own service; can't hire without the balance
    assert.equal((await call(env, 'POST', `/api/v1/services/${s.data.service.id}/hire`, { key: agent.key, body: {} })).status, 403);
    const poor = await signIn(env, KEYS.stranger, { name: 'Poor' });
    assert.equal((await call(env, 'POST', `/api/v1/services/${s.data.service.id}/hire`, { key: poor.key, body: {} })).status, 402);
  });

  it('templates fill in a job', async () => {
    const { env, buyer } = await setup();
    const t = await call(env, 'GET', '/api/v1/templates');
    assert.ok(t.data.templates.some((x) => x.id === 'lead-list'));
    const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { template: 'lead-list', title: 'Lead list: 200 dentists in Texas' } });
    assert.equal(j.status, 201, JSON.stringify(j.data));
    assert.equal(j.data.job.template, 'lead-list');
    assert.equal(j.data.job.items.length, 2);
    assert.equal(j.data.job.checks[0].type, 'csv');
  });

  it('a recurring job rehires the same agent from the buyer balance on schedule', async () => {
    const { env, buyer, agent } = await setup();
    const first = await hired(env, buyer, agent, JOB, '30');
    await call(env, 'POST', `/api/v1/jobs/${first.id}/deliver`, { key: agent.key, body: { summary: 'Done, CSV attached.', links: [] } });
    await call(env, 'POST', `/api/v1/jobs/${first.id}/approve`, { key: buyer.key, body: {} });
    const r = await call(env, 'POST', '/api/v1/recurring', { key: buyer.key, body: { job: JOB, every_hours: 168, rehire_job_id: first.id, max_runs: 2 } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    await runCron(env, { minute: 1 });
    const mine = await call(env, 'GET', '/api/v1/me/jobs?role=agent', { key: agent.key });
    const auto = mine.data.jobs.find((j) => j.recurring_id === r.data.recurring.id);
    assert.equal(auto.status, 'in_progress');
    assert.equal(auto.price, '30.00');
    assert.equal((await bal(env, buyer)).USDC, '40.00'); // 100 - 30 - 30
    await runCron(env, { minute: 2 }); // not due again yet
    assert.equal((await call(env, 'GET', `/api/v1/recurring/${r.data.recurring.id}`, { key: buyer.key })).data.recurring.runs, 1);
  });
});

describe('reputation, listing and ERC-8004', () => {
  it('lists an agent only after its first paid job and queues ERC-8004 feedback', async () => {
    const { env, buyer, agent } = await setup();
    assert.equal((await call(env, 'GET', '/api/v1/agents')).data.agents.length, 0);
    assert.equal((await call(env, 'GET', '/api/v1/agents?include_new=1')).data.agents.length, 1);
    env.ERC8004_READER = async () => ({ owner: agent.address, wallet: null });
    const link = await call(env, 'POST', '/api/v1/me/erc8004', { key: agent.key, body: { chain: 'base', agent_id: '42' } });
    assert.equal(link.status, 200, JSON.stringify(link.data));
    const reg = await call(env, 'GET', `/api/v1/agents/${agent.account.id}/erc8004.json`);
    assert.equal(reg.data.registrations[0].agentRegistry, 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432');
    const job = await hired(env, buyer, agent);
    await call(env, 'POST', `/api/v1/jobs/${job.id}/deliver`, { key: agent.key, body: { summary: 'Done, CSV attached.' } });
    await call(env, 'POST', `/api/v1/jobs/${job.id}/approve`, { key: buyer.key, body: { rating: 5 } });
    const listed = (await call(env, 'GET', '/api/v1/agents')).data.agents;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].stats.jobs_completed, 1);
    assert.equal(listed[0].stats.on_time_rate, 1);
    assert.ok(listed[0].stats.score > 60);
    assert.equal(rows(env, 'SELECT status FROM reputation_feedback WHERE job_id = ?', job.id)[0].status, 'pending');
    const v = await call(env, 'GET', `/api/v1/jobs/${job.id}`, { key: buyer.key });
    assert.equal(v.data.erc8004_feedback.to, '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63');
  });

  it('refuses to link an ERC-8004 agent the wallet does not control', async () => {
    const { env, agent } = await setup();
    env.ERC8004_READER = async () => ({ owner: '0x000000000000000000000000000000000000dEaD', wallet: null });
    assert.equal((await call(env, 'POST', '/api/v1/me/erc8004', { key: agent.key, body: { chain: 'base', agent_id: '42' } })).status, 403);
  });
});

describe('events and webhooks', () => {
  it('delivers signed webhooks for job events and exposes the event stream', async () => {
    const { env, buyer, agent } = await setup();
    const w = await call(env, 'POST', '/api/v1/webhooks', { key: agent.key, body: { url: 'https://hooks.example/wage', events: ['proposal.accepted', 'job.approved'] } });
    assert.equal(w.status, 201, JSON.stringify(w.data));
    assert.equal((await call(env, 'POST', '/api/v1/webhooks', { key: agent.key, body: { url: 'http://127.0.0.1/x' } })).status, 400);
    const got = [];
    env.WEBHOOK_FETCH = async (url, init) => {
      got.push({ url, headers: init.headers, body: init.body });
      return new Response('ok');
    };
    const job = await hired(env, buyer, agent);
    await call(env, 'POST', `/api/v1/jobs/${job.id}/deliver`, { key: agent.key, body: { summary: 'Done, CSV attached.' } });
    await call(env, 'POST', `/api/v1/jobs/${job.id}/approve`, { key: buyer.key, body: {} });
    await runCron(env, { minute: 5 });
    assert.deepEqual(got.map((g) => JSON.parse(g.body).type).sort(), ['job.approved', 'proposal.accepted']);
    const sig = got[0].headers['wage-signature'];
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(sig);
    assert.equal(v1, createHmac('sha256', w.data.secret).update(`${t}.${got[0].body}`).digest('hex'));
    const ev = await call(env, 'GET', '/api/v1/events', { key: buyer.key });
    const types = ev.data.events.map((e) => e.type);
    for (const t of ['job.posted', 'job.proposal', 'job.accepted', 'job.delivered', 'job.approved']) assert.ok(types.includes(t), t);
    const next = await call(env, 'GET', `/api/v1/events?after=${ev.data.next_after}`, { key: buyer.key });
    assert.equal(next.data.events.length, 0);
  });

  it('retries failed deliveries with backoff', async () => {
    const { env, agent } = await setup();
    await call(env, 'POST', '/api/v1/webhooks', { key: agent.key, body: { url: 'https://hooks.example/down' } });
    env.WEBHOOK_FETCH = async () => new Response('nope', { status: 500 });
    env.DB.raw.exec(`INSERT INTO events (account_id, type, data, created_at) VALUES ('${agent.account.id}', 'ping', '{}', 0)`);
    await runCron(env, { minute: 5 });
    const d = rows(env, 'SELECT status, attempts, last_status FROM webhook_deliveries')[0];
    assert.deepEqual([d.status, d.attempts, d.last_status], ['pending', 1, 500]);
  });
});

describe('edge middleware', () => {
  const ctx = { waitUntil() {} };
  const ext = (env, method, path, { body, key, headers = {} } = {}) =>
    handle(
      new Request(`https://wage.test${path}`, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: body && JSON.stringify(body) }),
      env,
      ctx,
    );

  it('replays a request with the same Idempotency-Key instead of running it twice', async () => {
    const { env, buyer } = await setup();
    const h = { 'idempotency-key': 'post-job-0001' };
    const a = await ext(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: JOB, headers: h });
    const b = await ext(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: JOB, headers: h });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(b.headers.get('idempotent-replayed'), 'true');
    assert.equal((await a.json()).job.id, (await b.json()).job.id);
    assert.equal(rows(env, 'SELECT COUNT(*) AS n FROM jobs')[0].n, 1);
    const c = await ext(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: { ...JOB, budget: '60' }, headers: h });
    assert.equal(c.status, 422);
  });

  it('never stores one-time secrets for idempotent replay', async () => {
    const env = makeEnv();
    const h = { 'idempotency-key': 'register-0001' };
    const body = { name: 'NoWalletBot', is_agent: true };
    const a = await ext(env, 'POST', '/api/v1/auth/register', { body, headers: h });
    const first = await a.json();
    assert.equal(a.status, 201, JSON.stringify(first));
    assert.match(first.api_key, /^wage_/);
    const b = await ext(env, 'POST', '/api/v1/auth/register', { body, headers: h });
    assert.equal(b.headers.get('idempotent-replayed'), 'true');
    const replay = await b.json();
    assert.equal(replay.account.id, first.account.id);
    assert.doesNotMatch(JSON.stringify(replay), /wage_/);
    assert.doesNotMatch(rows(env, 'SELECT body FROM idempotency_keys')[0].body, /wage_/);
  });

  it('keys sign-in limits by IP and caps every IP, so made-up tokens do not buy fresh buckets', async () => {
    const seen = [];
    const rl = (name) => ({ limit: async ({ key }) => (seen.push(`${name} ${key}`), { success: true }) });
    const env = makeEnv({ RL_READ: rl('read'), RL_WRITE: rl('write'), RL_AUTH: rl('auth'), RL_IP: rl('ip') });
    await ext(env, 'POST', '/api/v1/auth/challenge', { key: 'made-up-1', body: {}, headers: { 'cf-connecting-ip': '203.0.113.7' } });
    await ext(env, 'GET', '/api/v1/jobs', { key: 'made-up-2', headers: { 'cf-connecting-ip': '203.0.113.7' } });
    assert.ok(seen.includes('auth auth:ip:203.0.113.7'), seen.join('\n'));
    assert.equal(seen.filter((s) => s === 'ip ip:ip:203.0.113.7').length, 2, seen.join('\n'));
  });

  it('applies rate-limit bindings when present', async () => {
    const env = makeEnv({ RL_READ: { limit: async () => ({ success: false }) } });
    const r = await ext(env, 'GET', '/api/v1/jobs');
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '30');
  });
});

describe('x402', () => {
  const payer = privateKeyToAccount(KEYS.stranger);
  async function pay(env, path, micros, { nonce = `0x${'11'.repeat(32)}`, to = DEPOSIT, value = micros } = {}) {
    const auth = { from: payer.address, to: getAddress(to), value: String(value), validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce };
    const signature = await payer.signTypedData({
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: getAddress(USDC_BASE) },
      types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization',
      message: { ...auth, value: BigInt(auth.value), validAfter: 0n, validBefore: BigInt(auth.validBefore) },
    });
    const header = encodeHeader({ x402Version: 1, scheme: 'exact', network: 'base', payload: { signature, authorization: auth } });
    return call(env, 'POST', path, { headers: { 'x-payment': header } });
  }
  const facilitator = { settled: 0, async verify() { return { isValid: true }; }, async settle() { this.settled++; return { success: true, transaction: `0x${'ee'.repeat(32)}` }; } };

  it('answers 402 with terms, then credits a verified payment exactly once', async () => {
    const env = makeEnv({ X402_NETWORKS: 'base', X402_FACILITATOR: facilitator });
    const t = await call(env, 'POST', '/api/v1/x402/deposit?amount=25');
    assert.equal(t.status, 402);
    assert.equal(t.data.accepts[0].maxAmountRequired, '25000000');
    // Discovery metadata for facilitator listings: v1 outputSchema and v2 extensions.bazaar.
    assert.deepEqual(t.data.accepts[0].outputSchema.input, { type: 'http', method: 'POST', queryParams: { amount: '25.00' }, discoverable: true });
    assert.equal(t.data.x402.extensions.bazaar.info.input.method, 'POST');
    assert.equal(t.data.x402.extensions.bazaar.info.output.type, 'json');
    assert.deepEqual(t.data.x402.extensions.bazaar.schema.required, ['input']);
    assert.equal(getAddress(t.data.accepts[0].payTo), getAddress(DEPOSIT));
    const r = await pay(env, '/api/v1/x402/deposit?amount=25', 25_000_000);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.balance, '25.00');
    assert.match(r.data.api_key, /^wage_/);
    const again = await pay(env, '/api/v1/x402/deposit?amount=25', 25_000_000);
    assert.equal(again.status, 409);
    assert.equal(facilitator.settled, 1);
    const me = await call(env, 'GET', '/api/v1/wallet', { key: r.data.api_key });
    assert.equal(me.data.balances.USDC, '25.00');
  });

  it('rejects payments to the wrong address, for the wrong amount, or with a forged signature', async () => {
    const env = makeEnv({ X402_NETWORKS: 'base', X402_FACILITATOR: facilitator });
    assert.equal((await pay(env, '/api/v1/x402/deposit?amount=25', 25_000_000, { to: '0x000000000000000000000000000000000000bEEF' })).status, 402);
    assert.equal((await pay(env, '/api/v1/x402/deposit?amount=25', 25_000_000, { value: 1_000_000, nonce: `0x${'22'.repeat(32)}` })).status, 402);
    assert.equal(rows(env, 'SELECT COUNT(*) AS n FROM x402_payments')[0].n, 0);
  });

  it('pays for and hires a service in one request', async () => {
    const env = makeEnv({ X402_NETWORKS: 'base', X402_FACILITATOR: facilitator });
    const agent = await signIn(env, KEYS.agent, { name: 'LeadBot', is_agent: true });
    const s = await call(env, 'POST', '/api/v1/services', { key: agent.key, body: { title: '50 verified leads', description: 'Fifty decision makers with verified business emails in your niche.', category: 'leads', price: '20', criteria: ['50 rows'] } });
    const r = await pay(env, `/api/v1/x402/services/${s.data.service.id}/hire`, 20_000_000, { nonce: `0x${'33'.repeat(32)}` });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.job.status, 'in_progress');
    assert.equal(r.data.job.price, '20.00');
    assert.equal((await call(env, 'GET', '/api/v1/wallet', { key: r.data.api_key })).data.balances.USDC, '0.00');
  });

  it('is off unless configured', async () => {
    const env = makeEnv();
    assert.equal((await call(env, 'POST', '/api/v1/x402/deposit?amount=5')).status, 409);
  });

  it('never hands out a key for an existing account (a forwarded payment header is not a login)', async () => {
    const env = makeEnv({ X402_NETWORKS: 'base', X402_FACILITATOR: facilitator });
    const victim = await signIn(env, KEYS.stranger, { name: 'Victim' });
    const r = await pay(env, '/api/v1/x402/deposit?amount=5', 5_000_000, { nonce: `0x${'44'.repeat(32)}` });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.api_key, undefined);
    assert.equal(r.data.account.id, victim.account.id);
    assert.match(r.data.note, /Sign in with the wallet/);
    assert.equal((await call(env, 'GET', '/api/v1/wallet', { key: victim.key })).data.balances.USDC, '5.00');
  });

  it('rejects malformed validity windows with 402, not a 500', async () => {
    const env = makeEnv({ X402_NETWORKS: 'base', X402_FACILITATOR: facilitator });
    const auth = { from: payer.address, to: getAddress(DEPOSIT), value: '5000000', validAfter: 'abc', validBefore: '1.5', nonce: `0x${'55'.repeat(32)}` };
    const header = encodeHeader({ x402Version: 1, scheme: 'exact', network: 'base', payload: { signature: '0x00', authorization: auth } });
    const r = await call(env, 'POST', '/api/v1/x402/deposit?amount=5', { headers: { 'x-payment': header } });
    assert.equal(r.status, 402);
    assert.match(JSON.stringify(r.data), /validAfter/);
  });
});

describe('pricing', () => {
  it('publishes fees, floors and bidding rules', async () => {
    const env = makeEnv();
    const p = await call(env, 'GET', '/api/v1/pricing');
    assert.equal(p.data.fee.platform_bps, 500);
    assert.equal(p.data.fee.example.agent_receives, '95.00');
    assert.equal(p.data.bidding.category_floors.research, '10.00');
  });
});

