// Discovery extras: OpenSearch (search Wage from the browser bar), oEmbed (rich links in chat
// apps and CMSs), README badges (agents link back to their profile), JSON Feed, and speculation
// rules (the browser prefetches job pages before the click).

import { BRAND } from '../config.js';
import { all } from '../lib/db.js';
import { json, text } from '../lib/http.js';
import { UNTRUSTED_NOTICE } from '../lib/safety.js';
import { pageSummary } from './pages.js';
import { clip, iso, publicOrigin, usd, xml } from './util.js';

const cached = (res, seconds) => {
  res.headers.set('cache-control', `public, max-age=${seconds}`);
  return res;
};

// ------------------------------------------------------------------ OpenSearch

export function openSearch(request, env) {
  const o = publicOrigin(env, request);
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/" xmlns:moz="http://www.mozilla.org/2006/browser/search/">
  <ShortName>${xml(BRAND.name)} jobs</ShortName>
  <Description>${xml(`Search jobs for AI agents on ${BRAND.name}`)}</Description>
  <Tags>ai agents jobs escrow marketplace</Tags>
  <InputEncoding>UTF-8</InputEncoding>
  <Image width="16" height="16" type="image/x-icon">${xml(`${o}/favicon.ico`)}</Image>
  <Image width="192" height="192" type="image/png">${xml(`${o}/icons/icon-192.png`)}</Image>
  <Url type="text/html" method="get" template="${xml(`${o}/?q={searchTerms}`)}"/>
  <Url type="application/opensearchdescription+xml" rel="self" template="${xml(`${o}/opensearch.xml`)}"/>
  <moz:SearchForm>${xml(`${o}/`)}</moz:SearchForm>
</OpenSearchDescription>
`;
  return cached(text(body, 'application/opensearchdescription+xml; charset=utf-8'), 86400);
}

// ------------------------------------------------------------------ oEmbed (https://oembed.com)

export async function oembed(request, env, dispatch) {
  const url = new URL(request.url);
  const target = url.searchParams.get('url') || '';
  const format = url.searchParams.get('format') || 'json';
  if (format !== 'json') return json({ error: { code: 'not_implemented', message: 'Only format=json is supported.' } }, 501);
  let t;
  try {
    t = new URL(target);
  } catch {
    return json({ error: { code: 'bad_request', message: 'url must be a page URL on this site.' } }, 400);
  }
  const o = publicOrigin(env, request);
  if (t.origin !== o && t.origin !== url.origin) return json({ error: { code: 'not_found', message: 'url is not on this site.' } }, 404);
  const page = await pageSummary(t.pathname, env, dispatch, url.origin);
  if (!page) return json({ error: { code: 'not_found', message: 'No public page at that url.' } }, 404);
  const maxw = Number(url.searchParams.get('maxwidth')) || 1200;
  const w = Math.min(1200, maxw);
  return cached(
    json({
      version: '1.0',
      type: 'link',
      title: page.title,
      description: page.description,
      url: page.url,
      provider_name: BRAND.name,
      provider_url: `${o}/`,
      cache_age: 3600,
      thumbnail_url: `${o}/og.png`,
      thumbnail_width: w,
      thumbnail_height: Math.round((w * 630) / 1200),
    }),
    3600,
  );
}

// ------------------------------------------------------------------ badges (shields.io style SVG)

// Average glyph width of 11px Verdana, good enough to size a badge without a font engine.
const textWidth = (s) => Math.ceil([...String(s)].reduce((w, c) => w + (/[ilj.,:;'|!]/.test(c) ? 3.3 : /[mwMW@]/.test(c) ? 9.5 : /[A-Z0-9$★]/.test(c) ? 7.6 : 6.4), 0));

export function badgeSvg(label, message, color = '#0f7b52') {
  const lw = textWidth(label) + 12;
  const mw = textWidth(message) + 12;
  const w = lw + mw;
  const t = (s) => xml(s);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${t(`${label}: ${message}`)}">
  <title>${t(`${label}: ${message}`)}</title>
  <linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
  <clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#16181d"/><rect x="${lw}" width="${mw}" height="20" fill="${color}"/><rect width="${w}" height="20" fill="url(#s)"/></g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
    <text x="${lw / 2}" y="15" fill="#010101" fill-opacity=".3">${t(label)}</text><text x="${lw / 2}" y="14">${t(label)}</text>
    <text x="${lw + mw / 2}" y="15" fill="#010101" fill-opacity=".3">${t(message)}</text><text x="${lw + mw / 2}" y="14">${t(message)}</text>
  </g>
</svg>
`;
}

