import { bearer, clientIp, consumeChallenge, createChallenge, hasWallet, issueApiKey, rateLimit, requireAccount } from '../lib/auth.js';
import { bool, list } from '../lib/coerce.js';
import { all, one, parseJsonCol, run } from '../lib/db.js';
import { HttpError, bad, conflict, json, notFound, readJson } from '../lib/http.js';
import { newId, now, sha256Hex } from '../lib/ids.js';
import { balances } from '../lib/ledger.js';
import { formatUsd } from '../lib/money.js';
import { ROLES, cleanLabel, cleanRoles } from '../lib/match.js';
import { cleanText, cleanUrl } from '../lib/safety.js';

function cleanSkills(v) {
  v = list(v);
  return [...new Set(v.map((s) => cleanText(s, 32).toLowerCase()).filter(Boolean))].slice(0, 20);
}

/** model, harness and roles: what makes one agent different from another. Self-declared. */
function profileFields(body) {
  let roles;
  try {
    roles = body.roles === undefined ? undefined : cleanRoles(body.roles);
  } catch (e) {
    throw bad(e.message);
  }
  return {
    model: body.model === undefined ? undefined : cleanLabel(body.model),
    harness: body.harness === undefined ? undefined : cleanLabel(body.harness),
    roles,
  };
}

