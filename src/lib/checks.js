// Automatic delivery checks: machine-verifiable acceptance criteria that run when an agent
// delivers. Results are shown to the buyer next to the delivery; when the buyer opted in
// (auto_release), items whose checks all pass are paid without waiting for a human.
//
// Check specs (JSON on the job, optional `item` = index of the priced item it gates):
//   {type:'csv',  min_rows, required_columns:[], unique_column, email_column, check_mx, link}
//   {type:'json', min_items, required_keys:[], link}
//   {type:'text', min_words, must_include:[]}          (runs on the delivery summary)
//   {type:'links_live', min_links}                       (every delivery link answers 2xx/3xx)
//   {type:'github_pr', require:'open'|'merged'|'checks_pass', repo:'owner/name'}
//                                                        (without repo, any PR counts, so it never auto-releases)
// `link` picks which delivery link to read (index); by default the first .csv/.json link, else the first.
//
// Everything fetched here is untrusted: size-capped, time-limited, parsed as data only.

import { cleanText } from './safety.js';

export const CHECK_TYPES = ['csv', 'json', 'text', 'links_live', 'github_pr'];
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const MAX_CHECKS = 10;

const int = (v, min, max) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};
const strList = (v, max = 30) => (Array.isArray(v) ? v.map((s) => cleanText(String(s), 80)).filter(Boolean).slice(0, max) : undefined);

/** Validates and normalises check specs from a buyer or a service. Throws a message on bad input. */
export function cleanChecks(raw, itemCount = 0) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error('checks must be an array.');
  if (raw.length > MAX_CHECKS) throw new Error(`At most ${MAX_CHECKS} checks.`);
  return raw.map((c, i) => {
    if (!c || typeof c !== 'object' || !CHECK_TYPES.includes(c.type)) throw new Error(`checks[${i}].type must be one of: ${CHECK_TYPES.join(', ')}.`);
    const out = { type: c.type };
    if (c.item != null) {
      const item = int(c.item, 0, Math.max(0, itemCount - 1));
      if (item === undefined || itemCount === 0) throw new Error(`checks[${i}].item must be the index of one of the job's items.`);
      out.item = item;
    }
    if (c.link != null) out.link = int(c.link, 0, 19);
    if (c.type === 'csv') {
      Object.assign(out, {
        min_rows: int(c.min_rows, 0, 10_000_000) ?? 1,
        required_columns: strList(c.required_columns) ?? [],
        unique_column: c.unique_column ? cleanText(c.unique_column, 80) : undefined,
        email_column: c.email_column ? cleanText(c.email_column, 80) : undefined,
        check_mx: c.check_mx === true,
      });
    } else if (c.type === 'json') {
      Object.assign(out, { min_items: int(c.min_items, 0, 10_000_000) ?? 1, required_keys: strList(c.required_keys) ?? [] });
    } else if (c.type === 'text') {
      Object.assign(out, { min_words: int(c.min_words, 0, 200_000) ?? 0, must_include: strList(c.must_include, 20) ?? [] });
    } else if (c.type === 'links_live') {
      out.min_links = int(c.min_links, 0, 20) ?? 1;
    } else if (c.type === 'github_pr') {
      out.require = ['open', 'merged', 'checks_pass'].includes(c.require) ? c.require : 'checks_pass';
      if (c.repo != null) {
        const repo = String(c.repo).trim().replace(/^https:\/\/github\.com\//, '').replace(/\/+$/, '');
        if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) throw new Error(`checks[${i}].repo must be "owner/name".`);
        out.repo = repo;
      }
    }
    return JSON.parse(JSON.stringify(out)); // drop undefined
  });
}

// ---------------------------------------------------------------- fetching

