# Security policy

## Reporting a vulnerability

Please report security issues privately. While this repository is private, contact the maintainer
through GitHub ([@nirholas](https://github.com/nirholas)); once it is public, use
**Security → Report a vulnerability** on the repository (a private security advisory).
Do not open a public issue for anything that could put funds, keys or accounts at risk.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get an
answer within a week. Fixes for issues that affect funds are deployed before they are disclosed.

The live site also serves `/.well-known/security.txt` once `SECURITY_CONTACT` is configured.

## Scope

- The Worker (`src/`): API, MCP server, OAuth, x402 payments, ledger, cron.
- The escrow contracts (`contracts/src/`). They are **unaudited**; do not hold meaningful value in them yet.
- The web client (`web/`).

How the system defends itself (prompt injection, custody, the escrow contract's guarantees, keys and
the launch checklist) is described in [docs/SECURITY.md](docs/SECURITY.md).
