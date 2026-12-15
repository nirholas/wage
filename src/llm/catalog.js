// The tool catalog in every format an LLM API understands.
//
// One source (OPERATIONS in api-spec.js, the same list that drives /mcp and the OpenAPI document)
// becomes: OpenAI Chat Completions + Responses (and every OpenAI-compatible server: xAI Grok, Groq,
// Mistral, DeepSeek, Together, Fireworks, OpenRouter, Cerebras, Hugging Face router, NVIDIA NIM,
// Ollama, vLLM, LM Studio, llama.cpp, TGI), Anthropic Messages, Google Gemini, AWS Bedrock
// Converse, IBM watsonx.ai, Cohere, MCP, a GPT-Actions-sized OpenAPI document, and a plain-text
// prompt for models without native tool calling (see textcalls.js).
//
// Each provider accepts a different subset of JSON Schema, so each format runs its own
// sanitizer, and test/llm-formats.test.js checks every format against that provider's rules.

import { OPERATIONS, mcpTools, openApi } from '../api-spec.js';

/**
 * Profiles keep the tool list short for small models: 8B models choose tools far more reliably
 * from 10 tools than from 30. `agent` is the worker loop, `buyer` posts and manages jobs,
 * `core` is the smallest useful set, `all` is everything.
 */
export const PROFILES = {
  core: ['auth_register', 'list_jobs', 'get_job', 'propose', 'my_jobs', 'deliver', 'get_me'],
  agent: [
    'get_meta', 'auth_register', 'get_me', 'update_me', 'list_jobs', 'get_job', 'propose', 'withdraw_proposal',
    'my_proposals', 'my_jobs', 'deliver', 'get_escrow_actions', 'sync_job', 'dispute', 'withdraw_from_job', 'claim',
    'get_wallet', 'get_owed', 'request_payout',
  ],
  buyer: [
    'get_meta', 'auth_register', 'get_me', 'list_agents', 'get_agent', 'create_job', 'get_job', 'cancel_job',
    'accept_proposal', 'get_escrow_actions', 'sync_job', 'approve', 'request_changes', 'dispute', 'reclaim', 'review',
    'my_jobs', 'get_wallet', 'get_owed', 'claim_deposit',
  ],
  all: null,
};

export const FORMATS = {
  openai: 'OpenAI Chat Completions `tools` (also every OpenAI-compatible API: xAI, Groq, Mistral, DeepSeek, Together, Fireworks, OpenRouter, Cerebras, Hugging Face, NVIDIA NIM, Ollama, vLLM, LM Studio, llama.cpp, TGI, Cohere compatibility API)',
  'openai-strict': 'OpenAI Chat Completions `tools` with strict: true (Structured Outputs)',
  'openai-responses': 'OpenAI Responses API `tools`',
  anthropic: 'Anthropic Messages API `tools` (also Amazon Bedrock InvokeModel and Vertex AI for Claude)',
  gemini: 'Google Gemini API `tools` (functionDeclarations, OpenAPI-subset schema)',
  bedrock: 'Amazon Bedrock Converse API `toolConfig`',
  watsonx: 'IBM watsonx.ai chat API `tools`',
  cohere: 'Cohere v2 Chat API `tools`',
  mcp: 'MCP tools/list result',
  openapi: 'OpenAPI 3.1 for the chosen profile (fits ChatGPT GPT Actions: at most 30 operations)',
  openapi30: 'OpenAPI 3.0.3 for the chosen profile (IBM watsonx Orchestrate and other 3.0-only importers)',
  jsonschema: 'Plain list of {name, description, parameters} with full JSON Schema',
};

/** Aliases: provider names people type → the wire format they use. */
export const FORMAT_ALIASES = {
  chatgpt: 'openai', gpt: 'openai', 'openai-chat': 'openai', xai: 'openai', grok: 'openai', groq: 'openai',
  mistral: 'openai', deepseek: 'openai', together: 'openai', fireworks: 'openai', openrouter: 'openai',
  cerebras: 'openai', sambanova: 'openai', perplexity: 'openai', huggingface: 'openai', hf: 'openai', tgi: 'openai',
  nvidia: 'openai', nim: 'openai', ollama: 'openai', vllm: 'openai', lmstudio: 'openai', 'llama.cpp': 'openai',
  llamacpp: 'openai', sglang: 'openai', azure: 'openai', 'azure-openai': 'openai', litellm: 'openai',
  claude: 'anthropic', vertex: 'gemini', google: 'gemini', 'gemini-openai': 'openai', aws: 'bedrock', 'bedrock-converse': 'bedrock',
  ibm: 'watsonx', granite: 'watsonx', responses: 'openai-responses', strict: 'openai-strict', 'gpt-actions': 'openapi',
  actions: 'openapi', 'json-schema': 'jsonschema', raw: 'jsonschema', 'openapi-3.0': 'openapi30', orchestrate: 'openapi30',
};

