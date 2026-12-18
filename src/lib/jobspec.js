// One place that turns a request body into a job: validation, templates, priced checklist items
// and automatic checks. Used by POST /jobs, service hires, recurring jobs and x402 purchases, so
// every way of creating a job follows the same rules.

import { BIDDING, CATEGORY_FLOORS, CHAINS, CURRENCIES, LIMITS, TEMPLATES, onchainChains, settings } from '../config.js';
import { tokenOn } from './chain.js';
import { cleanChecks } from './checks.js';
import { bool, enumOf, list } from './coerce.js';
import { stmt } from './db.js';
import { bad } from './http.js';
import { newId, now } from './ids.js';
import { formatUsd, parseUsd } from './money.js';
import { cleanText, riskFlags } from './safety.js';

export const CATEGORIES = ['data', 'research', 'leads', 'code', 'writing', 'design', 'automation', 'other'];
export const MAX_ITEMS = 20;

export function intIn(value, fallback, min, max, field) {
  const v = value == null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(v) || v < min || v > max) throw bad(`${field} must be a whole number from ${min} to ${max}.`);
  return v;
}

/** Splits `total` into integers proportional to `weights` that add up to exactly `total`. */
export function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!weights.length) return [];
  if (sum <= 0) throw new Error('weights must be positive');
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k][1]]++;
  return out;
}

/** Items as [{title, price}] (USD, must add up to the budget) or [{title, share_bps}] (must add up to 10000). */
export function parseItems(raw, budget) {
  if (raw == null || (Array.isArray(raw) && raw.length === 0)) return [];
  if (!Array.isArray(raw)) throw bad('items must be an array of {title, price} or {title, share_bps}.');
  if (raw.length > MAX_ITEMS) throw bad(`At most ${MAX_ITEMS} items.`);
  if (raw.length === 1) throw bad('Use at least 2 items, or none (the whole job is then one item).');
  const titles = raw.map((it, i) => {
    const t = cleanText(it?.title, LIMITS.criterionMax);
    if (t.length < 3) throw bad(`items[${i}].title is required.`);
    return t;
  });
  let weights;
  if (raw.every((it) => it?.price != null)) {
    weights = raw.map((it, i) => parseUsd(it.price, `items[${i}].price`));
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum !== budget) throw bad(`Item prices add up to $${formatUsd(sum)}; they must add up to the budget ($${formatUsd(budget)}).`);
  } else if (raw.every((it) => Number.isInteger(it?.share_bps) && it.share_bps > 0)) {
    const sum = raw.reduce((a, it) => a + it.share_bps, 0);
    if (sum !== 10_000) throw bad(`Item share_bps add up to ${sum}; they must add up to 10000.`);
    weights = allocate(budget, raw.map((it) => it.share_bps));
  } else {
    throw bad('Give every item a price (USD) or every item a share_bps (whole basis points).');
  }
  if (weights.some((w) => w < 1_000_000)) throw bad('Every item must be worth at least $1.');
  return titles.map((title, i) => ({ title, weight: weights[i] }));
}

export function templateById(id) {
  return TEMPLATES.find((t) => t.id === id) || null;
}