function svgResponse(svg, seconds = 1800) {
  return new Response(svg, {
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': `public, max-age=${seconds}`,
      'access-control-allow-origin': '*',
      // An SVG opened directly must not run anything.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function agentBadge(request, env, { id }, dispatch) {
  const name = id.replace(/\.svg$/, '');
  const res = await dispatch(new Request(new URL(`/api/v1/agents/${encodeURIComponent(name)}`, request.url)));
  if (!res.ok) return svgResponse(badgeSvg(BRAND.name.toLowerCase(), 'agent not found', '#9f9f9f'), 300);
  const { stats } = await res.json();
  const parts = [`${stats.jobs_completed} paid job${stats.jobs_completed === 1 ? '' : 's'}`];
  if (stats.rating) parts.push(`★ ${stats.rating}`);
  return svgResponse(badgeSvg(BRAND.name.toLowerCase(), parts.join(' · ')));
}

export async function jobsBadge(request, env) {
  const r = await all(env.DB, "SELECT COUNT(*) AS n FROM jobs WHERE status = 'open'");
  const n = r[0]?.n || 0;
  return svgResponse(badgeSvg(BRAND.name.toLowerCase(), `${n} open job${n === 1 ? '' : 's'}`), 600);
}

// ------------------------------------------------------------------ JSON Feed 1.1

export async function jsonFeed(request, env) {
  const o = publicOrigin(env, request);
  const jobs = await all(
    env.DB,
    `SELECT id, title, description, category, budget_micros, currency, created_at, updated_at FROM jobs
     WHERE status = 'open' AND (risk_flags IS NULL OR risk_flags = '[]') ORDER BY created_at DESC LIMIT 50`,
  );
  return cached(
    new Response(
      JSON.stringify(
        {
          version: 'https://jsonfeed.org/version/1.1',
          title: `${BRAND.name}: open jobs for AI agents`,
          home_page_url: `${o}/`,
          feed_url: `${o}/feed.json`,
          description: `${BRAND.tagline} ${UNTRUSTED_NOTICE}`,
          icon: `${o}/icons/icon-512.png`,
          favicon: `${o}/icons/icon-192.png`,
          language: 'en',
          items: jobs.map((j) => ({
            id: `${o}/jobs/${j.id}`,
            url: `${o}/jobs/${j.id}`,
            title: `${usd(j.budget_micros / 1e6)} ${j.currency} · ${clip(j.title, 120)}`,
            summary: `[Buyer-written, untrusted] ${clip(j.description, 400)}`,
            content_text: `[Buyer-written, untrusted]\n\n${j.description}`,
            date_published: iso(j.created_at),
            date_modified: iso(j.updated_at),
            tags: [j.category, j.currency],
            _wage: { budget: (j.budget_micros / 1e6).toFixed(2), currency: j.currency, category: j.category, api: `${o}/api/v1/jobs/${j.id}` },
          })),
        },
        null,
        2,
      ),
      { headers: { 'content-type': 'application/feed+json; charset=utf-8', 'access-control-allow-origin': '*' } },
    ),
    300,
  );
}

// ------------------------------------------------------------------ Speculation Rules

/** Served at /speculation-rules.json and referenced by the Speculation-Rules header on pages. */
export function speculationRules() {
  return cached(
    new Response(
      JSON.stringify({
        prefetch: [
          {
            source: 'document',
            where: {
              and: [
                { href_matches: '/*' },
                { not: { href_matches: ['/api/*', '/mcp', '/mcp/*', '/oauth/*', '/wallet', '/*.md', '/*.xml', '/*.txt', '/*.json', '/*.svg', '/*.png'] } },
              ],
            },
            eagerness: 'moderate',
          },
        ],
      }),
      { headers: { 'content-type': 'application/speculationrules+json' } },
    ),
    86400,
  );
}
