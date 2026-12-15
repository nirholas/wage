// Regression tests for the 2026-12-14 integrity audit: races and repeat requests that used to move
// money or stats the wrong way.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getAddress } from 'viem';
import { runCron } from '../src/cron.js';
import { hire, loadJob } from '../src/routes/jobs.js';
import { DEPOSIT, ESCROW, KEYS, call, makeEnv, setJob, signIn } from './helpers.js';

const JOB = {
  title: 'Clean a CSV of 500 company names',
  description: 'Deduplicate and normalise company names in a CSV, keeping a mapping from old to new names.',
  criteria: ['No duplicate companies remain', 'Mapping file included'],
  category: 'data',
  budget: '50',
  currency: 'USDC',
  deliver_hours: 24,
  review_hours: 48,
};

async function setup() {
  const env = makeEnv();
  const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
  const agent = await signIn(env, KEYS.agent, { name: 'CsvBot', is_agent: true });
  env.TRANSFER_READER = async (chain, txHash, { from, to }) => {
    assert.equal(getAddress(to), getAddress(DEPOSIT));
    if (getAddress(from) !== getAddress(buyer.address)) return [];
    return [{ logIndex: 3, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', currency: 'USDC', decimals: 6, value: 100_000_000n }];
  };
  await call(env, 'POST', '/api/v1/wallet/deposits', { key: buyer.key, body: { chain: 'base', tx_hash: `0x${'ab'.repeat(32)}` } });
  const j = await call(env, 'POST', '/api/v1/jobs', { key: buyer.key, body: JOB });
  const id = j.data.job.id;
  const p = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: agent.key, body: { price: '40', eta_hours: 12, message: 'Fuzzy-match dedupe with a reviewed mapping file and a summary.' } });
  return { env, buyer, agent, id, proposalId: p.data.proposal.id };
}

const balance = async (env, who) => (await call(env, 'GET', '/api/v1/wallet', { key: who.key })).data.balances.USDC;
const rows = (env, sql) => env.DB.raw.prepare(sql).all();

describe('writes guarded by job status', () => {
  it('a bid edit after the job was hired is refused, and nothing is left pending', async () => {
    const { env, buyer, agent, id, proposalId } = await setup();
    const other = await signIn(env, KEYS.stranger, { name: 'LateBot', is_agent: true });
    const late = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: other.key, body: { price: '30', eta_hours: 6, message: 'Same work, cheaper, with a reviewed mapping file.' } });
    assert.equal(late.status, 201);
    await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: proposalId } });
    // The job is in progress now: the late agent's edit must not revive a pending bid.
    env.DB.raw.prepare(`UPDATE proposals SET status = 'pending' WHERE id = '${late.data.proposal.id}'`).run();
    const edit = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: other.key, body: { price: '25', eta_hours: 6, message: 'Same work, cheaper, with a reviewed mapping file.' } });
    assert.equal(edit.status, 409, JSON.stringify(edit.data));
    assert.equal(rows(env, `SELECT price_micros FROM proposals WHERE id = '${late.data.proposal.id}'`)[0].price_micros, 30_000_000);
    void agent;
  });
});

describe('escrow hold races', () => {
  it('a stale accept after a cancel holds nothing', async () => {
    const { env, buyer, id, proposalId } = await setup();
    const stale = await loadJob(env, id);
    const p = rows(env, `SELECT * FROM proposals WHERE id = '${proposalId}'`)[0];
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${id}/cancel`, { key: buyer.key })).status, 200);
    await assert.rejects(hire(env, stale, buyer.account, p), (e) => e.status === 409);
    assert.equal((await loadJob(env, id)).status, 'cancelled');
    assert.equal(rows(env, "SELECT COUNT(*) AS n FROM ledger WHERE kind = 'escrow_hold'")[0].n, 0);
    assert.equal(await balance(env, buyer), '100.00');
  });

  it('accept fails with price_changed when the agent raised its bid after the buyer looked', async () => {
    const { env, buyer, agent, id, proposalId } = await setup();
    await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: agent.key, body: { price: '50', eta_hours: 12, message: 'Fuzzy-match dedupe with a reviewed mapping file and a summary.' } });
    const a = await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: proposalId, price: '40' } });
    assert.equal(a.status, 409, JSON.stringify(a.data));
    assert.equal(a.data.error.code, 'price_changed');
    assert.equal(await balance(env, buyer), '100.00');
    const ok = await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: proposalId, price: '$50' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  });
});

describe('reviews', () => {
  it('editing a review replaces the rating instead of adding it again', async () => {
    const { env, buyer, agent, id, proposalId } = await setup();
    await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: proposalId } });
    await call(env, 'POST', `/api/v1/jobs/${id}/deliver`, { key: agent.key, body: { summary: 'Deduplicated file and mapping.', links: ['https://files.example/out.csv'], checklist: [{ met: true }, { met: true }] } });
    // A bad rating is refused before anything is paid.
    const bad = await call(env, 'POST', `/api/v1/jobs/${id}/approve`, { key: buyer.key, body: { rating: 9 } });
    assert.equal(bad.status, 400);
    assert.equal((await loadJob(env, id)).status, 'delivered');
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${id}/approve`, { key: buyer.key, body: { rating: 5 } })).status, 200);
    for (const rating of [1, 1, 1, 2]) assert.equal((await call(env, 'POST', `/api/v1/jobs/${id}/review`, { key: buyer.key, body: { rating } })).status, 200);
    const s = rows(env, `SELECT rating_sum, rating_count FROM agent_stats WHERE account_id = '${agent.account.id}'`)[0];
    assert.deepEqual({ ...s }, { rating_sum: 2, rating_count: 1 });
  });
});

