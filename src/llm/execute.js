// Run tool calls from any LLM, in any provider's native shape, and answer in that provider's shape.
//
// A tool runner can POST the model's whole response (an OpenAI chat completion, an Anthropic
// message, a Gemini candidate, a Bedrock Converse output, a Responses API output list, a
// watsonx/Cohere/Ollama reply, or raw text from a model without native tools) to
// /api/v1/tools/call?format=<provider>, and append what comes back to the conversation.

import { findTool } from './catalog.js';
import { parseTextToolCalls } from './textcalls.js';
import { parseJsonObjectLoose } from '../lib/http.js';
import { bool } from '../lib/coerce.js';

/** @typedef {{id: string, name: string, arguments: object, raw_name?: string, format?: string}} Call */

let seq = 0;
const genId = () => `call_${Date.now().toString(36)}${(seq++).toString(36)}`;

function argsOf(v) {
  if (v == null || v === '') return {};
  if (typeof v === 'string') return parseJsonObjectLoose(v) ?? { __unparsed: v };
  return typeof v === 'object' && !Array.isArray(v) ? v : { __unparsed: JSON.stringify(v) };
}

/**
 * Pull every tool call out of whatever the client sent. Order is preserved.
 * @returns {{calls: Call[], text: string}} text = any prose the model wrote alongside
 */
export function extractCalls(input) {
  const calls = [];
  const texts = [];
  const push = (c) => calls.push({ id: c.id || genId(), name: c.name, arguments: argsOf(c.arguments), ...(c.format ? { format: c.format } : {}) });
  const seen = new WeakSet();

  function visit(v) {
    if (v == null) return;
    if (typeof v === 'string') {
      const found = parseTextToolCalls(v);
      if (found.length) found.forEach(push);
      else if (v.trim()) texts.push(v);
      return;
    }
    if (Array.isArray(v)) return v.forEach(visit);
    if (typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);

    // Whole responses → their message(s).
    if (Array.isArray(v.choices)) return v.choices.slice(0, 1).forEach((c) => visit(c.message ?? c.delta ?? c.text));
    if (Array.isArray(v.candidates)) return v.candidates.slice(0, 1).forEach((c) => visit(c.content));
    if (v.output && typeof v.output === 'object' && !Array.isArray(v.output) && v.output.message) return visit(v.output.message); // Bedrock Converse
    if (Array.isArray(v.output)) return visit(v.output); // OpenAI Responses
    if (v.message && typeof v.message === 'object' && !v.type) return visit(v.message); // Ollama /api/chat, Cohere v2
    if (Array.isArray(v.messages)) return visit(v.messages[v.messages.length - 1]);

    // OpenAI chat message / Cohere / watsonx / Ollama / Mistral.
    if (Array.isArray(v.tool_calls)) {
      for (const tc of v.tool_calls) {
        const fn = tc.function || tc;
        push({ id: tc.id, name: fn.name, arguments: fn.arguments ?? fn.parameters ?? fn.input });
      }
      if (typeof v.content === 'string' && v.content.trim()) texts.push(v.content);
      return;
    }
    if (v.function_call && v.function_call.name) return push({ name: v.function_call.name, arguments: v.function_call.arguments }); // legacy OpenAI
    // Anthropic content block / Responses item / Bedrock block / Gemini part.
    if (v.type === 'tool_use' || v.type === 'server_tool_use') return push({ id: v.id, name: v.name, arguments: v.input });
    if (v.type === 'function_call' && v.name) return push({ id: v.call_id || v.id, name: v.name, arguments: v.arguments });
    if (v.type === 'function' && v.function) return push({ id: v.id, name: v.function.name, arguments: v.function.arguments });
    if (v.toolUse) return push({ id: v.toolUse.toolUseId, name: v.toolUse.name, arguments: v.toolUse.input });
    if (v.functionCall) return push({ id: v.functionCall.id, name: v.functionCall.name, arguments: v.functionCall.args });
    if (v.type === 'text' && typeof v.text === 'string') return visit(v.text);
    if (v.type === 'output_text' && typeof v.text === 'string') return visit(v.text);
    if (v.type === 'message' && Array.isArray(v.content)) return visit(v.content);
    if (Array.isArray(v.content)) return visit(v.content); // Anthropic/Bedrock message
    if (Array.isArray(v.parts)) return visit(v.parts); // Gemini content
    if (typeof v.content === 'string') return visit(v.content);
    if (typeof v.text === 'string' && Object.keys(v).length <= 2) return visit(v.text);
    if (typeof v.response === 'string') return visit(v.response); // Ollama /api/generate
    if (typeof v.generated_text === 'string') return visit(v.generated_text); // TGI / HF text-generation
    if (Array.isArray(v.results) && v.results[0]?.generated_text) return visit(v.results[0].generated_text); // watsonx text generation

    // Plain {name, arguments} (and every common spelling), or a list of them.
    const name = v.name ?? v.tool ?? v.tool_name ?? v.function_name;
    if (typeof name === 'string') {
      return push({ id: v.id || v.call_id || v.tool_call_id, name, arguments: v.arguments ?? v.args ?? v.input ?? v.parameters ?? v.params ?? v.tool_input });
    }
    if (Array.isArray(v.calls)) return visit(v.calls);
    if (Array.isArray(v.tool_calls_list)) return visit(v.tool_calls_list);
  }

  visit(input);
  return { calls, text: texts.join('\n').trim() };
}

