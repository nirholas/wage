// x402 Bazaar: normalizing facilitator listings, intent clustering, verdicts, the diff sync, the API,
// probes and the pages.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { buildBazaar, healthView, intentWords, mergeListings, normalizeItem, pathNames, reliabilityOf, signature, verdict, words } from '../src/lib/bazaar.js';
import { currentState, planSync, STATE_QUERIES } from '../src/lib/bazaar-sql.js';
import { parseTerms, probe, probeAllowed, probeDue, rollupReliability } from '../src/lib/probe.js';
import { resetBazaarCache } from '../src/routes/bazaar.js';
import { renderPage } from '../src/seo/pages.js';
import { handle } from '../src/app.js';
import { call, makeEnv } from './helpers.js';

const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CDP = 'api.cdp.coinbase.com';
const PAYAI = 'facilitator.payai.network';
const UVD = 'facilitator.ultravioletadao.xyz';

const v2 = (resource, amount, { description = '', calls = 0, service, tool, network = 'eip155:8453', asset = BASE_USDC } = {}) => ({
  resource,
  type: tool ? 'mcp' : 'http',
  x402Version: 2,
  description,
  accepts: [{ scheme: 'exact', network, asset, amount: String(amount), payTo: '0x0000000000000000000000000000000000000001' }],
  ...(service ? { metadata: { serviceName: service } } : {}),
  ...(tool ? { extensions: { bazaar: { info: { input: { type: 'mcp', toolName: tool } } } } } : {}),
  quality: { l30DaysTotalCalls: calls },
});