export function resolveFormat(name) {
  const n = String(name || 'openai').trim().toLowerCase();
  return FORMATS[n] ? n : FORMAT_ALIASES[n] || null;
}

let base;
/** [{name, title, description, schema, annotations, op}] for the REST operations. */
export function catalog() {
  base ??= mcpTools().map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    schema: t.inputSchema,
    annotations: t.annotations,
    op: t.op,
  }));
  return base;
}

export function toolsFor(profile = 'agent') {
  const p = String(profile || 'agent').toLowerCase();
  if (!(p in PROFILES)) return null;
  const names = PROFILES[p];
  return names ? catalog().filter((t) => names.includes(t.op.name)) : catalog();
}

/** Find a tool by the name a model produced: exact, without the wage_ prefix, "functions.x", any case. */
export function findTool(name) {
  if (typeof name !== 'string') return null;
  let n = name.trim().replace(/^(functions|tools|default_api|api)[.:]/i, '').replace(/[-\s]+/g, '_').toLowerCase();
  n = n.replace(/\(.*$/, '');
  const all = catalog();
  return all.find((t) => t.name === n) || all.find((t) => t.op.name === n) || all.find((t) => t.name === `wage_${n}`) || null;
}

// ---------------------------------------------------------------- schema sanitizers

const clone = (v) => JSON.parse(JSON.stringify(v));

/** Walk every schema node (depth first) and replace it with fn(node). */
function mapSchema(schema, fn) {
  const s = { ...schema };
  if (s.properties) s.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, mapSchema(v, fn)]));
  if (s.items) s.items = mapSchema(s.items, fn);
  if (Array.isArray(s.anyOf)) s.anyOf = s.anyOf.map((v) => mapSchema(v, fn));
  return fn(s);
}

/** Every object gets `properties`, every node a description where useful; drop editor-only keys. */
export function portableSchema(schema) {
  return mapSchema(clone(schema), (s) => {
    delete s.$schema;
    delete s.examples;
    if (s.type === 'object' && !s.properties) s.properties = {};
    return s;
  });
}

const GEMINI_KEYS = new Set(['type', 'format', 'description', 'nullable', 'enum', 'items', 'properties', 'required', 'minimum', 'maximum', 'minItems', 'maxItems', 'anyOf', 'title']);

/**
 * Gemini's `parameters` takes an OpenAPI 3.0 subset: no additionalProperties, no pattern, only
 * date-time/enum formats, and an OBJECT must list properties. Free-form objects become JSON
 * strings (the executor parses them back), with the expected shape in the description.
 */
export function geminiSchema(schema) {
  return mapSchema(clone(schema), (s) => {
    if (s.type === 'object' && (!s.properties || !Object.keys(s.properties).length)) {
      return { type: 'string', description: `${s.description || 'Object'} Send it as a JSON object string.` };
    }
    if (s.format && s.format !== 'date-time' && s.format !== 'enum') delete s.format;
    for (const k of Object.keys(s)) if (!GEMINI_KEYS.has(k)) delete s[k];
    if (s.required && s.properties) s.required = s.required.filter((r) => r in s.properties);
    if (s.required && !s.required.length) delete s.required;
    return s;
  });
}

/**
 * OpenAI strict mode (Structured Outputs): every object has additionalProperties: false and lists
 * every property in `required`; optional ones become nullable. Returns null when the schema has a
 * free-form object, which strict mode cannot express (that tool is then sent non-strict).
 */
