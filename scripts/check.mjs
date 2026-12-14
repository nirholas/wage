#!/usr/bin/env node
// Zero-dependency static checks, run by `npm run check` and CI:
//   - every .js/.mjs file in src/, web/, scripts/, test/ and examples/ parses (node --check)
//   - every JSON manifest parses
//   - no inline <script> or style= in served HTML (the CSP forbids them)
//   - no stray debugger statements or committed .only tests
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const SKIP = new Set(['node_modules', '.git', '.wrangler', 'contracts']);
const problems = [];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = walk(ROOT);
const rel = (p) => relative(ROOT, p);

for (const f of files.filter((p) => /\.(m?js)$/.test(p))) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (e) {
    problems.push(`${rel(f)}: syntax error\n${String(e.stderr).trim()}`);
  }
  const text = readFileSync(f, 'utf8');
  if (/^\s*debugger;?\s*$/m.test(text)) problems.push(`${rel(f)}: debugger statement`);
  if (rel(f).startsWith('test/') && /\b(it|describe|test)\.only\(/.test(text)) problems.push(`${rel(f)}: .only() left in a test`);
}

for (const f of files.filter((p) => /\.(json|webmanifest)$/.test(p) && !p.endsWith('package-lock.json'))) {
  try {
    JSON.parse(readFileSync(f, 'utf8'));
  } catch (e) {
    problems.push(`${rel(f)}: invalid JSON (${e.message})`);
  }
}

for (const f of files.filter((p) => p.startsWith(join(ROOT, 'web')) && p.endsWith('.html'))) {
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(/<script\b([^>]*)>/g)) {
    if (!/\bsrc=/.test(m[1]) && !/application\/ld\+json/.test(m[1])) problems.push(`${rel(f)}: inline <script> (CSP blocks it)`);
  }
  if (/\sstyle="/.test(text)) problems.push(`${rel(f)}: inline style= attribute (CSP blocks it)`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} problem(s).`);
  process.exit(1);
}
console.log(`check: ${files.length} files scanned, no problems.`);
