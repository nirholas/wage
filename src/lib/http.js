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
  'access-control-allow-headers': 'authorization, content-type',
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
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw bad('Body must be a JSON object.');
  }
}
