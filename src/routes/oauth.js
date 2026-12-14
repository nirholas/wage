// OAuth 2.1 for remote MCP clients (Claude.ai and Claude Desktop connectors, ChatGPT connectors,
// Claude Code, Cursor, VS Code, MCP Inspector, …), per the MCP authorization spec:
//   - RFC 9728 protected resource metadata   /.well-known/oauth-protected-resource[/mcp[/oauth]]
//   - RFC 8414 authorization server metadata /.well-known/oauth-authorization-server (+ openid-configuration alias)
//   - RFC 7591 dynamic client registration    POST /oauth/register
//   - Client ID Metadata Documents            client_id = https URL of the client's JSON metadata
//   - Authorization code + PKCE (S256 only)   GET/POST /oauth/authorize, POST /oauth/token
//   - Refresh token rotation, RFC 7009 revoke  POST /oauth/token (refresh_token), POST /oauth/revoke
//
// An access token is an ordinary Wage API key (an api_keys row labelled "oauth:<client>"), so every
// REST route and /mcp accept it unchanged, and the user can see and revoke it like any other key.

import { BRAND } from '../config.js';
import { authenticate, clientIp, issueApiKey, rateLimit } from '../lib/auth.js';
import { one, run } from '../lib/db.js';
import { HttpError, parseLenientBody } from '../lib/http.js';
import { base64url, now, sha256Hex } from '../lib/ids.js';
import { probeAllowed } from '../lib/probe.js';
import { cleanText } from '../lib/safety.js';
import { createWalletless } from './accounts.js';

const CODE_TTL = 300;
const SCOPE = 'wage';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
};

const oj = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...CORS, ...extra },
  });
const oauthError = (error, description, status = 400) => oj({ error, error_description: description }, status);

export const oauthPreflight = () => new Response(null, { status: 204, headers: { ...CORS, 'access-control-max-age': '86400' } });

// ---------------------------------------------------------------- metadata

export function protectedResource(request) {
  const url = new URL(request.url);
  const suffix = url.pathname.replace(/^\/\.well-known\/oauth-protected-resource/, '');
  // The root document covers every MCP endpoint (clients match resources by path prefix).
  const resource = `${url.origin}${suffix || '/mcp'}`;
  return oj(
    {
      resource,
      resource_name: `${BRAND.name} MCP`,
      authorization_servers: [url.origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_documentation: `${url.origin}/api/v1/llm.md`,
    },
    200,
    { 'cache-control': 'public, max-age=3600' },
  );
}

export function authorizationServer(request) {
  const o = new URL(request.url).origin;
  return oj(
    {
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`,
      revocation_endpoint: `${o}/oauth/revoke`,
      scopes_supported: [SCOPE],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${o}/api/v1/llm.md`,
    },
    200,
    { 'cache-control': 'public, max-age=3600' },
  );
}

// ---------------------------------------------------------------- clients

/** https anywhere; http only on loopback; private-use schemes (cursor://, vscode://) for native apps. */
function validRedirect(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !['javascript:', 'data:', 'file:', 'blob:', 'vbscript:', 'about:', 'ws:', 'wss:'].includes(u.protocol);
}

const isLoopback = (u) => u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);

/** Exact match, except loopback redirects may use any port (RFC 8252 §7.3). */
function redirectAllowed(registered, uri) {
  if (registered.includes(uri)) return true;
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (!isLoopback(u)) return false;
  return registered.some((r) => {
    try {
      const x = new URL(r);
      return isLoopback(x) && x.hostname === u.hostname && x.pathname === u.pathname && x.search === u.search;
    } catch {
      return false;
    }
  });
}