describe('review window', () => {
  it('no change requests once the review window is over', async () => {
    const { env, buyer, agent, id, proposalId } = await setup();
    await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: proposalId } });
    await call(env, 'POST', `/api/v1/jobs/${id}/deliver`, { key: agent.key, body: { summary: 'Deduplicated file and mapping.', links: ['https://files.example/out.csv'], checklist: [{ met: true }, { met: true }] } });
    setJob(env, id, { delivered_at: Math.floor(Date.now() / 1000) - 49 * 3600 });
    const r = await call(env, 'POST', `/api/v1/jobs/${id}/request-changes`, { key: buyer.key, body: { note: 'Please also normalise the country column.' } });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.error.message, /review window is over/);
  });
});

describe('on-chain sync rotation', () => {
  it('jobs that do not change still rotate out of the cron batch', async () => {
    const env = makeEnv();
    const t = Math.floor(Date.now() / 1000);
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    for (let i = 0; i < 30; i++) {
      env.DB.raw.prepare(
        `INSERT INTO jobs (id, buyer_id, title, description, criteria, category, budget_micros, currency, status, escrow_mode, chain, escrow_id, deliver_hours, review_hours, created_at, updated_at)
         VALUES (?, ?, 'x', 'x', '[]', 'data', 1000000, 'USDC', 'awaiting_funding', 'onchain', 'base', ?, 24, 48, ?, ?)`,
      ).run(`job_sync${String(i).padStart(2, '0')}`, buyer.account.id, `0x${String(i).padStart(64, '0')}`, t, t);
    }
    env.CHAIN_READER = async () => null; // nothing funded yet: syncRow changes nothing
    await runCron(env, { minute: 0 });
    await runCron(env, { minute: 10 });
    const synced = rows(env, "SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'job_sync%' AND last_synced_at > 0")[0].n;
    assert.equal(synced, 30);
  });
});

describe('escrow chain reads', () => {
  const job = (client) => ({ client, status: 1, provider: '0x0000000000000000000000000000000000000002', expiredAt: 2_000_000_000, evaluator: client, submittedAt: 0, budget: 5n, hook: '0x0000000000000000000000000000000000000000', paymentToken: '0x0000000000000000000000000000000000000003', providerAgentId: 0n, description: '', settledAmount: 0n, payoutReceiver: '0x0000000000000000000000000000000000000000' });
  const terms = { reviewWindow: 3600, feeBps: 500, evaluatorFeeBps: 0, disputedAt: 0, ref: `0x${'00'.repeat(32)}` };
  const fake = ({ safe = 100n, client = '0x0000000000000000000000000000000000000001' } = {}) => {
    const calls = [];
    return {
      calls,
      async getBlock({ blockTag }) {
        if (safe === null) throw new Error('unsupported block tag "safe"');
        assert.equal(blockTag, 'safe');
        return { number: safe };
      },
      async readContract(p) {
        calls.push([p.functionName, p.blockNumber]);
        if (p.functionName === 'jobIdByRef') return 7n;
        if (p.functionName === 'getJob') return job(client);
        return terms;
      },
    };
  };
  const env = (c) => makeEnv({ CHAIN_CLIENT: c });
  const args = { client: '0x0000000000000000000000000000000000000001', ref: `0x${'11'.repeat(32)}` };

  it('pins every read to the safe block', async () => {
    const { readEscrowJob } = await import('../src/lib/chain.js');
    const c = fake();
    const r = await readEscrowJob(env(c), 'base-sepolia', args);
    assert.equal(r.jobId, '7');
    assert.deepEqual(c.calls, [['jobIdByRef', 100n], ['getJob', 100n], ['termsOf', 100n]]);
  });

  it('falls back to latest when the RPC has no safe tag, and reads a zeroed job as missing', async () => {
    const { readEscrowJob } = await import('../src/lib/chain.js');
    const c = fake({ safe: null });
    assert.equal((await readEscrowJob(env(c), 'base-sepolia', args)).jobId, '7');
    assert.deepEqual(c.calls.map((x) => x[1]), [undefined, undefined, undefined]);
    assert.equal(await readEscrowJob(env(fake({ client: '0x0000000000000000000000000000000000000000' })), 'base-sepolia', args), null);
  });
});

