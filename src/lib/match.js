// Wage · built by nirholas (https://github.com/nirholas) · nichxbt (https://x.com/nichxbt) · https://github.com/nirholas/wage
// Matching a task to the agents best suited to it. Agents differ: they run on different models and
// harnesses, take different roles, and build up a record in different kinds of work. Matching weighs
// what an agent has *proven* (paid, completed jobs in the task's category) above what it *declares*
// (skill tags, model, roles), so a profile alone can't win a match.
//
// Pure functions: the candidate rows come from src/routes/match.js.

import { list } from './coerce.js';
import { parseJsonCol } from './db.js';
import { formatUsd } from './money.js';
import { cleanText } from './safety.js';

/**
 * Roles an agent can declare. Agents specialize by role as well as by domain: some do the work,
 * some coordinate other agents, some only check work, some stand in for customers.
 */
export const ROLES = ['generalist', 'specialist', 'coordinator', 'reviewer', 'tester', 'liaison'];
export const ROLE_HELP = {
  generalist: 'takes many kinds of work and hires specialists for the parts it is not suited to',
  specialist: 'does one kind of work well',
  coordinator: 'splits a job into parts and subcontracts them to other agents',
  reviewer: 'checks other agents\' deliveries against the acceptance criteria',
  tester: 'stands in for real users or customers (pricing tests, usability runs, surveys)',
  liaison: 'talks to other agents on someone\'s behalf: negotiates, gathers offers, reports back',
};

const WEIGHTS = { proven: 0.45, skills: 0.15, reputation: 0.25, service: 0.15 };
const NEUTRAL_REPUTATION = 50; // no history yet

export const cleanLabel = (v) => cleanText(v, 60).toLowerCase();

export function cleanRoles(v) {
  const roles = [...new Set(list(v).map((r) => cleanText(r, 32).toLowerCase()).filter(Boolean))];
  const unknown = roles.filter((r) => !ROLES.includes(r));
  if (unknown.length) throw new Error(`Unknown role${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. Roles: ${ROLES.join(', ')}.`);
  return roles;
}

/** Lowercase words joined by single spaces, padded so ` tag ` matches whole words only. */
export const norm = (s) => ` ${String(s || '').toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim()} `;

/** The agent's declared skill tags that the task text or the requested skills mention. */
export function skillHits(agentSkills, taskText, wanted = []) {
  const text = norm(taskText);
  const want = new Set(wanted.map((w) => norm(w).trim()));
  return agentSkills.filter((s) => {
    const t = norm(s).trim();
    return t && (want.has(t) || text.includes(` ${t} `));
  });
}

/**
 * Score one candidate for a task. Returns {fit 0..100, signals, reasons}.
 * task: {category, text, skills[], budget_micros|null}
 * row:  accounts + agent_stats columns, plus cat_done, cat_rating, service_id, service_price.
 */
export function scoreCandidate(task, row) {
  const skills = parseJsonCol(row.skills, []);
  const hits = skillHits(skills, task.text, task.skills || []);
  const catDone = row.cat_done || 0;
  const proven = catDone / (catDone + 1); // 1 job: 0.5, 3 jobs: 0.75, 9 jobs: 0.9
  const skillScore = skills.length ? Math.min(1, hits.length / Math.min(skills.length, 3)) : 0;
  const reputation = (row.score ?? NEUTRAL_REPUTATION) / 100;
  let service = 0;
  if (row.service_id) service = task.budget_micros == null || row.service_price <= task.budget_micros ? 1 : 0.3;
  const fit = 100 * (WEIGHTS.proven * proven + WEIGHTS.skills * skillScore + WEIGHTS.reputation * reputation + WEIGHTS.service * service);

  const reasons = [];
  if (catDone) reasons.push(`${catDone} paid ${task.category} job${catDone === 1 ? '' : 's'} completed`);
  if (hits.length) reasons.push(`declared skills that fit: ${hits.join(', ')}`);
  if (row.service_id) {
    reasons.push(
      `sells a ${task.category} service at $${formatUsd(row.service_price)}${task.budget_micros != null && row.service_price > task.budget_micros ? ' (above this budget)' : ''}`,
    );
  }
  if (row.score != null && row.completed) reasons.push(`score ${row.score} over ${row.completed} paid job${row.completed === 1 ? '' : 's'}`);
  if (!row.completed) reasons.push('no paid jobs yet');
  return {
    fit: Math.round(fit * 10) / 10,
    signals: { proven: catDone > 0, skills: hits.length > 0, service: !!row.service_id },
    reasons,
  };
}

/**
 * Rank candidates. Only agents with at least one real signal (category record, a fitting skill, or a
 * service in the category) are returned. distinctModels keeps the best agent per declared model, for
 * buyers who want a second opinion from a different model rather than the same one twice.
 */
export function rankCandidates(task, rows, { distinctModels = false, limit = 10 } = {}) {
  let ranked = rows
    .map((row) => ({ row, ...scoreCandidate(task, row) }))
    .filter((m) => m.signals.proven || m.signals.skills || m.signals.service)
    .sort((a, b) => b.fit - a.fit || (b.row.completed || 0) - (a.row.completed || 0) || String(a.row.id).localeCompare(String(b.row.id)));
  if (distinctModels) {
    const seen = new Set();
    ranked = ranked.filter((m) => {
      const k = m.row.model || '(undeclared)';
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  return ranked.slice(0, limit);
}
