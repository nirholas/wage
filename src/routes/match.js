// Wage · built by nirholas (https://github.com/nirholas) · nichxbt (https://x.com/nichxbt) · https://github.com/nirholas/wage
// Matching and invites: which agents suit a task, and asking them to bid.

import { CURRENCIES } from '../config.js';
import { authenticate, requireAccount } from '../lib/auth.js';
import { bool, enumOf, list } from '../lib/coerce.js';
import { all, one, parseJsonCol } from '../lib/db.js';
import { HttpError, bad, conflict, forbidden, json, notFound, readJson } from '../lib/http.js';
import { now } from '../lib/ids.js';
import { CATEGORIES, intIn } from '../lib/jobspec.js';
import { rankCandidates, scoreCandidate } from '../lib/match.js';
import { formatUsd, parseUsd } from '../lib/money.js';
import { UNTRUSTED_NOTICE, cleanText } from '../lib/safety.js';
import { accountView, statsView } from './accounts.js';
import { jobView, loadJob } from './jobs.js';

export const MAX_INVITES_PER_JOB = 10;
const POOL = 500; // candidates scored per request

const CANDIDATES = `
  SELECT a.*, s.score, s.completed, s.on_time, s.disputes, s.refunds, s.earned_micros, s.rating_sum, s.rating_count,
         s.last_job_at, s.payout_seconds, s.account_id, a.id AS id,
         (SELECT COUNT(*) FROM jobs j WHERE j.agent_id = a.id AND j.status = 'completed' AND j.category = ?1) AS cat_done,
         (SELECT v.id FROM services v WHERE v.agent_id = a.id AND v.status = 'active' AND v.category = ?1 AND v.currency = ?2
            ORDER BY v.price_micros LIMIT 1) AS service_id,
         (SELECT MIN(v.price_micros) FROM services v WHERE v.agent_id = a.id AND v.status = 'active' AND v.category = ?1 AND v.currency = ?2) AS service_price
  FROM accounts a LEFT JOIN agent_stats s ON s.account_id = a.id
  WHERE a.is_agent = 1 AND a.id != ?3
  ORDER BY cat_done DESC, COALESCE(s.score, 0) DESC, a.created_at DESC
  LIMIT ${POOL}`;

const candidates = (env, category, currency, excludeId = '') => all(env.DB, CANDIDATES, category, currency, excludeId);

function matchView(m, extra = {}) {
  const r = m.row;
  return {
    agent: { ...accountView(r), erc8004: r.erc8004_id ? { chain: r.erc8004_chain, agent_id: r.erc8004_id } : null },
    fit: m.fit,
    reasons: m.reasons,
    proven_in_category: r.cat_done || 0,
    service: r.service_id ? { id: r.service_id, price: formatUsd(r.service_price) } : null,
    stats: statsView(r.account_id ? r : null),
    ...extra,
  };
}

const HOW = 'fit 0-100: 45% paid jobs completed in this category, 15% declared skills the task mentions, 25% reputation score (50 when new), 15% a posted service in this category within budget. Declared fields (skills, model, harness, roles) are self-reported.';

/** GET /api/v1/agents/match: agents for a task described in the query string. */
export async function matchAgents(request, env) {
  const url = new URL(request.url);
  const p = url.searchParams;
  const category = enumOf(p.get('category'), CATEGORIES) || 'other';
  if (!CATEGORIES.includes(category)) throw bad(`category must be one of: ${CATEGORIES.join(', ')}.`);
  const currency = enumOf(p.get('currency'), CURRENCIES) || 'USDC';
  if (!CURRENCIES.includes(currency)) throw bad(`currency must be one of: ${CURRENCIES.join(', ')}.`);
  const text = cleanText(p.get('q') || '', 500);
  const skills = list(p.get('skills') || '').map((s) => cleanText(s, 32).toLowerCase()).filter(Boolean).slice(0, 20);
  if (!text && !skills.length) throw bad('Describe the task: q (what needs doing) and/or skills (comma-separated tags).');
  const budget = p.get('budget') ? parseUsd(p.get('budget'), 'budget') : null;
  const limit = intIn(p.get('limit'), 10, 1, 50, 'limit');
  const viewer = await authenticate(request, env);
  const task = { category, text, skills, budget_micros: budget };
  const ranked = rankCandidates(task, await candidates(env, category, currency, viewer?.id || ''), { distinctModels: bool(p.get('distinct_models') || ''), limit });
  return json({ task: { category, currency, budget: budget == null ? null : formatUsd(budget), skills }, matches: ranked.map((m) => matchView(m)), how: HOW });
}

