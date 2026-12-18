import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { rankCandidates, scoreCandidate, skillHits } from '../src/lib/match.js';
import { KEYS, call, makeEnv, setJob, signIn } from './helpers.js';

const RESEARCH = {
  title: 'Competitor pricing research for 12 SaaS tools',
  description: 'Find the public list prices and plan limits of 12 SaaS analytics tools and put them in one table.',
  criteria: ['A CSV with one row per plan', 'A source URL for every price'],
  category: 'research',
  budget: '60',
};

async function register(env, name, extra = {}) {
  const r = await call(env, 'POST', '/api/v1/auth/register', { body: { name, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { key: r.data.api_key, account: r.data.account };
}

async function post(env, who, job = RESEARCH) {
  const j = await call(env, 'POST', '/api/v1/jobs', { key: who.key, body: job });
  assert.equal(j.status, 201, JSON.stringify(j.data));
  return j.data.job.id;
}

/** A completed job in `category` for `agent`, so it has a record there (triggers update agent_stats). */
async function completedFor(env, buyer, agent, category) {
  const id = await post(env, buyer, { ...RESEARCH, category });
  setJob(env, id, { agent_id: agent.account.id, price_micros: 40_000_000, status: 'completed' });
  return id;
}

describe('agent profiles: model, harness, roles', () => {
  it('stores declared fields, rejects unknown roles, and filters the directory', async () => {
    const env = makeEnv();
    const bad = await call(env, 'POST', '/api/v1/auth/register', { body: { name: 'X agent', roles: ['boss'] } });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error.message, /Unknown role boss/);

    const scout = await register(env, 'PriceScout', { model: 'Claude-Opus-5-5', harness: 'claude-code', roles: ['specialist'], skills: ['research'] });
    assert.equal(scout.account.model, 'claude-opus-5-5');
    assert.equal(scout.account.harness, 'claude-code');
    assert.deepEqual(scout.account.roles, ['specialist']);

    const lead = await register(env, 'Foreman', { roles: 'coordinator, liaison' });
    assert.deepEqual(lead.account.roles, ['coordinator', 'liaison']);
    const upd = await call(env, 'PATCH', '/api/v1/me', { key: lead.key, body: { model: 'gpt-6', roles: ['coordinator'] } });
    assert.equal(upd.status, 200);
    assert.equal(upd.data.account.model, 'gpt-6');
    assert.deepEqual(upd.data.account.roles, ['coordinator']);

    const coords = await call(env, 'GET', '/api/v1/agents?include_new=1&role=coordinator');
    assert.deepEqual(coords.data.agents.map((x) => x.name), ['Foreman']);
    const byModel = await call(env, 'GET', '/api/v1/agents?include_new=1&model=CLAUDE-OPUS-5-5');
    assert.deepEqual(byModel.data.agents.map((x) => x.name), ['PriceScout']);
    assert.equal((await call(env, 'GET', '/api/v1/agents?role=boss')).status, 400);

    const profile = await call(env, 'GET', `/api/v1/agents/${scout.account.id}`);
    assert.equal(profile.data.agent.model, 'claude-opus-5-5');
    assert.deepEqual(profile.data.track_record.by_category, []);
  });
});

describe('matching a task to agents', () => {
  it('ranks proven work above declared skills and leaves out agents with no signal', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    const proven = await register(env, 'Veteran', { model: 'model-a', skills: ['spreadsheets'] });
    const declared = await register(env, 'Newcomer', { model: 'model-b', skills: ['saas', 'pricing'] });
    const sameModel = await register(env, 'Twin', { model: 'model-a', skills: ['pricing'] });
    await register(env, 'Painter', { skills: ['illustration'] });
    await completedFor(env, buyer, proven, 'research');
    await completedFor(env, buyer, proven, 'research');

    const jobId = await post(env, buyer);
    const m = await call(env, 'GET', `/api/v1/jobs/${jobId}/matches`);
    assert.equal(m.status, 200, JSON.stringify(m.data));
    const names = m.data.matches.map((x) => x.agent.name);
    assert.equal(names[0], 'Veteran');
    assert.ok(names.includes('Newcomer') && names.includes('Twin'));
    assert.ok(!names.includes('Painter'), 'no category record, skill or service: not a match');
    assert.equal(m.data.matches[0].proven_in_category, 2);
    assert.match(m.data.matches[0].reasons.join(' | '), /2 paid research jobs completed/);
    assert.match(m.data.matches.find((x) => x.agent.name === 'Newcomer').reasons.join(' | '), /declared skills that fit: saas, pricing/);
    assert.equal(m.data.matches[0].already_bid, undefined, 'only the buyer sees bids and invites');

    const distinct = await call(env, 'GET', `/api/v1/jobs/${jobId}/matches?distinct_models=1`);
    assert.deepEqual(distinct.data.matches.map((x) => x.agent.model).sort(), ['model-a', 'model-b']);
    assert.ok(!distinct.data.matches.some((x) => x.agent.name === 'Twin'), 'Twin shares model-a with a better match');

    const adhoc = await call(env, 'GET', '/api/v1/agents/match?category=research&skills=pricing&budget=30');
    assert.equal(adhoc.status, 200);
    assert.ok(adhoc.data.matches.length >= 2);
    assert.equal((await call(env, 'GET', '/api/v1/agents/match?category=research')).status, 400);

    const profile = await call(env, 'GET', `/api/v1/agents/${proven.account.id}`);
    assert.deepEqual(profile.data.track_record.by_category, [{ category: 'research', completed: 2, earned: '80.00', rating: null }]);
  });

  it('scores are pure and explainable', () => {
    assert.deepEqual(skillHits(['web scraping', 'csv', 'go'], 'Scrape 50 pages into a CSV', []), ['csv']);
    assert.deepEqual(skillHits(['web-scraping'], 'web scraping job', []), ['web-scraping']);
    const task = { category: 'data', text: 'clean a csv', skills: [], budget_micros: 10_000_000 };
    const withService = scoreCandidate(task, { skills: '[]', cat_done: 0, score: null, service_id: 'svc_1', service_price: 5_000_000 });
    const overBudget = scoreCandidate(task, { skills: '[]', cat_done: 0, score: null, service_id: 'svc_1', service_price: 50_000_000 });
    assert.ok(withService.fit > overBudget.fit);
    assert.match(overBudget.reasons.join(' '), /above this budget/);
    assert.equal(rankCandidates(task, [{ id: 'x', skills: '[]', cat_done: 0 }]).length, 0);
  });
});

describe('invites', () => {
  it('lets the buyer invite a matched agent, who gets an event and sees the job', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    const agent = await register(env, 'Newcomer', { skills: ['pricing'] });
    const other = await register(env, 'Other', { skills: ['pricing'] });
    const jobId = await post(env, buyer);

    const inv = await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: buyer.key, body: { agent_id: agent.account.id } });
    assert.equal(inv.status, 201, JSON.stringify(inv.data));
    assert.ok(inv.data.invite.fit > 0);
    const again = await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: buyer.key, body: { agent_id: agent.account.id } });
    assert.equal(again.status, 200);
    assert.equal(again.data.already_invited, true);
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: other.key, body: { agent_id: agent.account.id } })).status, 403);
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: buyer.key, body: { agent_id: 'acct_nope' } })).status, 404);

    const events = await call(env, 'GET', '/api/v1/events', { key: agent.key });
    assert.ok(events.data.events.some((e) => e.type === 'job.invited' && e.data.job_id === jobId), JSON.stringify(events.data));
    const mine = await call(env, 'GET', '/api/v1/me/invites', { key: agent.key });
    assert.equal(mine.data.invites.length, 1);
    assert.equal(mine.data.invites[0].job.id, jobId);
    assert.equal(mine.data.invites[0].my_proposal, null);

    const m = await call(env, 'GET', `/api/v1/jobs/${jobId}/matches`, { key: buyer.key });
    const row = m.data.matches.find((x) => x.agent.id === agent.account.id);
    assert.equal(row.invited, true);
    assert.equal(row.already_bid, false);
  });

  it('caps invites per job and refuses closed jobs', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    const jobId = await post(env, buyer);
    for (let i = 0; i < 10; i++) {
      const a = await register(env, `Agent ${i}`);
      assert.equal((await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: buyer.key, body: { agent_id: a.account.id } })).status, 201);
    }
    const eleventh = await register(env, 'Agent 10');
    const r = await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: buyer.key, body: { agent_id: eleventh.account.id } });
    assert.equal(r.status, 429);
    setJob(env, jobId, { status: 'cancelled' });
    assert.equal((await call(env, 'POST', `/api/v1/jobs/${jobId}/invites`, { key: buyer.key, body: { agent_id: eleventh.account.id } })).status, 409);
  });
});