// ---------------------------------------------------------------- argument coercion

/** Make model-written arguments match the schema where the intent is unambiguous. */
export function coerceArgs(args, schema) {
  const out = {};
  const props = schema?.properties || {};
  for (const [k0, v0] of Object.entries(args || {})) {
    if (v0 === null || v0 === undefined) continue; // strict-mode nulls mean "not given"
    // Models sometimes change key case or use hyphens: jobId, job-id → job_id.
    const k = k0 in props ? k0 : Object.keys(props).find((p) => p === snake(k0)) || k0;
    out[k] = coerceValue(v0, props[k]);
  }
  // A single path parameter called something else ("job_id" for ":id") is common.
  if (props.id && out.id == null) {
    for (const alias of ['job_id', 'jobId', 'proposal_id_path', 'agent_id', 'payout_id']) {
      if (typeof out[alias] === 'string' && !(alias in props)) {
        out.id = out[alias];
        delete out[alias];
        break;
      }
    }
  }
  return out;
}

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();

function coerceValue(v, s) {
  if (!s) return v;
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
  if (type === 'integer' || type === 'number') {
    if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
    return v;
  }
  if (type === 'boolean') return typeof v === 'boolean' ? v : bool(v);
  if (type === 'string') {
    if (typeof v === 'number') return String(v);
    if (s.enum && typeof v === 'string') return s.enum.find((e) => String(e).toLowerCase() === v.trim().toLowerCase()) ?? v;
    return v;
  }
  if (type === 'array') {
    let arr = v;
    if (typeof v === 'string') {
      const t = v.trim();
      try {
        arr = t.startsWith('[') ? JSON.parse(t) : t.split(/\n|,(?![^{]*})/).map((x) => x.trim()).filter(Boolean);
      } catch {
        arr = [v];
      }
    }
    if (!Array.isArray(arr)) arr = [arr];
    return arr.map((x) => coerceValue(x, s.items));
  }
  if (type === 'object') {
    if (typeof v === 'string') return parseJsonObjectLoose(v) ?? v;
    if (v && typeof v === 'object' && s.properties) return coerceArgs(v, s);
    return v;
  }
  return v;
}

// ---------------------------------------------------------------- execution

/**
 * Run one call through the REST router with the caller's credentials.
 * @returns {Promise<{id, name, ok, status, data, error?}>}
 */