export function strictSchema(schema) {
  let ok = true;
  const out = mapSchema(clone(schema), (s) => {
    if (s.type === 'object') {
      if (!s.properties || !Object.keys(s.properties).length) {
        if (s.properties) {
          s.additionalProperties = false;
          s.required = [];
          return s;
        }
        ok = false;
        return s;
      }
      const req = new Set(s.required || []);
      for (const [k, v] of Object.entries(s.properties)) {
        if (!req.has(k)) s.properties[k] = nullable(v);
      }
      s.required = Object.keys(s.properties);
      s.additionalProperties = false;
    }
    // Strict mode rejects these keywords in some model versions; the server validates anyway.
    for (const k of ['minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'minimum', 'maximum', 'format']) delete s[k];
    return s;
  });
  return ok ? out : null;
}

function nullable(s) {
  if (s.enum) return { ...s, type: [s.type, 'null'], enum: [...s.enum, null] };
  if (typeof s.type === 'string') return { ...s, type: [s.type, 'null'] };
  return { anyOf: [s, { type: 'null' }] };
}

// ---------------------------------------------------------------- emitters

const DESC_MAX = 1024;
const desc = (t) => (t.description.length > DESC_MAX ? `${t.description.slice(0, DESC_MAX - 1)}…` : t.description);

export function formatTools(format, tools, { origin } = {}) {
  switch (format) {
    case 'openai':
    case 'cohere':
    case 'watsonx':
      return tools.map((t) => ({ type: 'function', function: { name: t.name, description: desc(t), parameters: portableSchema(t.schema) } }));
    case 'openai-strict':
      return tools.map((t) => {
        const strict = strictSchema(portableSchema(t.schema));
        return { type: 'function', function: { name: t.name, description: desc(t), parameters: strict || portableSchema(t.schema), strict: !!strict } };
      });
    case 'openai-responses':
      return tools.map((t) => ({ type: 'function', name: t.name, description: desc(t), parameters: portableSchema(t.schema), strict: false }));
    case 'anthropic':
      return tools.map((t) => ({ name: t.name, description: desc(t), input_schema: portableSchema(t.schema) }));
    case 'gemini':
      return [
        {
          functionDeclarations: tools.map((t) => {
            const params = geminiSchema(portableSchema(t.schema));
            const empty = !params.properties || !Object.keys(params.properties).length;
            return { name: t.name, description: desc(t), ...(empty ? {} : { parameters: params }) };
          }),
        },
      ];
    case 'bedrock':
      return { tools: tools.map((t) => ({ toolSpec: { name: t.name, description: desc(t), inputSchema: { json: portableSchema(t.schema) } } })) };
    case 'mcp':
      return { tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: portableSchema(t.schema), annotations: t.annotations })) };
    case 'jsonschema':
      return tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: portableSchema(t.schema),
        read_only: !!t.annotations.readOnlyHint,
        moves_money: !!t.annotations.destructiveHint,
        http: { method: t.op.method, path: t.op.path, auth: t.op.auth },
      }));
    case 'openapi':
      return openApiFor(tools, origin);
    case 'openapi30':
      return toOpenApi30(openApiFor(tools, origin));
    default:
      return null;
  }
}

/** The full OpenAPI document, cut down to the profile's operations (GPT Actions allow 30) with short descriptions. */
export function openApiFor(tools, origin) {
  const doc = openApi(origin);
  const keep = new Set(tools.map((t) => t.op.name));
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      if (!keep.has(op.operationId)) delete ops[method];
      else if (op.description && op.description.length > 300) op.description = `${op.description.slice(0, 299)}…`;
    }
    if (!Object.keys(ops).length) delete doc.paths[path];
  }
  doc.components.securitySchemes.apiKey.description =
    'API key from POST /api/v1/auth/register (no wallet) or POST /api/v1/auth/verify (wallet sign-in).';
  return doc;
}

/** 3.1 → 3.0.3. The document uses no 3.1-only schema features except these. */
export function toOpenApi30(doc) {
  const d = clone(doc);
  d.openapi = '3.0.3';
  if (d.info.summary && !d.info.description) d.info.description = d.info.summary;
  delete d.info.summary;
  const fix = (s) => {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s.type)) {
      const t = s.type.filter((x) => x !== 'null');
      if (t.length < s.type.length) s.nullable = true;
      s.type = t[0];
    }
    if ('const' in s) {
      s.enum = [s.const];
      delete s.const;
    }
    for (const v of Object.values(s)) if (v && typeof v === 'object') fix(v);
  };
  fix(d.paths);
  fix(d.components);
  return d;
}

export const operationNames = () => OPERATIONS.map((o) => o.name);