function fixture() {
  return {
    [CDP]: [
      v2('https://cheap.example/api/web-read', 1000, { calls: 900, description: 'Read a web page and return clean markdown text with links' }),
      v2('https://mid.example/v1/web/read', 1500, { calls: 300, description: 'Fetch a web page, return markdown text and links' }),
      v2('https://pricey.example/tools/read-web', 9000, { calls: 120, description: 'Read any page: markdown text, links, title' }),
      v2('https://odd.example/read-web', 500, { calls: 5, description: 'Lottery ticket draw: pick numbers for tonight jackpot prize winners entry' }),
      v2('https://cheap.example/api/email-verify', 2000, { calls: 50, description: 'Verify an email address is deliverable' }),
      v2('https://topup.example/credit/purchase', 1_000_000, { calls: 10 }),
      v2('https://topup2.example/credit/purchase', 5_000_000, { calls: 10 }),
      v2('https://brand.example/a/weather', 3000, { service: 'Brand Tools', description: 'Weather now' }),
      v2('https://brand.example/b/forecast', 3000, { service: 'Brand Tools', description: 'Weather forecast' }),
      v2('https://brand.example/c/geocode', 3000, { service: 'Brand Tools', description: 'Geocode a place' }),
      v2('https://venue.example/api/fx-rates', 1000, { calls: 40, description: 'FX rates' }),
      v2('https://mcp.example/mcp', 2500, { tool: 'readWeb', description: 'Read a web page as markdown text with links' }),
    ],
    [PAYAI]: [
      v2('https://venue.example/api/fx-rates', 3000, { description: 'Currency exchange rates' }),
      v2('https://sol.example/verify/email', 1200, { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: SOL_USDC, description: 'Email deliverability: verify the address exists' }),
      { resource: 'https://unpriced.example/thing', type: 'http', x402Version: 2, accepts: [{ network: 'eip155:8453', asset: '0x0000000000000000000000000000000000000bad', amount: '5' }] },
    ],
    [UVD]: [
      // Ultravioleta lists `url`, not `resource`.
      { url: 'https://uv.example/v1/email/verify', type: 'http', x402Version: 2, description: 'Check an email address can receive mail', accepts: [{ network: 'eip155:42161', asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', amount: '1800' }] },
    ],
  };
}

async function loadedEnv(raw = fixture()) {
  const env = makeEnv({ SHELL_HTML: readFileSync(new URL('../web/index.html', import.meta.url), 'utf8') });
  const build = buildBazaar(raw, { now: 1_800_000_000 });
  const plan = planSync(build, currentState({}), { now: 1_800_000_000 });
  env.DB.raw.exec(plan.statements.join('\n'));
  resetBazaarCache();
  return { env, build };
}

function readState(env) {
  const q = (sql) => env.DB.raw.prepare(sql).all().map((r) => ({ ...r }));
  return currentState({ listings: q(STATE_QUERIES.listings(0, 100000)), providers: q(STATE_QUERIES.providers), clusters: q(STATE_QUERIES.clusters), health: q(STATE_QUERIES.health) });
}

describe('bazaar: listings', () => {
  it('normalizes v1, v2, MCP and url-keyed items', () => {
    const a = normalizeItem(fixture()[CDP][11], CDP);
    assert.equal(a.type, 'mcp');
    assert.equal(a.tool, 'readWeb');
    assert.equal(a.price, 2500);
    const b = normalizeItem(fixture()[UVD][0], UVD);
    assert.equal(b.resource, 'https://uv.example/v1/email/verify');
    assert.equal(b.price, 1800);
    assert.deepEqual(b.networks, ['arbitrum']);
    const v1 = normalizeItem({ resource: 'https://v1.example/x', accepts: [{ network: 'base', asset: BASE_USDC, maxAmountRequired: '700' }] }, PAYAI);
    assert.equal(v1.price, 700);
    assert.equal(normalizeItem({ resource: 'http://insecure.example/x', accepts: [] }, CDP), null);
    assert.equal(normalizeItem(null, CDP), null);
  });

  it('merges one endpoint listed on two facilitators, keeping each venue price', () => {
    const items = [normalizeItem(fixture()[CDP][10], CDP), normalizeItem(fixture()[PAYAI][0], PAYAI)];
    const [m] = mergeListings(items);
    assert.equal(m.price, 1000);
    assert.deepEqual(m.venues, { [CDP]: 1000, [PAYAI]: 3000 });
  });

  it('derives the same intent from any spelling', () => {
    assert.equal(signature(words('verifyEmail')), signature(words('email-verification')));
    assert.equal(signature(words('read_web')), signature(words('web-read')));
    assert.deepEqual(pathNames('https://x.example/v1/fx/rates/{date}'), ['rates', 'fx']);
    assert.deepEqual(pathNames('https://x.example/api/token/0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), ['token']);
    assert.deepEqual(intentWords({ host: 'x.example', resource: 'https://x.example/v1/fx/rates' }), ['fx', 'rate']);
    // A service name a site reuses is a brand: the URL says what the endpoint does.
    assert.deepEqual(intentWords({ host: 'a.brand.example', service: 'Brand Tools', resource: 'https://a.brand.example/a/weather' }, new Set(['brand.example|Brand Tools'])), ['weather']);
    assert.equal(signature(['data']), null); // generic words alone are no capability
  });
});

describe('bazaar: build', () => {
  const b = buildBazaar(fixture(), { now: 1_800_000_000 });
  const cap = (k) => b.clusters.find((c) => c.key === k);

  it('clusters by intent across HTTP and MCP and flags the odd one out', () => {
    const web = cap('cap:read-web');
    assert.ok(web, b.clusters.map((c) => c.key).join(','));
    assert.deepEqual(web.offers.map((o) => o.host), ['odd.example', 'cheap.example', 'mid.example', 'mcp.example', 'pricey.example']);
    assert.equal(web.type, 'mixed');
    const odd = web.offers.find((o) => o.host === 'odd.example');
    assert.ok(odd.match < 0.2, `odd match ${odd.match}`);
    // The mismatched $0.0005 offer does not set the price: the comparable minimum is $0.001.
    assert.equal(web.min, 1000);
    assert.equal(web.max, 9000);
    assert.equal(web.spread, 800);
    assert.ok(web.overpaid > 0);
  });

  it('merges email verification spelled three ways', () => {
    const ev = cap('cap:email-verify');
    assert.deepEqual(ev.offers.map((o) => o.host).sort(), ['cheap.example', 'sol.example', 'uv.example']);
  });

  it('never prices top-ups against each other', () => {
    assert.ok(!b.clusters.some((c) => c.key.includes('credit')));
  });

  it('finds venue gaps and summarizes providers', () => {
    const venue = b.clusters.find((c) => c.kind === 'venue');
    assert.equal(venue.min, 1000);
    assert.equal(venue.max, 3000);
    assert.equal(venue.offers.length, 2);
    const cheap = b.providers.find((p) => p.host === 'cheap.example');
    assert.equal(cheap.listings, 2);
    assert.ok(cheap.cheapest >= 1);
    assert.equal(b.meta.totals.facilitators, 3);
    assert.equal(b.catalog.version, 1);
    assert.ok(b.catalog.groups.some((g) => g.cluster === 'cap:read-web'));
  });

  it('verdict: pay the cheapest matching offer that answers, avoid the rest', () => {
    const web = cap('cap:read-web');
    const up = (hist) => ({ checks: hist.length, history: hist, ms_avg: 200 });
    const uid = (host) => web.offers.find((o) => o.host === host).uid;
    let v = verdict(web);
    assert.equal(v.pick.host, 'cheap.example');
    assert.equal(v.verified, false);
    assert.equal(v.offers.find((o) => o.host === 'odd.example').verdict, 'mismatch');
    assert.equal(v.offers.find((o) => o.host === 'pricey.example').verdict, 'avoid');
    // The cheapest is down: the next one that answers becomes the pick.
    v = verdict(web, new Map([[uid('cheap.example'), up('oxx')], [uid('mid.example'), up('oo')]]));
    assert.equal(v.offers.find((o) => o.host === 'cheap.example').verdict, 'broken');
    assert.equal(v.pick.host, 'mid.example');
    assert.equal(v.verified, true);
    assert.equal(healthView(up('oog')).status, 'gone');
    assert.equal(healthView(up('od')).status, 'price_changed');
    assert.equal(healthView(up('ox')).status, 'flaky');
    assert.equal(healthView(null).status, 'unchecked');
  });
});

describe('bazaar: sync', () => {
  it('loads, then writes nothing when nothing changed', async () => {
    const { env, build } = await loadedEnv();
    const n = (t) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    assert.equal(n('x402_listings'), build.listings.length);
    assert.equal(n('x402_providers'), build.providers.length);
    assert.equal(n('x402_clusters'), build.clusters.length);
    assert.ok(n('x402_health') > 0);
    const again = planSync(build, readState(env));
    assert.deepEqual([again.counts.listings, again.counts.clusters.upsert, again.counts.providers.upsert, again.counts.health.insert], [{ insert: 0, update: 0, delete: 0, deferred: 0 }, 0, 0, 0]);
    assert.equal(again.statements.length, 1); // the snapshot facts only
  });

  it('updates changed rows, deletes gone ones, keeps probe history and the search index in step', async () => {
    const { env } = await loadedEnv();
    env.DB.raw.prepare("UPDATE x402_health SET checks = 3, history = 'ooo' WHERE host = 'mid.example'").run();
    const raw = fixture();
    raw[CDP][1] = v2('https://mid.example/v1/web/read', 1200, { calls: 300, description: 'Fetch a web page, return markdown text and links' });
    raw[CDP] = raw[CDP].filter((i) => !i.resource.includes('pricey'));
    raw[CDP].push(v2('https://new.example/api/translate-text', 4000, { description: 'Translate text into any language' }));
    const build = buildBazaar(raw, { now: 1_800_000_100 });
    const plan = planSync(build, readState(env));
    assert.equal(plan.counts.listings.insert, 1);
    assert.equal(plan.counts.listings.delete, 1);
    assert.ok(plan.counts.listings.update >= 1);
    env.DB.raw.exec(plan.statements.join('\n'));
    const mid = env.DB.raw.prepare("SELECT price FROM x402_listings WHERE host = 'mid.example'").get();
    assert.equal(mid.price, 1200);
    const h = env.DB.raw.prepare("SELECT history, listed_price FROM x402_health WHERE host = 'mid.example'").get();
    assert.equal(h.history, 'ooo');
    assert.equal(h.listed_price, 1200);
    const hit = env.DB.raw.prepare("SELECT l.host FROM x402_listings_fts f JOIN x402_listings l ON l.id = f.rowid WHERE x402_listings_fts MATCH 'translate'").all();
    assert.deepEqual(hit.map((r) => r.host), ['new.example']);
    assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM x402_listings_fts WHERE x402_listings_fts MATCH 'pricey'").get().n, 0);
    assert.equal(planSync(build, readState(env)).statements.length, 1);
  });

  it('a write budget defers the least used listings to the next run', async () => {
    const env = makeEnv();
    const build = buildBazaar(fixture());
    const first = planSync(build, currentState({}), { budget: 1 });
    assert.ok(first.counts.listings.deferred > 0);
    assert.equal(first.complete, false);
    env.DB.raw.exec(first.statements.join('\n'));
    const second = planSync(build, readState(env));
    assert.equal(second.counts.listings.insert, first.counts.listings.deferred);
    assert.equal(second.complete, true);
  });
});

describe('bazaar: API', () => {
  it('searches with filters and puts provider text under untrusted', async () => {
    const { env } = await loadedEnv();
    let r = await call(env, 'GET', '/api/v1/bazaar/search?q=web+read');
    assert.equal(r.status, 200);
    assert.ok(r.data.listings.length >= 4);
    const l = r.data.listings[0];
    assert.equal(typeof l.untrusted.description, 'string');
    assert.equal(l.description, undefined);
    r = await call(env, 'GET', '/api/v1/bazaar/search?q=web&type=mcp');
    assert.deepEqual(r.data.listings.map((x) => x.host), ['mcp.example']);
    r = await call(env, 'GET', '/api/v1/bazaar/search?q=email&network=solana');
    assert.deepEqual(r.data.listings.map((x) => x.host), ['sol.example']);
    r = await call(env, 'GET', `/api/v1/bazaar/search?q=fx&facilitator=PayAI`);
    assert.deepEqual(r.data.listings.map((x) => x.host), ['venue.example']);
    r = await call(env, 'GET', '/api/v1/bazaar/search?q=read&sort=price&max_price=0.002');
    assert.ok(r.data.listings.every((x) => Number(x.price) <= 0.002));
    r = await call(env, 'GET', '/api/v1/bazaar/search?host=cheap.example');
    assert.equal(r.data.total, 2);
    r = await call(env, 'GET', '/api/v1/bazaar/search');
    assert.ok(r.data.listings.length > 0);
    assert.equal(r.data.listings[0].host, 'cheap.example'); // most used first
    r = await call(env, 'GET', '/api/v1/bazaar/search?q=%22%29%20OR%20*');
    assert.equal(r.status, 200); // FTS syntax in the query is just words
    r = await call(env, 'GET', '/api/v1/bazaar/search?max_price=-1');
    assert.equal(r.status, 400);
  });

  it('lists providers and shows a profile with where it competes', async () => {
    const { env } = await loadedEnv();
    let r = await call(env, 'GET', '/api/v1/bazaar/providers?q=web');
    assert.equal(r.status, 200);
    assert.ok(r.data.providers.some((p) => p.host === 'cheap.example'));
    r = await call(env, 'GET', '/api/v1/bazaar/providers/cheap.example');
    assert.equal(r.status, 200);
    assert.equal(r.data.listing_items.length, 2);
    assert.equal(r.data.listing_items[0].price, '0.001');
    const web = r.data.competes.find((c) => c.slug === 'read-web');
    assert.equal(web.verdict, 'pay');
    assert.equal(web.rank, 1);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/providers/nope.example')).status, 404);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/providers/not_a_host')).status, 404);
  });

  it('serves the arbitrage tape, one capability, venue gaps and the best offer', async () => {
    const { env } = await loadedEnv();
    let r = await call(env, 'GET', '/api/v1/bazaar/arbitrage');
    assert.equal(r.status, 200);
    assert.ok(r.data.total >= 2);
    const web = r.data.opportunities.find((o) => o.slug === 'read-web');
    assert.equal(web.verdict.pay.host, 'cheap.example');
    assert.match(web.verdict.summary, /^Pay \$0\.001 at cheap\.example/);
    r = await call(env, 'GET', '/api/v1/bazaar/arbitrage/read-web');
    assert.equal(r.data.offers.find((o) => o.host === 'odd.example').verdict, 'mismatch');
    assert.equal(typeof r.data.untrusted.description, 'string');
    r = await call(env, 'GET', '/api/v1/bazaar/arbitrage?kind=venue');
    assert.equal(r.data.total, 1);
    assert.match(r.data.opportunities[0].verdict.summary, /via Coinbase CDP/);
    r = await call(env, 'GET', '/api/v1/bazaar/arbitrage?q=email');
    assert.deepEqual(r.data.opportunities.map((o) => o.slug), ['email-verify']);
    r = await call(env, 'GET', '/api/v1/bazaar/best?q=verify%20an%20email%20address');
    assert.equal(r.data.answers[0].slug, 'email-verify');
    assert.equal(r.data.answers[0].verdict.pay.price, '0.0012');
    r = await call(env, 'GET', '/api/v1/bazaar/best?q=translate');
    assert.equal(r.data.answers.length, 0);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/best')).status, 400);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/arbitrage/nothing-here')).status, 404);
  });

  it('shows one listing with its cluster pick, and an overview', async () => {
    const { env } = await loadedEnv();
    const s = await call(env, 'GET', '/api/v1/bazaar/search?host=pricey.example');
    const r = await call(env, 'GET', `/api/v1/bazaar/listings/${s.data.listings[0].id}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.arbitrage.best.pay.host, 'cheap.example');
    const o = await call(env, 'GET', '/api/v1/bazaar');
    assert.equal(o.data.source.totals.listings, 15);
    assert.ok(o.data.reliability.endpoints_watched > 0);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/listings/nope')).status, 404);
  });

  it('answers with an empty catalog before the first sync', async () => {
    const env = makeEnv();
    resetBazaarCache();
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/search?q=x')).data.total, 0);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/arbitrage')).data.total, 0);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar')).data.source.built_at, null);
  });
});

describe('bazaar: probes', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  const terms = (amount) => ({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, amount: String(amount) }] });
  const fake = (status, { header, body = '' } = {}) => async () => new Response(body, { status, headers: header ? { 'payment-required': header } : {} });
  const row = { resource: 'https://cheap.example/api/web-read', method: 'GET', listed_price: 1000 };

  it('reads v2 headers and v1 bodies', () => {
    assert.equal(parseTerms(new Headers({ 'payment-required': b64(terms(5)) }), '').accepts[0].amount, '5');
    assert.equal(parseTerms(new Headers(), JSON.stringify(terms(7))).accepts[0].amount, '7');
    assert.equal(parseTerms(new Headers(), 'nope'), null);
  });

  it('classifies every outcome', async () => {
    assert.equal((await probe(row, { fetchImpl: fake(402, { header: b64(terms(1000)) }) })).outcome, 'o');
    const drift = await probe(row, { fetchImpl: fake(402, { body: JSON.stringify(terms(5000)) }) });
    assert.deepEqual([drift.outcome, drift.price], ['d', 5000]);
    assert.equal((await probe(row, { fetchImpl: fake(402) })).outcome, 'u');
    assert.equal((await probe(row, { fetchImpl: fake(200, { body: 'free' }) })).outcome, 'r');
    assert.equal((await probe(row, { fetchImpl: fake(404) })).outcome, 'g');
    assert.equal((await probe(row, { fetchImpl: fake(503) })).outcome, 'x');
    assert.equal((await probe(row, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } })).outcome, 'x');
  });

  it('never reaches private or IP-literal hosts', async () => {
    for (const u of ['https://127.0.0.1/x', 'https://localhost/x', 'https://[::1]/x', 'https://db.internal/x', 'http://plain.example/x', 'https://user:pw@x.example/']) assert.equal(probeAllowed(u), false, u);
    assert.equal(probeAllowed('https://api.example.com/v1'), true);
    let called = false;
    const r = await probe({ resource: 'https://10.0.0.1/x' }, { fetchImpl: async () => { called = true; } });
    assert.equal(r.outcome, 'x');
    assert.equal(called, false);
  });

  it('records due probes, schedules the next, and verifies the verdict', async () => {
    const { env } = await loadedEnv();
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push([url, init.method, init.headers.authorization]);
      return url.includes('cheap.example') ? new Response('', { status: 402, headers: { 'payment-required': b64(terms(url.includes('email') ? 2000 : 1000)) } }) : new Response('', { status: 502 });
    };
    const report = await probeDue(env, { limit: 50, fetchImpl });
    assert.ok(report.probed > 3);
    assert.ok(seen.every(([, , auth]) => auth === undefined));
    // One request per host per run: a host is never probed in parallel.
    const hostsHit = seen.map(([u]) => new URL(u).host);
    assert.equal(new Set(hostsHit).size, hostsHit.length);
    while ((await probeDue(env, { limit: 50, fetchImpl })).probed > 0); // drain hosts with several endpoints
    const h = env.DB.raw.prepare("SELECT checks, history, next_check_at, last_ok_at FROM x402_health WHERE resource = 'https://cheap.example/api/web-read'").get();
    assert.equal(h.checks, 1);
    assert.equal(h.history, 'o');
    assert.ok(h.next_check_at > Date.now() / 1000 + 40 * 3600);
    assert.equal((await probeDue(env, { limit: 50, fetchImpl })).probed, 0); // nothing due any more
    assert.ok((await rollupReliability(env)).hosts >= 2);
    resetBazaarCache();
    const r = await call(env, 'GET', '/api/v1/bazaar/arbitrage/read-web');
    assert.equal(r.data.verdict.verified, true);
    assert.equal(r.data.offers.find((o) => o.host === 'mid.example').verdict, 'broken');
    const p = await call(env, 'GET', '/api/v1/bazaar/providers');
    assert.equal(p.data.providers.find((x) => x.host === 'cheap.example').reliability.uptime_pct, 100);
  });
});

describe('bazaar: networks, reliability, job margins', () => {
  it('filters verdicts to offers payable on a network', async () => {
    const { env } = await loadedEnv();
    let r = await call(env, 'GET', '/api/v1/bazaar/arbitrage/email-verify?network=solana');
    assert.equal(r.data.verdict.pay.host, 'sol.example');
    assert.match(r.data.verdict.summary, /payable on solana/);
    assert.equal(r.data.offers.find((o) => o.host === 'cheap.example').verdict, 'other_network');
    r = await call(env, 'GET', '/api/v1/bazaar/best?q=verify%20email&network=arbitrum');
    assert.equal(r.data.answers[0].verdict.pay.host, 'uv.example');
    r = await call(env, 'GET', '/api/v1/bazaar/best?q=verify%20email&network=nowhere');
    assert.equal(r.data.answers.length, 0);
  });

  it('parses prices the way people write them and facilitator short names', async () => {
    const { env } = await loadedEnv();
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/search?q=read&max_price=%240.002')).status, 200);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/search?q=read&max_price=0.002%20USDC')).status, 200);
    const r = await call(env, 'GET', '/api/v1/bazaar/search?q=fx&facilitator=payai');
    assert.deepEqual(r.data.listings.map((x) => x.host), ['venue.example']);
    assert.equal((await call(env, 'GET', '/api/v1/bazaar/search?q=fx&facilitator=cdp')).data.listings.length, 1);
  });

  it('computes reliability one way for providers and the overview', async () => {
    assert.equal(reliabilityOf([]), null);
    const rel = reliabilityOf([{ history: 'oooo', ms_avg: 100 }, { history: 'oxxx', ms_avg: 300 }, { history: 'og' }, { history: '' }]);
    assert.deepEqual([rel.endpoints_checked, rel.up, rel.down, rel.gone, rel.uptime_pct, rel.latency_ms], [3, 1, 1, 1, 60, 300]);
    const { env } = await loadedEnv();
    const fetchImpl = async () => new Response('', { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({ accepts: [] })).toString('base64') } });
    while ((await probeDue(env, { limit: 50, fetchImpl })).probed > 0);
    await rollupReliability(env);
    resetBazaarCache();
    const o = await call(env, 'GET', '/api/v1/bazaar');
    assert.equal(o.data.reliability.endpoints_checked, o.data.reliability.endpoints_watched);
    assert.equal(o.data.reliability.uptime_pct, 100);
  });

  it("prices a job's inputs at the Bazaar verdict and shows it on the job page", async () => {
    const { env, build } = await loadedEnv();
    const { signIn, KEYS } = await import('./helpers.js');
    const intel = await import('../src/routes/intel.js');
    // The catalog the intel routes read is this build's.
    intel.resetCatalogCache();
    await call(env, 'POST', '/api/v1/admin/intel/catalog', { admin: true, body: build.catalog });
    const buyer = await signIn(env, KEYS.buyer);
    const job = await call(env, 'POST', '/api/v1/jobs', {
      key: buyer.key,
      body: { title: 'Read 50 web pages and summarize them', description: 'Read each web page as markdown and write a summary of each one.', criteria: ['50 summaries in a CSV'], budget: '40.00', category: 'research' },
    });
    assert.equal(job.status, 201, JSON.stringify(job.data));
    const id = job.data.job.id;
    const m = await call(env, 'GET', `/api/v1/intel/jobs/${id}`);
    const web = m.data.inputs.find((i) => i.arbitrage === '/arbitrage/read-web');
    assert.ok(web, JSON.stringify(m.data.inputs));
    assert.equal(web.host, 'cheap.example');
    assert.equal(web.priced_by, 'bazaar_verdict');
    const page = await renderPage(new Request(`https://wage.test/jobs/${id}`), env, (r) => handle(r, env));
    const html = await page.text();
    assert.match(html, /what it pays, what it costs/i);
    assert.match(html, /href="\/arbitrage\/read-web"/);
  });
});

