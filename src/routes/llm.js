// /api/v1/tools: the marketplace as tools for any LLM. See src/llm/*.

import { BRAND } from '../config.js';
import { FORMATS, PROFILES, formatTools, resolveFormat, toolsFor, findTool } from '../llm/catalog.js';
import { extractCalls, formatResults, runCall } from '../llm/execute.js';
import { toolPrompt } from '../llm/textcalls.js';
import { bad, json, text } from '../lib/http.js';

const PROMPT_STYLES = ['hermes', 'json', 'react', 'pythonic'];
const MAX_CALLS = 10;

function profileTools(url) {
  const profile = url.searchParams.get('profile') || 'agent';
  const tools = toolsFor(profile);
  if (!tools) throw bad(`profile must be one of: ${Object.keys(PROFILES).join(', ')}.`);
  return tools;
}

/** GET /api/v1/tools?format=openai&profile=agent → the tool list in that provider's format. */
export function listTools(request) {
  const url = new URL(request.url);
  const asked = url.searchParams.get('format') || 'openai';
  if (PROMPT_STYLES.includes(asked) || asked === 'text') return toolPromptRoute(request, asked === 'text' ? 'hermes' : asked);
  const format = resolveFormat(asked);
  if (!format) throw bad(`format must be one of: ${[...Object.keys(FORMATS), ...PROMPT_STYLES].join(', ')} (or a provider name such as grok, nvidia, ollama).`);
  const out = formatTools(format, profileTools(url), { origin: url.origin });
  return json(out, 200, { 'cache-control': 'public, max-age=300' });
}

/** GET /api/v1/tools/formats → what every format and profile is, with copy-paste URLs. */
export function listFormats(request) {
  const origin = new URL(request.url).origin;
  return json({
    formats: Object.entries(FORMATS).map(([name, description]) => ({ name, description, url: `${origin}/api/v1/tools?format=${name}&profile=agent` })),
    text_prompt_styles: PROMPT_STYLES.map((s) => ({ name: s, url: `${origin}/api/v1/tools/prompt?style=${s}&profile=agent` })),
    profiles: Object.fromEntries(Object.entries(PROFILES).map(([k, v]) => [k, v ? v.map((n) => `wage_${n}`) : 'every tool'])),
    execute: {
      url: `${origin}/api/v1/tools/call?format=<format>`,
      body: "The model's response as your provider returned it (whole response, one message, a list of tool calls, or raw text). Send your API key as usual.",
      returns: '{calls, results, messages, text, done}: append `messages` to the conversation; done=true when the model made no tool call.',
      dry_run: `${origin}/api/v1/tools/call?dry_run=1 parses the calls without running them, so you can ask a human before money moves.`,
    },
    mcp: { open: `${origin}/mcp`, oauth: `${origin}/mcp/oauth` },
    openapi: `${origin}/api/v1/openapi.json`,
    guide: `${origin}/api/v1/llm.md`,
  });
}

/** GET /api/v1/tools/prompt?style=hermes → a system prompt for models without native tool calling. */
export function toolPromptRoute(request, forcedStyle) {
  const url = new URL(request.url);
  const style = forcedStyle || url.searchParams.get('style') || 'hermes';
  if (!PROMPT_STYLES.includes(style)) throw bad(`style must be one of: ${PROMPT_STYLES.join(', ')}.`);
  const compact = ['1', 'true', 'yes'].includes(String(url.searchParams.get('compact')).toLowerCase());
  return text(toolPrompt(profileTools(url), { style, origin: url.origin, brand: BRAND.name, compact }));
}

async function readAny(request, maxBytes = 256 * 1024) {
  const raw = await request.text();
  if (raw.length > maxBytes) throw bad(`Body too large (max ${maxBytes} bytes).`);
  const t = raw.trim();
  if (!t) throw bad('Send the model output (JSON or text) as the body.');
  if (/^[{["]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      /* raw text that starts with a brace; parse it as text */
    }
  }
  return t;
}

/**
 * POST /api/v1/tools/call?format=openai[&dry_run=1][&max_chars=8000]
 * Body: anything a model or SDK produced. Runs every tool call in it, in order.
 */
export async function callTools(request, env, _params, dispatch) {
  const url = new URL(request.url);
  const format = url.searchParams.get('format') ? resolveFormat(url.searchParams.get('format')) || url.searchParams.get('format') : 'openai';
  const dry = ['1', 'true', 'yes'].includes(String(url.searchParams.get('dry_run')).toLowerCase());
  const maxChars = Math.min(Math.max(Number(url.searchParams.get('max_chars')) || 24000, 500), 200000);
  const body = await readAny(request);
  const { calls, text: prose } = extractCalls(body);
  if (calls.length > MAX_CALLS) throw bad(`At most ${MAX_CALLS} tool calls per request (got ${calls.length}).`);

  const described = calls.map((c) => {
    const t = findTool(c.name);
    return {
      id: c.id,
      name: t ? t.name : c.name,
      arguments: c.arguments,
      known: !!t,
      read_only: !!t?.annotations.readOnlyHint,
      moves_money: !!t?.annotations.destructiveHint,
      ...(c.format ? { parsed_from: c.format } : {}),
    };
  });
  if (dry) return json({ calls: described, text: prose, done: calls.length === 0 });

  const results = [];
  for (const c of calls) results.push(await runCall(c, request, dispatch));
  return json({
    calls: described,
    results: results.map((r) => ({ id: r.id, name: r.name, ok: r.ok, status: r.status, data: r.data })),
    ...formatResults(format, results, { maxChars }),
    text: prose,
    done: calls.length === 0,
  });
}