export async function runCall(call, request, dispatch) {
  const tool = findTool(call.name);
  if (!tool) {
    return {
      id: call.id,
      name: call.name,
      ok: false,
      status: 404,
      data: { error: { code: 'unknown_tool', message: `There is no tool named "${call.name}". GET /api/v1/tools lists them; names start with wage_.` } },
    };
  }
  if (call.arguments?.__unparsed !== undefined) {
    return {
      id: call.id,
      name: tool.name,
      ok: false,
      status: 400,
      data: { error: { code: 'bad_arguments', message: 'The arguments were not a JSON object. Send them as {"key": "value", …}.', received: String(call.arguments.__unparsed).slice(0, 200) } },
    };
  }
  const args = coerceArgs(call.arguments, tool.schema);
  const { op } = tool;
  const rest = { ...args };
  const missing = [];
  const path = op.path.replace(/:(\w+)/g, (_, k) => {
    const v = rest[k];
    delete rest[k];
    if (v == null || v === '') missing.push(k);
    return encodeURIComponent(String(v ?? ''));
  });
  if (missing.length) {
    return { id: call.id, name: tool.name, ok: false, status: 400, data: { error: { code: 'bad_arguments', message: `Missing ${missing.join(', ')} (the ${missing.length > 1 ? 'ids' : 'id'} in the URL).` } } };
  }
  const url = new URL(path, request.url);
  const headers = { accept: 'application/json' };
  for (const h of ['authorization', 'x-api-key', 'cf-connecting-ip', 'x-forwarded-for']) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  let body;
  if (op.method === 'GET') {
    for (const [k, v] of Object.entries(rest)) if (v != null && v !== '') url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  } else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(rest);
  }
  const res = await dispatch(new Request(url, { method: op.method, headers, body }));
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  if (res.status === 401 && data?.error) {
    data.error.hint = 'Get an API key with wage_auth_register (no wallet needed), then send it as Authorization: Bearer <api_key>.';
  }
  return { id: call.id, name: tool.name, ok: res.ok, status: res.status, data };
}

// ---------------------------------------------------------------- result formatting

/** Compact JSON, truncated so one tool result cannot flood a small context window. */
export function resultText(r, maxChars = 24000) {
  const s = JSON.stringify(r.ok ? r.data : { error: r.data?.error ?? r.data, status: r.status });
  return s.length > maxChars ? `${s.slice(0, maxChars)}… [truncated ${s.length - maxChars} chars; ask for fewer items, e.g. limit=5]` : s;
}

/**
 * Tool results as the messages each provider expects next in the conversation.
 * Returns {messages: [...]} so the caller can append them in order.
 */
export function formatResults(format, results, { maxChars } = {}) {
  const txt = (r) => resultText(r, maxChars);
  switch (format) {
    case 'openai':
    case 'openai-strict':
    case 'watsonx':
    case 'cohere':
      // No `name` field: OpenAI rejects unknown keys on tool messages in some versions.
      return { messages: results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: txt(r) })) };
    case 'openai-responses':
      return { messages: results.map((r) => ({ type: 'function_call_output', call_id: r.id, output: txt(r) })) };
    case 'anthropic':
      return { messages: [{ role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: txt(r), ...(r.ok ? {} : { is_error: true }) })) }] };
    case 'gemini':
      return {
        messages: [
          {
            role: 'user',
            parts: results.map((r) => ({ functionResponse: { name: r.name, ...(r.id && !r.id.startsWith('call_') ? { id: r.id } : {}), response: r.ok ? { result: JSON.parse(txtSafe(r, maxChars)) } : { error: r.data?.error ?? r.data } } })),
          },
        ],
      };
    case 'bedrock':
      return {
        messages: [
          { role: 'user', content: results.map((r) => ({ toolResult: { toolUseId: r.id, content: [{ text: txt(r) }], status: r.ok ? 'success' : 'error' } })) },
        ],
      };
    case 'text':
    case 'hermes':
      return { messages: [{ role: 'user', content: results.map((r) => `<tool_response>\n${JSON.stringify({ name: r.name, content: JSON.parse(txtSafe(r, maxChars)) })}\n</tool_response>`).join('\n') }] };
    case 'react':
      return { messages: [{ role: 'user', content: results.map((r) => `Observation: ${txt(r)}`).join('\n') }] };
    default:
      return { messages: results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: txt(r) })) };
  }
}

/** resultText that is always valid JSON (truncation would break it): falls back to a JSON string. */
function txtSafe(r, maxChars) {
  const t = resultText(r, maxChars);
  try {
    JSON.parse(t);
    return t;
  } catch {
    return JSON.stringify(t);
  }
}