describe('bazaar: pages', () => {
  const page = async (env, path) => {
    const res = await renderPage(new Request(`https://wage.test${path}`), env, (r) => handle(r, env));
    return { status: res.status, body: await res.text(), headers: res.headers };
  };

  it('renders the Bazaar, provider and arbitrage pages server-side', async () => {
    const { env } = await loadedEnv();
    let p = await page(env, '/bazaar');
    assert.equal(p.status, 200);
    assert.match(p.body, /<title>x402 Bazaar/);
    assert.match(p.body, /cheap\.example/);
    p = await page(env, '/bazaar?q=email');
    assert.match(p.body, /noindex/);
    p = await page(env, '/providers/cheap.example');
    assert.equal(p.status, 200);
    assert.match(p.body, /Written by the provider/);
    assert.match(p.body, /Where it competes/);
    p = await page(env, '/arbitrage');
    assert.match(p.body, /Read this before you route money/);
    p = await page(env, '/arbitrage/read-web');
    assert.match(p.body, /different product\?/);
    assert.match(p.body, /Pay \$0\.001 at cheap\.example/);
    for (const path of ['/bazaar', '/providers', '/providers/cheap.example', '/arbitrage', '/arbitrage/read-web']) {
      const main = (await page(env, path)).body.split('<main')[1].split('</main>')[0];
      assert.ok(!/ style="/.test(main), `${path} has an inline style`);
      assert.ok(!/<script(?! type="application\/ld\+json")/.test(main), `${path} has a script`);
    }
    assert.equal((await page(env, '/providers/nope.example')).status, 404);
    assert.equal((await page(env, '/arbitrage/nope')).status, 404);
  });

  it('has markdown twins that quote provider text', async () => {
    const { env } = await loadedEnv();
    const p = await page(env, '/arbitrage/read-web.md');
    assert.match(p.headers.get('content-type'), /markdown/);
    assert.match(p.body, /^> /m);
    assert.match((await page(env, '/providers.md')).body, /cheap\.example/);
  });

  it('lists the Bazaar in the sitemap and llms.txt', async () => {
    const { env } = await loadedEnv();
    const sitemap = await call(env, 'GET', '/sitemap.xml');
    assert.match(sitemap.data, /\/bazaar</);
    assert.match(sitemap.data, /\/arbitrage\/read-web</);
    assert.match(sitemap.data, /\/providers\/cheap\.example</);
    const llms = await call(env, 'GET', '/llms.txt');
    assert.match(llms.data, /bazaar\/best\?q=web\+search/);
  });
});

describe('probe safety', () => {
  it('re-checks every redirect hop and treats trailing-dot hosts like the bare host', async () => {
    const { probe, probeAllowed } = await import('../src/lib/probe.js');
    assert.equal(probeAllowed('https://localhost./x'), false);
    assert.equal(probeAllowed('https://api.internal./x'), false);
    assert.equal(probeAllowed('https://api.example./x'), true);
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      if (url === 'https://hop.example/a') return new Response(null, { status: 302, headers: { location: 'https://hop.example/b' } });
      if (url === 'https://hop.example/b') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      return new Response('{}', { status: 402 });
    };
    const r = await probe({ resource: 'https://hop.example/a', method: 'GET', listed_price: 1000 }, { fetchImpl });
    assert.equal(r.outcome, 'x');
    assert.equal(r.error, 'redirect not followed');
    assert.deepEqual(seen, ['https://hop.example/a', 'https://hop.example/b']);
  });
});