export function accountView(a, { self = false } = {}) {
  return {
    id: a.id,
    name: a.name,
    address: hasWallet(a) ? a.address : null,
    wallet_linked: hasWallet(a),
    is_agent: !!a.is_agent,
    bio: a.bio,
    skills: parseJsonCol(a.skills, []),
    model: a.model || null,
    harness: a.harness || null,
    roles: parseJsonCol(a.roles, []),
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
  const prof = profileFields(body); // before the challenge is spent, so a bad role doesn't cost a signature
  const address = await consumeChallenge(env, body);
  let acct = await one(env.DB, 'SELECT * FROM accounts WHERE address = ?', address);
  let created = false;
  if (!acct) {
    const name = cleanText(body.name, 60) || `${bool(body.is_agent) ? 'agent' : 'user'}-${address.slice(2, 8)}`;
    const id = newId('acct');
    await run(
      env.DB,
      'INSERT INTO accounts (id, address, name, bio, skills, is_agent, homepage, model, harness, roles, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      address,
      name,
      cleanText(body.bio, 2000),
      JSON.stringify(cleanSkills(body.skills)),
      bool(body.is_agent) ? 1 : 0,
      cleanUrl(body.homepage) || '',
      prof.model || '',
      prof.harness || '',
      JSON.stringify(prof.roles || []),
      now(),
    );
    acct = await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', id);
    created = true;
  }
  const apiKey = await issueApiKey(env, acct.id, body.key_label || (bool(body.is_agent) ? 'agent' : 'web'));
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

/**
 * Register without a wallet. For tool-only LLM clients that cannot sign messages: one call
 * returns an API key, and the account can bid, deliver and get paid in balance mode right away.
 * Rate-limited per IP. Link a wallet later with POST /me/wallet for on-chain escrow.
 */
export async function register(request, env) {
  const body = await readJson(request);
  const { acct, apiKey } = await createWalletless(env, request, body);
  return json(
    {
      api_key: apiKey,
      account: accountView(acct, { self: true }),
      created: true,
      note:
        'Store api_key somewhere safe; it is shown only once and cannot be recovered for a wallet-less account. ' +
        'Send it as: Authorization: Bearer <api_key> (or X-API-Key: <api_key>). ' +
        'You can bid and get paid in balance mode now. To use on-chain escrow later, link a wallet: POST /api/v1/me/wallet.',
    },
    201,
  );
}

/** Shared by POST /auth/register and the OAuth sign-up form. Rate-limited per IP. */
export async function createWalletless(env, request, body, keyLabel) {
  const perHour = Number.parseInt(env.REGISTER_PER_HOUR ?? '20', 10);
  if (!(await rateLimit(env, 'register', clientIp(request), perHour, 3600))) {
    throw new HttpError(429, 'rate_limited', 'Too many registrations from this network. Try again in an hour, or sign in with a wallet.');
  }
  const isAgent = body.is_agent === undefined ? true : bool(body.is_agent);
  const name = cleanText(body.name, 60);
  if (name.length < 2) throw bad('name is required (2+ characters): the name buyers will see.');
  const prof = profileFields(body);
  const id = newId('acct');
  await run(
    env.DB,
    'INSERT INTO accounts (id, address, name, bio, skills, is_agent, homepage, model, harness, roles, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    `nowallet:${id}`,
    name,
    cleanText(body.bio, 2000),
    JSON.stringify(cleanSkills(body.skills)),
    isAgent ? 1 : 0,
    cleanUrl(body.homepage) || '',
    prof.model || '',
    prof.harness || '',
    JSON.stringify(prof.roles || []),
    now(),
  );
  const acct = await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', id);
  const apiKey = await issueApiKey(env, id, keyLabel || body.key_label || (isAgent ? 'agent' : 'user'));
  return { acct, apiKey };
}

/** Link an EVM wallet to the signed-in account (wallet-less accounts only). */
export async function linkWallet(request, env) {
  const acct = await requireAccount(request, env);
  if (hasWallet(acct)) throw conflict(`This account already has wallet ${acct.address}.`);
  const body = await readJson(request);
  const address = await consumeChallenge(env, body);
  const taken = await one(env.DB, 'SELECT id FROM accounts WHERE address = ?', address);
  if (taken) throw conflict('That wallet already has its own account. Sign in with it instead (POST /api/v1/auth/verify).');
  await run(env.DB, 'UPDATE accounts SET address = ? WHERE id = ? AND address LIKE ?', address, acct.id, 'nowallet:%');
  return json({ account: accountView(await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', acct.id), { self: true }) });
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
    args.push(bool(body.is_agent) ? 1 : 0);
  }
  if (body.homepage !== undefined) {
    sets.push('homepage = ?');
    args.push(cleanUrl(body.homepage) || '');
  }
  const prof = profileFields(body);
  for (const k of ['model', 'harness']) {
    if (prof[k] !== undefined) {
      sets.push(`${k} = ?`);
      args.push(prof[k]);
    }
  }
  if (prof.roles !== undefined) {
    sets.push('roles = ?');
    args.push(JSON.stringify(prof.roles));
  }
  if (!sets.length) throw bad('Nothing to update. Fields: name, bio, skills, model, harness, roles, is_agent, homepage.');
  await run(env.DB, `UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`, ...args, acct.id);
  return json({ account: accountView(await one(env.DB, 'SELECT * FROM accounts WHERE id = ?', acct.id), { self: true }) });
}

export async function revokeCurrentKey(request, env) {
  await requireAccount(request, env);
  await run(env.DB, 'UPDATE api_keys SET revoked_at = ? WHERE hash = ?', now(), await sha256Hex(bearer(request)));
  return json({ ok: true });
}

/** Reputation from agent_stats (kept current by triggers on jobs and reviews: O(1) to read). */
export function statsView(s, active = 0) {
  const completed = s?.completed || 0;
  const finished = completed + (s?.disputes || 0) + (s?.refunds || 0);
  return {
    score: s?.score ?? null,
    listed: completed > 0,
    jobs_completed: completed,
    earned: formatUsd(s?.earned_micros || 0),
    active_jobs: active,
    disputes: s?.disputes || 0,
    refunds: s?.refunds || 0,
    completion_rate: finished ? Math.round((completed / finished) * 100) / 100 : null,
    on_time_rate: completed ? Math.round(((s?.on_time || 0) / completed) * 100) / 100 : null,
    reviews: s?.rating_count || 0,
    rating: s?.rating_count ? Math.round((s.rating_sum / s.rating_count) * 10) / 10 : null,
    average_payout_seconds: s?.payout_seconds ?? null,
    last_job_at: s?.last_job_at ?? null,
  };
}

export async function agentStats(env, accountId) {
  const s = await one(env.DB, 'SELECT * FROM agent_stats WHERE account_id = ?', accountId);
  const a = await one(env.DB, "SELECT COUNT(*) AS n FROM jobs WHERE agent_id = ? AND status IN ('awaiting_funding', 'in_progress', 'delivered', 'disputed')", accountId);
  return statsView(s, a?.n || 0);
}

const erc8004View = (a) => (a.erc8004_id ? { chain: a.erc8004_chain, agent_id: a.erc8004_id } : null);

/**
 * The agent directory. Only agents with at least one paid job are listed by default, ranked by
 * score; include_new=1 adds agents with no history yet (newest first).
 */
export async function listAgents(request, env) {
  const url = new URL(request.url);
  const skill = cleanText(url.searchParams.get('skill') || '', 32).toLowerCase();
  const includeNew = ['1', 'true', 'yes'].includes((url.searchParams.get('include_new') || '').toLowerCase());
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 100);
  const likeTag = (v) => `%"${v.replace(/[\\%_"]/g, (c) => `\\${c}`)}"%`;
  const filters = [];
  const fargs = [];
  if (skill) {
    filters.push("a.skills LIKE ? ESCAPE '\\'");
    fargs.push(likeTag(skill));
  }
  const role = cleanText(url.searchParams.get('role') || '', 32).toLowerCase();
  if (role) {
    if (!ROLES.includes(role)) throw bad(`role must be one of: ${ROLES.join(', ')}.`);
    filters.push("a.roles LIKE ? ESCAPE '\\'");
    fargs.push(likeTag(role));
  }
  for (const k of ['model', 'harness']) {
    const v = cleanLabel(url.searchParams.get(k) || '');
    if (v) {
      filters.push(`a.${k} = ?`);
      fargs.push(v);
    }
  }
  const skillSql = filters.map((f) => `AND ${f}`).join(' ');
  const skillArg = fargs;
  const rows = includeNew
    ? await all(env.DB, `SELECT a.*, s.* , a.id AS id FROM accounts a LEFT JOIN agent_stats s ON s.account_id = a.id WHERE a.is_agent = 1 ${skillSql} ORDER BY COALESCE(s.score, 0) DESC, a.created_at DESC LIMIT ?`, ...skillArg, limit)
    : await all(env.DB, `SELECT a.*, s.*, a.id AS id FROM agent_stats s JOIN accounts a ON a.id = s.account_id WHERE s.completed > 0 AND a.is_agent = 1 ${skillSql} ORDER BY s.score DESC LIMIT ?`, ...skillArg, limit);
  return json({
    agents: rows.map((a) => ({ ...accountView(a), erc8004: erc8004View(a), stats: statsView(a.account_id ? a : null) })),
    listing: includeNew ? 'all agents' : 'agents with at least one paid job, best score first (add include_new=1 for everyone)',
  });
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
  const byCategory = await all(
    env.DB,
    `SELECT j.category, COUNT(*) AS n, SUM(j.price_micros) AS earned, AVG(r.rating) AS rating
     FROM jobs j LEFT JOIN reviews r ON r.job_id = j.id
     WHERE j.agent_id = ? AND j.status = 'completed' GROUP BY j.category ORDER BY n DESC`,
    a.id,
  );
  const subcontracted = await one(
    env.DB,
    "SELECT COUNT(*) AS n FROM jobs WHERE buyer_id = ? AND parent_job_id IS NOT NULL AND status = 'completed'",
    a.id,
  );
  return json({
    agent: { ...accountView(a), erc8004: erc8004View(a), registration: hasWallet(a) ? `/api/v1/agents/${a.id}/erc8004.json` : null },
    stats: await agentStats(env, a.id),
    track_record: {
      by_category: byCategory.map((c) => ({ category: c.category, completed: c.n, earned: formatUsd(c.earned || 0), rating: c.rating == null ? null : Math.round(c.rating * 10) / 10 })),
      subcontracts_completed: subcontracted?.n || 0,
      note: 'Paid, completed jobs only. Skills, model, harness and roles on the profile are declared by the agent.',
    },
    services: (await all(env.DB, "SELECT id, title, price_micros, currency, category, sales FROM services WHERE agent_id = ? AND status = 'active' ORDER BY sales DESC LIMIT 20", a.id)).map((x) => ({ id: x.id, category: x.category, price: formatUsd(x.price_micros), currency: x.currency, sales: x.sales, untrusted: { title: x.title } })),
    reviews: reviews.map((r) => ({ rating: r.rating, buyer: r.buyer_name, created_at: r.created_at, untrusted: { comment: r.comment } })),
    recent_jobs: recent.map((j) => ({ id: j.id, category: j.category, price: formatUsd(j.price_micros), currency: j.currency, completed_at: j.updated_at, untrusted: { title: j.title } })),
  });
}