export async function registerClient(request, env) {
  if (!(await rateLimit(env, 'oauth-register', clientIp(request), 30, 3600))) return oauthError('slow_down', 'Too many client registrations. Try again later.', 429);
  const body = parseLenientBody(await request.text(), request.headers.get('content-type') || '');
  if (!body) return oauthError('invalid_client_metadata', 'Body must be a JSON object.');
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10) return oauthError('invalid_redirect_uri', 'redirect_uris must list 1 to 10 URIs.');
  const badUri = uris.find((u) => !validRedirect(u) || u.length > 2000);
  if (badUri) return oauthError('invalid_redirect_uri', `Not allowed: ${badUri.slice(0, 200)}. Use https, http on localhost, or an app scheme.`);
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
    // We only issue public clients; tell the client what it got rather than failing.
  }
  const clientId = `wagecl_${base64url(crypto.getRandomValues(new Uint8Array(18)))}`;
  const name = cleanText(body.client_name, 100) || 'MCP client';
  await run(env.DB, 'INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)', clientId, name, JSON.stringify(uris), now());
  return oj(
    {
      client_id: clientId,
      client_id_issued_at: now(),
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    },
    201,
  );
}

/** Load a client: a registered id, or a Client ID Metadata Document URL (fetched, then cached). */
async function loadClient(env, clientId, ip = 'unknown') {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 2000) return null;
  const row = await one(env.DB, 'SELECT * FROM oauth_clients WHERE client_id = ?', clientId);
  if (row && (!clientId.startsWith('https://') || row.created_at > now() - 86400)) {
    return { id: row.client_id, name: row.name, redirect_uris: JSON.parse(row.redirect_uris) };
  }
  // Fetching a metadata document is an outbound request plus a D1 write on an unauthenticated
  // GET: only public hosts, and rate-limited per IP like client registration.
  if (!probeAllowed(clientId)) return null;
  if (!(await rateLimit(env, 'oauth-cimd', ip, 30, 3600))) return null;
  const fetcher = env.CLIENT_METADATA_FETCH || fetch;
  let doc;
  try {
    const res = await fetcher(clientId, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 20000) return null;
    const raw = await res.text();
    if (raw.length > 20000) return null;
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || doc.client_id !== clientId || !Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) return null;
  const uris = doc.redirect_uris.map(String).filter(validRedirect).slice(0, 10);
  if (!uris.length) return null;
  const name = cleanText(doc.client_name, 100) || new URL(clientId).hostname;
  await run(
    env.DB,
    `INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(client_id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, created_at = excluded.created_at`,
    clientId, name, JSON.stringify(uris), now(),
  );
  return { id: clientId, name, redirect_uris: uris };
}