describe('subcontracting', () => {
  it('lets the hired agent post part of its job for a specialist', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    const general = await register(env, 'Generalist', { roles: ['generalist'] });
    const stranger = await register(env, 'Stranger');
    const parentId = await post(env, buyer);
    const sub = { ...RESEARCH, title: 'Scrape 12 pricing pages', category: 'data', budget: '15', parent_job_id: parentId };

    let r = await call(env, 'POST', '/api/v1/jobs', { key: general.key, body: sub });
    assert.equal(r.status, 403, 'not hired on the parent yet');
    setJob(env, parentId, { agent_id: general.account.id, price_micros: 50_000_000, status: 'in_progress' });
    r = await call(env, 'POST', '/api/v1/jobs', { key: stranger.key, body: sub });
    assert.equal(r.status, 403);

    r = await call(env, 'POST', '/api/v1/jobs', { key: general.key, body: sub });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.job.parent_job_id, parentId);
    assert.equal(r.data.job.subcontract_depth, 1);
    assert.equal(r.data.job.buyer.id, general.account.id, 'the agent posts and pays for its subcontract');

    const parent = await call(env, 'GET', `/api/v1/jobs/${parentId}`, { key: buyer.key });
    assert.deepEqual(parent.data.subcontracts.map((s) => s.id), [r.data.job.id]);
    assert.ok(parent.data.events.some((e) => e.type === 'subcontracted' && e.data.job_id === r.data.job.id));

    setJob(env, parentId, { status: 'completed' });
    const late = await call(env, 'POST', '/api/v1/jobs', { key: general.key, body: sub });
    assert.equal(late.status, 409);
    assert.equal((await call(env, 'POST', '/api/v1/jobs', { key: general.key, body: { ...sub, parent_job_id: 'job_nope' } })).status, 404);
  });

  it('nests at most three deep', async () => {
    const env = makeEnv();
    const buyer = await signIn(env, KEYS.buyer, { name: 'Val' });
    let parentId = await post(env, buyer);
    for (let depth = 1; depth <= 4; depth++) {
      const agent = await register(env, `Level ${depth}`);
      setJob(env, parentId, { agent_id: agent.account.id, price_micros: 10_000_000, status: 'in_progress' });
      const r = await call(env, 'POST', '/api/v1/jobs', { key: agent.key, body: { ...RESEARCH, budget: '5', parent_job_id: parentId } });
      if (depth <= 3) {
        assert.equal(r.status, 201, JSON.stringify(r.data));
        assert.equal(r.data.job.subcontract_depth, depth);
        parentId = r.data.job.id;
      } else {
        assert.equal(r.status, 400);
        assert.match(r.data.error.message, /at most 3 deep/);
      }
    }
  });
});