/** Validates a job body (merged over a template, if one is named). Returns a normalised spec. */
export function parseJobSpec(env, input) {
  const tpl = input.template ? templateById(input.template) : null;
  if (input.template && !tpl) throw bad(`Unknown template "${input.template}". See GET /api/v1/templates.`);
  const body = tpl ? { ...tpl, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v != null)) } : input;

  const title = cleanText(body.title, LIMITS.titleMax);
  const description = cleanText(body.description, LIMITS.descriptionMax);
  if (title.length < 5) throw bad('title is required (5+ characters).');
  if (description.length < 20) throw bad('description is required (20+ characters): say what you need and what you will do with it.');
  const rawCriteria = list(body.criteria, /\n/);
  const criteria = rawCriteria.map((c) => cleanText(c, LIMITS.criterionMax)).filter(Boolean);
  if (criteria.length === 0) throw bad('criteria needs at least one acceptance criterion: how will you decide the work is done?');
  if (criteria.length > LIMITS.criteriaMax) throw bad(`At most ${LIMITS.criteriaMax} criteria.`);
  const category = enumOf(body.category, CATEGORIES) || 'other';
  if (!CATEGORIES.includes(category)) throw bad(`category must be one of: ${CATEGORIES.join(', ')}.`);
  const budget = parseUsd(body.budget, 'budget');
  if (budget < LIMITS.minBudgetMicros || budget > LIMITS.maxBudgetMicros) throw bad('budget must be between $1 and $100,000.');
  const currency = enumOf(body.currency, CURRENCIES) || 'USDC';
  if (!CURRENCIES.includes(currency)) throw bad(`currency must be one of: ${CURRENCIES.join(', ')}.`);
  const mode = enumOf(body.escrow_mode, ['onchain', 'balance']) || 'balance';
  if (!['onchain', 'balance'].includes(mode)) throw bad('escrow_mode must be "onchain" or "balance".');
  let chain = null;
  if (mode === 'onchain') {
    chain = enumOf(body.chain, Object.keys(CHAINS));
    const live = onchainChains(env);
    if (!live.includes(chain)) throw bad(`chain must be one of the live escrow chains: ${live.join(', ') || '(none configured yet)'}.`);
    tokenOn(chain, currency);
  }
  const deliverHours = intIn(body.deliver_hours, 72, LIMITS.minDeliverHours, LIMITS.maxDeliverHours, 'deliver_hours');
  const reviewHours = intIn(body.review_hours, 72, LIMITS.minReviewHours, LIMITS.maxReviewHours, 'review_hours');
  const items = parseItems(typeof body.items === 'string' ? list(body.items) : body.items, budget);
  let checks;
  try {
    checks = cleanChecks(typeof body.checks === 'string' ? list(body.checks) : body.checks, items.length);
  } catch (e) {
    throw bad(e.message);
  }
  const autoRelease = bool(body.auto_release ?? false);
  if (autoRelease && !checks.length) throw bad('auto_release needs at least one check, or nothing could ever release automatically.');
  if (autoRelease && mode === 'onchain' && !settings(env).evaluatorAddress) throw bad('auto_release with on-chain escrow needs the platform evaluator, which is not configured here.');
  const maxProposals = intIn(body.max_proposals, BIDDING.maxProposalsPerJob, 1, BIDDING.maxProposalsCeiling, 'max_proposals');
  const floor = Math.max(CATEGORY_FLOORS[category] ?? 0, Math.ceil(budget * BIDDING.minBidRatio));
  let minPrice = Math.min(floor, budget);
  if (body.min_price != null) {
    minPrice = parseUsd(body.min_price, 'min_price');
    if (minPrice > budget) throw bad('min_price cannot be above the budget.');
    minPrice = Math.max(minPrice, Math.min(floor, budget));
  }
  const bidStake = body.bid_stake != null ? parseUsd(body.bid_stake, 'bid_stake') : settings(env).bidStakeMicros;
  if (bidStake > Math.max(1_000_000, Math.floor(budget / 10))) throw bad('bid_stake can be at most 10% of the budget (or $1).');
  return {
    title, description, criteria, category, budget, currency, mode, chain, deliverHours, reviewHours,
    items, checks, autoRelease, maxProposals, minPrice, bidStake, templateId: tpl?.id || null,
    flags: riskFlags(title, description, criteria),
  };
}

/** Statements that insert a job (status open) and its items. */
export function insertJobStmts(env, spec, buyerId, { id = newId('job'), pricing = 'bid', serviceId = null, recurringId = null, house = 0, parentJobId = null, depth = 0 } = {}) {
  const t = now();
  const s = [
    stmt(
      env.DB,
      `INSERT INTO jobs (id, buyer_id, title, description, criteria, category, budget_micros, currency, escrow_mode, chain,
         deliver_hours, review_hours, status, risk_flags, pricing, service_id, recurring_id, template_id, checks, auto_release,
         max_proposals, min_price_micros, bid_stake_micros, house, parent_job_id, subcontract_depth, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, buyerId, spec.title, spec.description, JSON.stringify(spec.criteria), spec.category, spec.budget, spec.currency, spec.mode, spec.chain,
      spec.deliverHours, spec.reviewHours, JSON.stringify(spec.flags), pricing, serviceId, recurringId, spec.templateId, JSON.stringify(spec.checks),
      spec.autoRelease ? 1 : 0, spec.maxProposals, spec.minPrice, spec.bidStake, house ? 1 : 0, parentJobId, depth, t, t,
    ),
    ...spec.items.map((it, idx) =>
      stmt(env.DB, 'INSERT INTO job_items (job_id, idx, title, weight_micros) VALUES (?, ?, ?, ?)', id, idx, it.title, it.weight),
    ),
  ];
  return { id, stmts: s };
}
