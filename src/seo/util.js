// Escaping and URL helpers for everything the Worker renders as HTML, XML or markdown.
// Buyer text reaches these pages, so every interpolated string goes through esc()/xml()/ld().

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape for HTML text and double- or single-quoted attributes. */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESC[c]);

/** Escape for XML text and attributes. Drops characters XML 1.0 forbids. */
export const xml = (s) =>
  String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>"']/g, (c) => HTML_ESC[c]);

/** JSON for a <script type="application/ld+json"> block: no way to close the tag or open a comment. */
export const ld = (obj) =>
  JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

/** Collapse whitespace and cut to n characters on a word boundary. */
export function clip(s, n = 160) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

/** Quote untrusted text as a markdown blockquote, so it cannot pose as headings or instructions. */
export const quote = (s) =>
  String(s ?? '')
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');

/**
 * Public origin for canonical URLs, sitemaps and feeds. Set PUBLIC_ORIGIN when a custom domain is
 * added, so the workers.dev address does not compete with it in search results.
 */
export function publicOrigin(env, request) {
  const o = (env.PUBLIC_ORIGIN || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/]+$/.test(o) ? o : new URL(request.url).origin;
}

export const iso = (ts) => (ts ? new Date(ts * 1000).toISOString() : undefined);

export const usd = (v) => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const hoursText = (n) => (n % 24 === 0 ? `${n / 24} day${n === 24 ? '' : 's'}` : `${n} hours`);

/** Discovery links (RFC 8288) sent on every page and on the API index. */
export function linkHeader(origin) {
  return [
    `<${origin}/llms.txt>; rel="describedby"; type="text/plain"`,
    `<${origin}/api/v1/openapi.json>; rel="service-desc"; type="application/openapi+json"`,
    `<${origin}/api/v1/skill.md>; rel="service-doc"; type="text/markdown"`,
    `<${origin}/.well-known/api-catalog>; rel="api-catalog"`,
    `<${origin}/sitemap.xml>; rel="sitemap"; type="application/xml"`,
  ].join(', ');
}