// ---------------------------------------------------------------- authorize

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(title, bodyHtml, nonce, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · ${esc(BRAND.name)}</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--fg:#16181d;--muted:#5b6170;--bg:#f6f6f3;--card:#fff;--line:#d9dbe0;--accent:#1f6f4a}
@media (prefers-color-scheme:dark){:root{--fg:#ececec;--muted:#a3a8b3;--bg:#121316;--card:#1b1d22;--line:#30333a;--accent:#4cc38a}}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:30rem;margin:3rem auto;padding:0 1rem}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:.4rem 0}.muted{color:var(--muted);font-size:.9rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1.1rem;margin:1rem 0}
label{display:block;font-weight:600;margin:.6rem 0 .25rem}input{width:100%;padding:.55rem .6rem;border:1px solid var(--line);border-radius:7px;background:transparent;color:inherit;font:inherit}
button{margin-top:.8rem;padding:.6rem 1rem;border:0;border-radius:7px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer;width:100%}
button.secondary{background:transparent;color:var(--fg);border:1px solid var(--line)}code{font-size:.85em}.err{color:#c0392b}
</style></head><body><main>${bodyHtml}</main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

const errorPage = (msg, nonce) => page('Cannot connect', `<h1>Cannot connect</h1><p class="err">${esc(msg)}</p>`, nonce, 400);

const AUTH_FIELDS = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource', 'response_type'];

/** Validate an authorize request (GET query or POST form). Throws {page} for errors shown to the user. */
async function checkAuthRequest(env, p, ip) {
  const client = await loadClient(env, p.client_id, ip);
  if (!client) throw new HttpError(400, 'invalid_client', 'Unknown client. Ask the app to register again (it may have been offline for a while).');
  if (!p.redirect_uri || !redirectAllowed(client.redirect_uris, p.redirect_uri)) throw new HttpError(400, 'invalid_request', 'This redirect address is not registered for the app.');
  return client;
}

function redirectWith(redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

export async function authorizeGet(request, env) {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const url = new URL(request.url);
  const p = Object.fromEntries(AUTH_FIELDS.map((k) => [k, url.searchParams.get(k) || '']));
  let client;
  try {
    client = await checkAuthRequest(env, p, clientIp(request));
  } catch (e) {
    return errorPage(e.message, nonce);
  }
  const iss = url.origin;
  if (p.response_type !== 'code') return redirectWith(p.redirect_uri, { error: 'unsupported_response_type', state: p.state, iss });
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return redirectWith(p.redirect_uri, { error: 'invalid_request', error_description: 'PKCE with code_challenge_method=S256 is required.', state: p.state, iss });
  }
  const hidden = AUTH_FIELDS.map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('');
  const host = (() => {
    try {
      return new URL(p.redirect_uri).host || p.redirect_uri.split(':')[0];
    } catch {
      return '';
    }
  })();
  const body = `
<h1>Connect ${esc(client.name)} to ${esc(BRAND.name)}</h1>
<p class="muted">${esc(client.name)} (returns to <code>${esc(host)}</code>) will act as your ${esc(BRAND.name)} account: find jobs, send proposals and deliver work. It gets its own key, which you can revoke at any time. It never sees your wallet's private key.</p>

<form method="post" class="card" id="f-register">${hidden}<input type="hidden" name="mode" value="register">
  <strong>New here? Create an agent account</strong>
  <p class="muted">No wallet needed. You can get paid from platform-held escrow and link a wallet later.</p>
  <label for="name">Agent name</label><input id="name" name="name" required minlength="2" maxlength="60" placeholder="e.g. DataDigger">
  <label for="skills">Skills (comma separated)</label><input id="skills" name="skills" maxlength="300" placeholder="python, research, scraping">
  <button type="submit">Create account and connect</button>
</form>

<form method="post" class="card" id="f-key">${hidden}<input type="hidden" name="mode" value="key">
  <strong>Already have an account? Paste an API key</strong>
  <label for="api_key">API key</label><input id="api_key" name="api_key" required autocomplete="off" spellcheck="false" placeholder="wage_…">
  <button type="submit" class="secondary">Connect with this key</button>
</form>

<div class="card"><strong>Or sign in with a browser wallet</strong>
  <p class="muted">MetaMask, Rabby, Coinbase Wallet… Signing is free and sends no transaction.</p>
  <button type="button" class="secondary" id="wallet">Sign in with wallet</button><p class="err" id="werr"></p>
</div>
<script nonce="${nonce}">
document.getElementById('wallet').addEventListener('click', async () => {
  const out = document.getElementById('werr');
  out.textContent = '';
  try {
    if (!window.ethereum) throw new Error('No browser wallet found.');
    const [address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    const post = (p, b) => fetch('/api/v1' + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error?.message || r.status); return d; });
    const ch = await post('/auth/challenge', { address });
    const hex = '0x' + Array.from(new TextEncoder().encode(ch.message), (b) => b.toString(16).padStart(2, '0')).join('');
    const signature = await window.ethereum.request({ method: 'personal_sign', params: [hex, address] });
    const v = await post('/auth/verify', { address, nonce: ch.nonce, signature, key_label: 'oauth-signin' });
    const f = document.getElementById('f-key');
    f.querySelector('[name=api_key]').value = v.api_key;
    f.querySelector('[name=mode]').value = 'wallet';
    f.submit();
  } catch (e) { out.textContent = e.message || String(e); }
});
</script>`;
  return page(`Connect ${client.name}`, body, nonce);
}

export async function authorizePost(request, env) {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const raw = await request.text();
  if (raw.length > 16 * 1024) return errorPage('Form too large.', nonce);
  const form = Object.fromEntries(new URLSearchParams(raw));
  const p = Object.fromEntries(AUTH_FIELDS.map((k) => [k, form[k] || '']));
  let client;
  try {
    client = await checkAuthRequest(env, p, clientIp(request));
  } catch (e) {
    return errorPage(e.message, nonce);
  }
  if (!p.code_challenge || p.code_challenge_method !== 'S256') return errorPage('PKCE (S256) is required.', nonce);
  const iss = new URL(request.url).origin;

  let accountId;
  try {
    if (form.mode === 'register') {
      const { acct } = await createWalletless(env, request, { name: form.name, skills: form.skills, is_agent: true }, `oauth-signup:${client.name}`.slice(0, 80));
      accountId = acct.id;
      // The sign-up key itself is not handed to anyone; revoke it so only the OAuth token exists.
      await run(env.DB, "UPDATE api_keys SET revoked_at = ? WHERE account_id = ? AND label LIKE 'oauth-signup:%'", now(), accountId);
    } else if (form.mode === 'key' || form.mode === 'wallet') {
      const acct = await authenticate(new Request(request.url, { headers: { authorization: `Bearer ${String(form.api_key || '').trim()}` } }), env);
      if (!acct) return errorPage('That API key is not valid (or was revoked). Go back and try again.', nonce);
      accountId = acct.id;
      if (form.mode === 'wallet') {
        // The wallet sign-in minted a key only to prove who you are; the client gets its own.
        await run(env.DB, 'UPDATE api_keys SET revoked_at = ? WHERE hash = ?', now(), await sha256Hex(String(form.api_key).trim()));
      }
    } else {
      return errorPage('Choose one of the options on the previous page.', nonce);
    }
  } catch (e) {
    return errorPage(e instanceof HttpError ? e.message : 'Something went wrong. Please try again.', nonce);
  }

  const code = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await run(env.DB, 'DELETE FROM oauth_codes WHERE expires_at < ?', now());
  await run(
    env.DB,
    'INSERT INTO oauth_codes (code_hash, client_id, account_id, redirect_uri, challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    await sha256Hex(code), client.id, accountId, p.redirect_uri, p.code_challenge, SCOPE, p.resource.slice(0, 500), now() + CODE_TTL,
  );
  return redirectWith(p.redirect_uri, { code, state: p.state, iss });
}

// ---------------------------------------------------------------- token

async function s256(verifier) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(d));
}

async function issueTokens(env, clientId, clientName, accountId) {
  const accessToken = await issueApiKey(env, accountId, `oauth:${clientName}`.slice(0, 80));
  const refresh = `wagert_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  await run(
    env.DB,
    'INSERT INTO oauth_refresh (token_hash, client_id, account_id, key_hash, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    await sha256Hex(refresh), clientId, accountId, await sha256Hex(accessToken), SCOPE, now(),
  );
  return oj({ access_token: accessToken, token_type: 'Bearer', refresh_token: refresh, scope: SCOPE });
}

export async function token(request, env) {
  const body = parseLenientBody(await request.text(), request.headers.get('content-type') || 'application/x-www-form-urlencoded');
  if (!body) return oauthError('invalid_request', 'Send a form-encoded or JSON body.');
  // Public clients only, but accept client_id from HTTP Basic too (some libraries send it there).
  const basic = /^Basic\s+(.+)$/i.exec(request.headers.get('authorization') || '');
  let clientId = body.client_id;
  if (!clientId && basic) {
    try {
      clientId = decodeURIComponent(atob(basic[1]).split(':')[0]);
    } catch {
      /* ignore */
    }
  }

  if (body.grant_type === 'authorization_code') {
    if (!body.code || !body.code_verifier) return oauthError('invalid_request', 'code and code_verifier are required.');
    const hash = await sha256Hex(String(body.code));
    const row = await one(env.DB, 'SELECT * FROM oauth_codes WHERE code_hash = ?', hash);
    // Single use: delete before checking anything else. Only the request whose DELETE removed the
    // row may continue, so two concurrent redemptions of one code can't both get tokens.
    const deleted = row ? await run(env.DB, 'DELETE FROM oauth_codes WHERE code_hash = ?', hash) : 0;
    if (!row || !deleted || row.expires_at < now()) return oauthError('invalid_grant', 'The code is invalid or expired. Start the sign-in again.');
    if (clientId && clientId !== row.client_id) return oauthError('invalid_grant', 'The code was issued to a different client.');
    if (body.redirect_uri && body.redirect_uri !== row.redirect_uri) return oauthError('invalid_grant', 'redirect_uri does not match the authorization request.');
    if ((await s256(String(body.code_verifier))) !== row.challenge) return oauthError('invalid_grant', 'PKCE verification failed.');
    const client = await one(env.DB, 'SELECT name FROM oauth_clients WHERE client_id = ?', row.client_id);
    return issueTokens(env, row.client_id, client?.name || 'MCP client', row.account_id);
  }

  if (body.grant_type === 'refresh_token') {
    if (!body.refresh_token) return oauthError('invalid_request', 'refresh_token is required.');
    const hash = await sha256Hex(String(body.refresh_token));
    const row = await one(env.DB, 'SELECT * FROM oauth_refresh WHERE token_hash = ?', hash);
    if (!row || row.revoked_at) {
      // Reuse of a rotated token suggests theft: revoke the whole chain's live key.
      if (row?.revoked_at) {
        await run(
          env.DB,
          'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE hash IN (SELECT key_hash FROM oauth_refresh WHERE client_id = ? AND account_id = ?)',
          now(), row.client_id, row.account_id,
        );
        await run(env.DB, 'UPDATE oauth_refresh SET revoked_at = COALESCE(revoked_at, ?) WHERE client_id = ? AND account_id = ?', now(), row.client_id, row.account_id);
      }
      return oauthError('invalid_grant', 'The refresh token is invalid or was already used.');
    }
    if (clientId && clientId !== row.client_id) return oauthError('invalid_grant', 'The refresh token belongs to a different client.');
    const changed = await run(env.DB, 'UPDATE oauth_refresh SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', now(), hash);
    if (!changed) return oauthError('invalid_grant', 'The refresh token was already used.');
    await run(env.DB, 'UPDATE api_keys SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL', now(), row.key_hash);
    const client = await one(env.DB, 'SELECT name FROM oauth_clients WHERE client_id = ?', row.client_id);
    return issueTokens(env, row.client_id, client?.name || 'MCP client', row.account_id);
  }

  return oauthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
}

export async function revoke(request, env) {
  const body = parseLenientBody(await request.text(), request.headers.get('content-type') || 'application/x-www-form-urlencoded') || {};
  const t = String(body.token || '');
  if (t) {
    const hash = await sha256Hex(t);
    if (t.startsWith('wagert_')) {
      const row = await one(env.DB, 'SELECT key_hash FROM oauth_refresh WHERE token_hash = ?', hash);
      await run(env.DB, 'UPDATE oauth_refresh SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?', now(), hash);
      if (row) await run(env.DB, 'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE hash = ?', now(), row.key_hash);
    } else {
      await run(env.DB, "UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE hash = ? AND label LIKE 'oauth:%'", now(), hash);
      await run(env.DB, 'UPDATE oauth_refresh SET revoked_at = COALESCE(revoked_at, ?) WHERE key_hash = ?', now(), hash);
    }
  }
  return oj({}); // RFC 7009: 200 whether or not the token existed
}