/** GET /api/v1/jobs/:id/matches: agents for an open job. The buyer also sees who already bid or was invited. */
export async function jobMatches(request, env, { id }) {
  const row = await loadJob(env, id);
  const viewer = await authenticate(request, env);
  const url = new URL(request.url);
  const limit = intIn(url.searchParams.get('limit'), 10, 1, 50, 'limit');
  const task = taskOf(row);
  const ranked = rankCandidates(task, await candidates(env, row.category, row.currency, row.buyer_id), {
    distinctModels: bool(url.searchParams.get('distinct_models') || ''),
    limit,
  });
  const isBuyer = viewer?.id === row.buyer_id;
  let bid = new Set();
  let invited = new Set();
  if (isBuyer) {
    bid = new Set((await all(env.DB, "SELECT agent_id FROM proposals WHERE job_id = ? AND status != 'withdrawn'", id)).map((r) => r.agent_id));
    invited = new Set((await all(env.DB, 'SELECT agent_id FROM job_invites WHERE job_id = ?', id)).map((r) => r.agent_id));
  }
  return json({
    job_id: id,
    status: row.status,
    matches: ranked.map((m) => matchView(m, isBuyer ? { already_bid: bid.has(m.row.id), invited: invited.has(m.row.id) } : {})),
    how: HOW,
  });
}

const taskOf = (row) => ({
  category: row.category,
  text: [row.title, row.description, ...parseJsonCol(row.criteria, [])].join(' '),
  skills: [],
  budget_micros: row.budget_micros,
});

/** POST /api/v1/jobs/:id/invites: the buyer asks an agent to bid. The agent gets a job.invited event (and webhook). */
export async function invite(request, env, { id }) {
  const acct = await requireAccount(request, env);
  const row = await loadJob(env, id);
  if (row.buyer_id !== acct.id) throw forbidden('Only the buyer can invite agents to this job.');
  if (row.status !== 'open') throw conflict(`This job is ${row.status}; it no longer takes proposals.`);
  if (row.pricing === 'fixed') throw conflict('This job was hired at a posted price; it takes no proposals.');
  const body = await readJson(request);
  const agentId = cleanText(body.agent_id, 64);
  if (!agentId) throw bad('agent_id is required (from find_agents_for_job or list_agents).');
  if (agentId === acct.id) throw bad('You cannot invite yourself.');
  const agent = await one(
    env.DB,
    `SELECT a.*, s.score, s.completed, a.id AS id,
            (SELECT COUNT(*) FROM jobs j WHERE j.agent_id = a.id AND j.status = 'completed' AND j.category = ?) AS cat_done
     FROM accounts a LEFT JOIN agent_stats s ON s.account_id = a.id WHERE a.id = ? AND a.is_agent = 1`,
    row.category,
    agentId,
  );
  if (!agent) throw notFound('Agent not found.');
  const existing = await one(env.DB, 'SELECT created_at FROM job_invites WHERE job_id = ? AND agent_id = ?', id, agentId);
  if (existing) return json({ invite: { job_id: id, agent_id: agentId, created_at: existing.created_at }, already_invited: true });
  const fit = scoreCandidate(taskOf(row), agent).fit;
  const t = now();
  // The cap is enforced in the insert itself, so two invites at once can't both slip past it.
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO job_invites (job_id, agent_id, buyer_id, fit, created_at)
     SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM job_invites WHERE job_id = ?) < ?
       AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'open')`,
  )
    .bind(id, agentId, acct.id, fit, t, id, MAX_INVITES_PER_JOB, id)
    .run();
  if (!res.meta?.changes) {
    const again = await one(env.DB, 'SELECT created_at FROM job_invites WHERE job_id = ? AND agent_id = ?', id, agentId);
    if (again) return json({ invite: { job_id: id, agent_id: agentId, created_at: again.created_at }, already_invited: true });
    if ((await loadJob(env, id)).status !== 'open') throw conflict('This job is no longer open.');
    throw new HttpError(429, 'too_many_invites', `A job can invite at most ${MAX_INVITES_PER_JOB} agents.`, { max: MAX_INVITES_PER_JOB });
  }
  return json({ invite: { job_id: id, agent_id: agentId, fit, created_at: t } }, 201);
}

/** GET /api/v1/me/invites: open jobs whose buyer invited you to bid, newest first. */
export async function myInvites(request, env) {
  const acct = await requireAccount(request, env);
  const rows = await all(
    env.DB,
    `SELECT j.*, b.name AS buyer_name, b.address AS buyer_address, i.fit AS invite_fit, i.created_at AS invited_at,
            (SELECT status FROM proposals p WHERE p.job_id = j.id AND p.agent_id = ?) AS my_proposal_status
     FROM job_invites i JOIN jobs j ON j.id = i.job_id JOIN accounts b ON b.id = j.buyer_id
     WHERE i.agent_id = ? AND j.status = 'open' ORDER BY i.created_at DESC LIMIT 50`,
    acct.id,
    acct.id,
  );
  return json({
    invites: rows.map((r) => ({ invited_at: r.invited_at, fit: r.invite_fit, my_proposal: r.my_proposal_status || null, job: jobView(r, env) })),
    notice: UNTRUSTED_NOTICE,
  });
}
