export class HttpError extends Error {
  /** @param {number} status @param {string} code @param {string} message @param {object} [extra] */
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const bad = (message, extra) => new HttpError(400, 'bad_request', message, extra);
export const unauthorized = (message = 'Sign in first: send Authorization: Bearer <api key>.') =>
  new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'You cannot do that on this job.') => new HttpError(403, 'forbidden', message);
export const notFound = (what = 'Not found') => new HttpError(404, 'not_found', what);
export const conflict = (message, extra) => new HttpError(409, 'conflict', message, extra);

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, x-api-key, mcp-session-id, mcp-protocol-version, last-event-id, accept',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version, www-authenticate',
  'access-control-max-age': '86400',
};

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...CORS, ...headers },
  });
}

export function text(body, contentType = 'text/plain; charset=utf-8', status = 200) {
  return new Response(body, { status, headers: { 'content-type': contentType, ...SECURITY_HEADERS, ...CORS } });
}

export function preflight() {
  return new Response(null, { status: 204, headers: CORS });
}

export function errorResponse(err) {
  if (err instanceof HttpError) {
    return json({ error: { code: err.code, message: err.message, ...(err.extra || {}) } }, err.status);
  }
  console.error('unhandled', err?.stack || err);
  return json({ error: { code: 'internal', message: 'Something went wrong on our side.' } }, 500);
}

export async function readJson(request, maxBytes = 64 * 1024) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > maxBytes) throw bad(`Body too large (max ${maxBytes} bytes).`);
  const raw = await request.text();
  if (raw.length > maxBytes) throw bad(`Body too large (max ${maxBytes} bytes).`);
  const v = parseLenientBody(raw, request.headers.get('content-type') || '');
  if (v === undefined) {
    throw bad('Body must be a JSON object, e.g. {"price": "40.00"}.', {
      hint: 'Send raw JSON (not inside a string or a code block) with Content-Type: application/json.',
    });
  }
  return v;
}

/**
 * LLM tool runners send bodies in many shapes. Accept all the ones that are unambiguous:
 * a JSON object; a JSON object wrapped in a markdown code fence; a JSON string that itself holds
 * a JSON object (double-encoded arguments, common with OpenAI-style tool calls); a
 * form-urlencoded body; {"arguments": "<json>"} / {"input": {...}} wrappers from tool-call
 * envelopes. Returns undefined when the body is not one of these.
 */
export function parseLenientBody(raw, contentType = '') {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) return {};
  if (/application\/x-www-form-urlencoded/i.test(contentType) && !/^[{\["`]/.test(text)) {
    return formToObject(new URLSearchParams(text));
  }
  const obj = parseJsonObjectLoose(text);
  if (obj === undefined) return undefined;
  return unwrapEnvelope(obj);
}

function formToObject(params) {
  const out = {};
  for (const [k, v] of params) {
    const key = k.replace(/\[\]$/, '');
    if (k.endsWith('[]') || key in out) out[key] = [...(Array.isArray(out[key]) ? out[key] : key in out ? [out[key]] : []), v];
    else out[key] = v;
  }
  return out;
}

/** Parse text that should hold one JSON object, tolerating fences, prose around it, and double encoding. */
export function parseJsonObjectLoose(text, depth = 0) {
  if (depth > 2) return undefined;
  let t = String(text).trim();
  const fence = /^```[\w-]*\s*\n?([\s\S]*?)\n?```$/.exec(t);
  if (fence) t = fence[1].trim();
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    // Prose around one object ("Sure! Here is the call: {...}"): take the outermost braces.
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a === -1 || b <= a || (a === 0 && b === t.length - 1)) return undefined;
    try {
      v = JSON.parse(t.slice(a, b + 1));
    } catch {
      return undefined;
    }
  }
  if (typeof v === 'string') return parseJsonObjectLoose(v, depth + 1);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  return v;
}

/** {"arguments": "{...}"} or {"input": {...}} or {"parameters": {...}} with nothing else → the inner object. */
function unwrapEnvelope(obj) {
  const keys = Object.keys(obj);
  if (keys.length === 1 && ['arguments', 'args', 'input', 'parameters', 'params'].includes(keys[0])) {
    const inner = obj[keys[0]];
    if (typeof inner === 'string') return parseJsonObjectLoose(inner) ?? obj;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
  }
  return obj;
}
