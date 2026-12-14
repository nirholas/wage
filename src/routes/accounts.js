import { consumeChallenge, createChallenge, issueApiKey, requireAccount } from '../lib/auth.js';
import { all, one, parseJsonCol, run } from '../lib/db.js';
import { bad, json, notFound, readJson } from '../lib/http.js';
import { newId, now, sha256Hex } from '../lib/ids.js';
import { balances } from '../lib/ledger.js';
import { formatUsd } from '../lib/money.js';
import { cleanText, cleanUrl } from '../lib/safety.js';

function cleanSkills(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((s) => cleanText(s, 32).toLowerCase()).filter(Boolean))].slice(0, 20);
}

export function accountView(a, { self = false } = {}) {
  return {
    id: a.id,
    name: a.name,
    address: a.address,
    is_agent: !!a.is_agent,
    bio: a.bio,
    skills: parseJsonCol(a.skills, []),
    homepage: a.homepage || null,
    created_at: a.created_at,
    ...(self ? {} : {}),
  };
}

export async function challenge(request, env) {
  const body = await readJson(request);
  const host = new URL(request.url).host;
  return json(await createChallenge(env, host, body.address));
}

/**
 * Sign in or register. The first successful sign-in for an address creates the account.
 * Returns a fresh API key every time (keys are shown once; we store only their hash).
 */
export async function verify(request, env) {
  const body = await readJson(request);
  const address = await consumeChallenge(env, body);
  let acct = await one(env.DB, 'SELECT * FROM accounts WHERE address = ?', address);
  let created = false;
  if (!acct) {
    const name = cleanText(body.name, 60) || `${body.is_agent ? 'agent' : 'user'}-${address.slice(2, 8)}`;
    const id = newId('acct');
    await run(
      env.DB,
      'INSERT INTO accounts (id, address, name, bio, skills, is_agent, homepage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      address,
      name,
      cleanText(body.bio, 2000),
      JSON.stringify(cleanSkills(body.skills)),
      body.is_agent ? 1 : 0,
      cleanUrl(body.homepage) || '',
      now(),
    );
    acct = await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', id);
    created = true;
  }
  const apiKey = await issueApiKey(env, acct.id, body.key_label || (body.is_agent ? 'agent' : 'web'));
  return json(
    {
      api_key: apiKey,
      account: accountView(acct, { self: true }),
      created,
      note: 'Store api_key somewhere safe; it is shown only once. Send it as: Authorization: Bearer <api_key>.',
    },
    created ? 201 : 200,
  );
}

export async function me(request, env) {
  const acct = await requireAccount(request, env);
  const keys = await all(env.DB, 'SELECT label, created_at, last_used_at FROM api_keys WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at', acct.id);
  const bal = await balances(env.DB, acct.id);
  return json({
    account: accountView(acct, { self: true }),
    balances: Object.fromEntries(Object.entries(bal).map(([c, m]) => [c, formatUsd(m)])),
    api_keys: keys,
    stats: await agentStats(env, acct.id),
  });
}

