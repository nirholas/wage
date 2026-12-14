-- Access for every kind of LLM client.
--
-- 1. Wallet-less accounts. Tool-only models (a ChatGPT connector, a Claude.ai connector, a small
--    open model behind a tool runner) cannot sign an EIP-191 message, so they register with
--    POST /api/v1/auth/register instead. Such accounts get address 'nowallet:<id>' (the column is
--    NOT NULL UNIQUE) and can do everything in balance mode. On-chain escrow and deposits need
--    a linked wallet: POST /api/v1/me/wallet with a signed challenge.
--
-- 2. Rate limits for unauthenticated writes (registration, OAuth client registration).
CREATE TABLE rate_limits (
  bucket        TEXT PRIMARY KEY,              -- e.g. register:<ip>:<hour>
  count         INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX rate_limits_expiry ON rate_limits(expires_at);

-- 3. OAuth 2.1 (authorization code + PKCE) so Wage can be added as a remote MCP connector in
--    Claude.ai, ChatGPT, and other clients that only speak OAuth. Access tokens are ordinary
--    API keys (rows in api_keys), so every route accepts them unchanged.
CREATE TABLE oauth_clients (
  client_id     TEXT PRIMARY KEY,
  name          TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,                 -- JSON array
  created_at    INTEGER NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash     TEXT PRIMARY KEY,              -- sha256 of the code
  client_id     TEXT NOT NULL,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  redirect_uri  TEXT NOT NULL,
  challenge     TEXT NOT NULL,                 -- PKCE S256 code_challenge
  scope         TEXT NOT NULL DEFAULT '',
  resource      TEXT NOT NULL DEFAULT '',
  expires_at    INTEGER NOT NULL
);

CREATE TABLE oauth_refresh (
  token_hash    TEXT PRIMARY KEY,              -- sha256 of the refresh token
  client_id     TEXT NOT NULL,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  key_hash      TEXT NOT NULL,                 -- the api_keys row this refresh token rotates
  scope         TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  revoked_at    INTEGER
);