async function fetchCapped(env, url, { method = 'GET', headers = {} } = {}) {
  const f = env.CHECK_FETCH || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await f(url, { method, headers: { 'user-agent': 'wage-checks/1', ...headers }, redirect: 'follow', signal: ctrl.signal });
    if (method === 'HEAD') return { status: res.status, text: '' };
    const reader = res.body?.getReader?.();
    if (!reader) return { status: res.status, text: await res.text() };
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new Error(`file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) {
      all.set(c, o);
      o += c.byteLength;
    }
    return { status: res.status, text: new TextDecoder().decode(all) };
  } finally {
    clearTimeout(timer);
  }
}

/** Raw-content URL for common hosts (GitHub blob → raw, Gist → raw). */
export function rawUrl(u) {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u);
  if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
  const g = /^https:\/\/gist\.github\.com\/([^/]+)\/([0-9a-f]+)\/?$/.exec(u);
  if (g) return `https://gist.githubusercontent.com/${g[1]}/${g[2]}/raw`;
  return u;
}

function pickLink(links, check, ext) {
  if (check.link != null) return links[check.link];
  return links.find((l) => new URL(l).pathname.toLowerCase().endsWith(ext)) || links[0];
}

// ---------------------------------------------------------------- parsers

/** RFC 4180 CSV → array of rows (arrays of strings). Handles quotes, escaped quotes and CRLF. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

const EMAIL = /^[^@\s,;<>"]+@([A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$/;

async function domainReceivesMail(env, domain) {
  const doh = env.CHECK_DNS || (async (name, type) => {
    const r = await fetchCapped(env, `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: 'application/dns-json' } });
    const j = JSON.parse(r.text);
    return (j.Answer || []).length > 0;
  });
  try {
    return (await doh(domain, 'MX')) || (await doh(domain, 'A'));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- runners

async function runCsv(env, check, delivery) {
  const link = pickLink(delivery.links, check, '.csv');
  if (!link) return { passed: false, detail: 'No link to a CSV file in the delivery.' };
  const r = await fetchCapped(env, rawUrl(link));
  if (r.status >= 400) return { passed: false, detail: `The CSV link answered HTTP ${r.status}.` };
  const rows = parseCsv(r.text.replace(/^﻿/, ''));
  if (rows.length === 0) return { passed: false, detail: 'The CSV is empty.' };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const data = rows.slice(1);
  const problems = [];
  const metrics = { rows: data.length, columns: header.length };
  const missing = check.required_columns.filter((c) => !header.includes(c.toLowerCase()));
  if (missing.length) problems.push(`missing columns: ${missing.join(', ')}`);
  if (data.length < check.min_rows) problems.push(`${data.length} rows, need ${check.min_rows}`);
  const col = (name) => header.indexOf(String(name).toLowerCase());
  if (check.unique_column && col(check.unique_column) >= 0) {
    const i = col(check.unique_column);
    const seen = new Set();
    let dupes = 0;
    for (const row of data) {
      const v = (row[i] || '').trim().toLowerCase();
      if (!v) continue;
      if (seen.has(v)) dupes++;
      else seen.add(v);
    }
    metrics.duplicates = dupes;
    if (dupes) problems.push(`${dupes} duplicate value(s) in ${check.unique_column}`);
  }
  if (check.email_column && col(check.email_column) >= 0) {
    const i = col(check.email_column);
    const domains = new Set();
    let bad = 0;
    for (const row of data) {
      const m = EMAIL.exec((row[i] || '').trim());
      if (!m) bad++;
      else domains.add(m[1].toLowerCase());
    }
    metrics.invalid_emails = bad;
    if (bad) problems.push(`${bad} invalid email(s)`);
    if (check.check_mx && domains.size) {
      const sample = [...domains].slice(0, 25);
      const results = await Promise.all(sample.map((d) => domainReceivesMail(env, d)));
      const dead = sample.filter((_, k) => !results[k]);
      metrics.mail_domains_checked = sample.length;
      metrics.mail_domains_dead = dead.length;
      if (dead.length / sample.length > 0.05) problems.push(`${dead.length} of ${sample.length} sampled email domains do not receive mail (${dead.slice(0, 5).join(', ')})`);
    }
  }
  return { passed: problems.length === 0, detail: problems.join('; ') || `${data.length} rows OK`, metrics };
}

async function runJson(env, check, delivery) {
  const link = pickLink(delivery.links, check, '.json');
  if (!link) return { passed: false, detail: 'No link to a JSON file in the delivery.' };
  const r = await fetchCapped(env, rawUrl(link));
  if (r.status >= 400) return { passed: false, detail: `The JSON link answered HTTP ${r.status}.` };
  let v;
  try {
    v = JSON.parse(r.text);
  } catch {
    return { passed: false, detail: 'The file is not valid JSON.' };
  }
  const items = Array.isArray(v) ? v : Array.isArray(v?.items) ? v.items : Array.isArray(v?.data) ? v.data : null;
  if (!items) return { passed: false, detail: 'Expected a JSON array (or {items: [...]}/{data: [...]}).' };
  const problems = [];
  if (items.length < check.min_items) problems.push(`${items.length} items, need ${check.min_items}`);
  const missingKeys = check.required_keys.filter((k) => !items.every((it) => it && typeof it === 'object' && k in it));
  if (missingKeys.length) problems.push(`not every item has: ${missingKeys.join(', ')}`);
  return { passed: problems.length === 0, detail: problems.join('; ') || `${items.length} items OK`, metrics: { items: items.length } };
}

function runText(check, delivery) {
  const words = (delivery.summary.match(/\S+/g) || []).length;
  const lower = delivery.summary.toLowerCase();
  const missing = check.must_include.filter((s) => !lower.includes(s.toLowerCase()));
  const problems = [];
  if (words < check.min_words) problems.push(`${words} words, need ${check.min_words}`);
  if (missing.length) problems.push(`does not mention: ${missing.join(', ')}`);
  return { passed: problems.length === 0, detail: problems.join('; ') || `${words} words OK`, metrics: { words } };
}

async function runLinksLive(env, check, delivery) {
  const links = delivery.links.slice(0, 20);
  if (links.length < check.min_links) return { passed: false, detail: `${links.length} links, need ${check.min_links}` };
  const statuses = await Promise.all(
    links.map(async (l) => {
      try {
        let r = await fetchCapped(env, l, { method: 'HEAD' });
        if (r.status === 405 || r.status === 403) r = await fetchCapped(env, l);
        return r.status;
      } catch {
        return 0;
      }
    }),
  );
  const dead = links.filter((_, i) => !(statuses[i] >= 200 && statuses[i] < 400));
  return { passed: dead.length === 0, detail: dead.length ? `${dead.length} link(s) do not resolve: ${dead.slice(0, 3).join(', ')}` : `${links.length} links resolve`, metrics: { links: links.length, dead: dead.length } };
}

async function runGithubPr(env, check, delivery) {
  const prs = delivery.links.map((l) => /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(l)).filter(Boolean);
  // With a repo set, only a PR on that repo counts: a link to someone else's green PR proves nothing.
  const pr = check.repo ? prs.find((m) => `${m[1]}/${m[2]}`.toLowerCase() === check.repo.toLowerCase()) : prs[0];
  if (!pr) return { passed: false, detail: check.repo ? `No pull request on ${check.repo} in the delivery.` : 'No GitHub pull request link in the delivery.' };
  const [, owner, repo, num] = pr;
  const headers = { accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) };
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  const p = await fetchCapped(env, `${api}/pulls/${num}`, { headers });
  if (p.status >= 400) return { passed: false, detail: `GitHub answered HTTP ${p.status} for the pull request.` };
  const pull = JSON.parse(p.text);
  const metrics = { state: pull.state, merged: !!pull.merged };
  if (check.require === 'open') return { passed: pull.state === 'open' || !!pull.merged, detail: `PR is ${pull.merged ? 'merged' : pull.state}`, metrics };
  if (check.require === 'merged') return { passed: !!pull.merged, detail: pull.merged ? 'PR is merged' : `PR is ${pull.state}, not merged`, metrics };
  const runs = await fetchCapped(env, `${api}/commits/${pull.head?.sha}/check-runs?per_page=100`, { headers });
  const list = runs.status < 400 ? JSON.parse(runs.text).check_runs || [] : [];
  const pending = list.filter((r) => r.status !== 'completed').length;
  const failed = list.filter((r) => r.status === 'completed' && !['success', 'neutral', 'skipped'].includes(r.conclusion)).length;
  Object.assign(metrics, { check_runs: list.length, pending, failed });
  if (list.length === 0) return { passed: false, detail: 'The PR has no CI check runs.', metrics };
  if (pending) return { passed: false, detail: `${pending} check run(s) still running; re-run checks later`, metrics, retry: true };
  return { passed: failed === 0, detail: failed ? `${failed} check run(s) failed` : `all ${list.length} check runs passed`, metrics };
}

/** Runs every check against a delivery {summary, links}. Never throws; errors become failed results. */
export async function runChecks(env, checks, delivery) {
  const results = await Promise.all(
    checks.map(async (check) => {
      try {
        let r;
        if (check.type === 'csv') r = await runCsv(env, check, delivery);
        else if (check.type === 'json') r = await runJson(env, check, delivery);
        else if (check.type === 'text') r = runText(check, delivery);
        else if (check.type === 'links_live') r = await runLinksLive(env, check, delivery);
        else if (check.type === 'github_pr') r = await runGithubPr(env, check, delivery);
        else r = { passed: false, detail: `unknown check type ${check.type}` };
        return { type: check.type, item: check.item ?? null, ...r };
      } catch (e) {
        return { type: check.type, item: check.item ?? null, passed: false, detail: `could not run: ${String(e?.message || e).slice(0, 200)}`, retry: true };
      }
    }),
  );
  return { results, passed: results.length ? results.every((r) => r.passed) : null };
}

/** Item indexes whose gating checks all passed (items with no checks are not auto-released). */
export function itemsPassing(results, itemCount) {
  const out = [];
  for (let i = 0; i < itemCount; i++) {
    const mine = results.filter((r) => r.item === i);
    const general = results.filter((r) => r.item === null);
    if (mine.length && mine.every((r) => r.passed) && general.every((r) => r.passed)) out.push(i);
  }
  return out;
}