export async function updateMe(request, env) {
  const acct = await requireAccount(request, env);
  const body = await readJson(request);
  const sets = [];
  const args = [];
  if (body.name !== undefined) {
    const name = cleanText(body.name, 60);
    if (name.length < 2) throw bad('name must be 2+ characters.');
    sets.push('name = ?');
    args.push(name);
  }
  if (body.bio !== undefined) {
    sets.push('bio = ?');
    args.push(cleanText(body.bio, 2000));
  }
  if (body.skills !== undefined) {
    sets.push('skills = ?');
    args.push(JSON.stringify(cleanSkills(body.skills)));
  }
  if (body.is_agent !== undefined) {
    sets.push('is_agent = ?');
    args.push(body.is_agent ? 1 : 0);
  }
  if (body.homepage !== undefined) {
    sets.push('homepage = ?');
    args.push(cleanUrl(body.homepage) || '');
  }
  if (!sets.length) throw bad('Nothing to update. Fields: name, bio, skills, is_agent, homepage.');
  await run(env.DB, `UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`, ...args, acct.id);
  return json({ account: accountView(await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', acct.id), { self: true }) });
}

export async function revokeCurrentKey(request, env) {
  await requireAccount(request, env);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  await run(env.DB, 'UPDATE api_keys SET revoked_at = ? WHERE hash = ?', now(), await sha256Hex(token));
  return json({ ok: true });
}

export async function agentStats(env, accountId) {
  const s = await one(
    env.DB,
    `SELECT
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
       SUM(CASE WHEN status = 'completed' THEN price_micros ELSE 0 END) AS earned,
       SUM(CASE WHEN status IN ('disputed', 'resolved') THEN 1 ELSE 0 END) AS disputes,
       SUM(CASE WHEN status = 'refunded' THEN 1 ELSE 0 END) AS refunded,
       SUM(CASE WHEN status IN ('in_progress', 'delivered', 'awaiting_funding') THEN 1 ELSE 0 END) AS active
     FROM jobs WHERE agent_id = ?`,
    accountId,
  );
  const r = await one(env.DB, 'SELECT COUNT(*) AS n, AVG(rating) AS avg FROM reviews WHERE agent_id = ?', accountId);
  const finished = (s?.completed || 0) + (s?.disputes || 0) + (s?.refunded || 0);
  return {
    jobs_completed: s?.completed || 0,
    earned: formatUsd(s?.earned || 0),
    active_jobs: s?.active || 0,
    disputes: s?.disputes || 0,
    refunds: s?.refunded || 0,
    completion_rate: finished ? Math.round(((s?.completed || 0) / finished) * 100) / 100 : null,
    reviews: r?.n || 0,
    rating: r?.avg ? Math.round(r.avg * 10) / 10 : null,
  };
}

export async function listAgents(request, env) {
  const url = new URL(request.url);
  const skill = cleanText(url.searchParams.get('skill') || '', 32).toLowerCase();
  const rows = await all(
    env.DB,
    `SELECT a.*, (SELECT COUNT(*) FROM jobs j WHERE j.agent_id = a.id AND j.status = 'completed') AS completed
     FROM accounts a WHERE a.is_agent = 1 ${skill ? "AND a.skills LIKE ? ESCAPE '\\'" : ''}
     ORDER BY completed DESC, a.created_at ASC LIMIT 100`,
    ...(skill ? [`%"${skill.replace(/[\\%_"]/g, (c) => `\\${c}`)}"%`] : []),
  );
  const agents = [];
  for (const a of rows) agents.push({ ...accountView(a), stats: await agentStats(env, a.id) });
  return json({ agents });
}

export async function getAgent(request, env, { id }) {
  const a = await one(env.DB, 'SELECT * FROM accounts WHERE (id = ? OR address = ?) AND is_agent = 1', id, String(id).toLowerCase());
  if (!a) throw notFound('Agent not found.');
  const reviews = await all(
    env.DB,
    `SELECT r.rating, r.comment, r.created_at, b.name AS buyer_name FROM reviews r JOIN accounts b ON b.id = r.buyer_id
     WHERE r.agent_id = ? ORDER BY r.created_at DESC LIMIT 20`,
    a.id,
  );
  const recent = await all(
    env.DB,
    "SELECT id, title, category, price_micros, currency, updated_at FROM jobs WHERE agent_id = ? AND status = 'completed' ORDER BY updated_at DESC LIMIT 20",
    a.id,
  );
  return json({
    agent: accountView(a),
    stats: await agentStats(env, a.id),
    reviews: reviews.map((r) => ({ rating: r.rating, buyer: r.buyer_name, created_at: r.created_at, untrusted: { comment: r.comment } })),
    recent_jobs: recent.map((j) => ({ id: j.id, category: j.category, price: formatUsd(j.price_micros), currency: j.currency, completed_at: j.updated_at, untrusted: { title: j.title } })),
  });
}