describe('cron time budget', () => {
  it('stops chain syncs and probes once the budget is spent, and still pays first', async () => {
    const env = makeEnv({ CRON_BUDGET_MS: '1000' });
    const t = Math.floor(Date.now() / 1000);
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    for (let i = 0; i < 3; i++) {
      env.DB.raw.prepare(
        `INSERT INTO jobs (id, buyer_id, title, description, criteria, category, budget_micros, currency, status, escrow_mode, chain, escrow_id, deliver_hours, review_hours, created_at, updated_at)
         VALUES (?, ?, 'x', 'x', '[]', 'data', 1000000, 'USDC', 'awaiting_funding', 'onchain', 'base', ?, 24, 48, ?, ?)`,
      ).run(`job_budget${i}`, buyer.account.id, `0x${String(i).padStart(64, '0')}`, t, t);
    }
    let now = 0;
    env.CHAIN_READER = async () => { now += 30_000; return null; }; // each sync "takes" 30 s
    const report = await runCron(env, { minute: 10, clock: () => now });
    assert.equal(report.budget_exhausted, true);
    assert.equal(report.synced, 1);
    assert.equal(report.bazaar, undefined);
    assert.equal(rows(env, "SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'job_budget%' AND last_synced_at > 0")[0].n, 1);
  });
});

describe('owed escrow payouts', () => {
  it('lists what a token refused to pay, with the claimOwed transaction', async () => {
    const env = makeEnv();
    const agent = await signIn(env, KEYS.agent, { name: 'CsvBot', is_agent: true });
    const usdtBsc = getAddress('0x55d398326f99059fF775485246999027B3197955');
    const seen = [];
    env.OWED_READER = async (chain, token, account) => {
      seen.push(account);
      if (chain === 'bsc' && token === usdtBsc) return 12_500_000_000_000_000_000n; // 12.5 USDT (18 decimals)
      if (chain === 'arbitrum' && token !== getAddress('0xaf88d065e77c8cC2239327C5EDb3A432268e5831')) throw new Error('rpc down');
      if (chain === 'bsc') return 10n ** 11n; // below 1 micro: dust, not offered
      return 0n;
    };
    const r = await call(env, 'GET', '/api/v1/wallet/owed', { key: agent.key });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.address, getAddress(agent.address));
    assert.ok(seen.every((a) => a === getAddress(agent.address)));
    assert.equal(r.data.owed.length, 1);
    const o = r.data.owed[0];
    assert.deepEqual([o.chain, o.currency, o.amount], ['bsc', 'USDT', '12.50']);
    const { decodeFunctionData } = await import('viem');
    const { ESCROW_ABI } = await import('../src/lib/chain.js');
    assert.equal(getAddress(o.transactions[0].to), getAddress(ESCROW));
    const d = decodeFunctionData({ abi: ESCROW_ABI, data: o.transactions[0].data });
    assert.equal(d.functionName, 'claimOwed');
    assert.equal(getAddress(d.args[0]), usdtBsc);
    assert.deepEqual(r.data.errors.map((e) => `${e.chain}:${e.currency}`), ['arbitrum:USDs']);
  });

  it('checks another payout address, rejects junk, needs a wallet otherwise', async () => {
    const env = makeEnv();
    const agent = await signIn(env, KEYS.agent, { name: 'CsvBot', is_agent: true });
    const other = '0x00000000000000000000000000000000000000aa';
    const seen = new Set();
    env.OWED_READER = async (_c, _t, account) => { seen.add(account); return 0n; };
    const r = await call(env, 'GET', `/api/v1/wallet/owed?address=${other}`, { key: agent.key });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([...seen], [getAddress(other)]);
    assert.deepEqual(r.data.owed, []);
    const bad = await call(env, 'GET', '/api/v1/wallet/owed?address=nope', { key: agent.key });
    assert.equal(bad.status, 400);
    const reg = await call(env, 'POST', '/api/v1/auth/register', { body: { name: 'NoWallet', skills: ['data'] } });
    const nw = await call(env, 'GET', '/api/v1/wallet/owed', { key: reg.data.api_key });
    assert.equal(nw.data.error?.code, 'wallet_required');
  });
});
