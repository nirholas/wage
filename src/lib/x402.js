// x402 payments ("exact" scheme: an EIP-3009 transferWithAuthorization signed by the payer).
//
// Speaks both protocol versions, like @nirholas/agent-api-kit (Apache-2.0), which this adapts:
//   v1  402 body {x402Version:1, accepts:[...]} with network names ("base"); the client retries
//       with an `X-PAYMENT` header; the receipt comes back in `X-PAYMENT-RESPONSE`.
//   v2  `PAYMENT-REQUIRED` header with CAIP-2 networks ("eip155:8453"); the client retries with
//       `PAYMENT-SIGNATURE`; the receipt comes back in `PAYMENT-RESPONSE`.
//
// We check the signature, amount, recipient and time window ourselves before asking the
// facilitator to verify and settle, so a facilitator bug can't credit a payment that isn't real.
// The facilitator (X402_FACILITATOR_URL, PayAI by default) is an optional third party: it only
// submits the signed transfer and pays its gas. Swap it for your own relayer at any time.

import { getAddress, isAddress, isAddressEqual, verifyTypedData } from 'viem';
import { CHAINS, X402_NETWORKS, settings } from '../config.js';
import { HttpError } from './http.js';

const BY_CAIP = Object.fromEntries(Object.entries(X402_NETWORKS).map(([name, n]) => [n.caip, name]));

export function networkName(id) {
  if (!id) return null;
  if (X402_NETWORKS[id]) return id;
  return BY_CAIP[id] || null;
}

export function encodeHeader(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function decodeHeader(header) {
  if (!header || typeof header !== 'string') return null;
  try {
    const binary = atob(header.trim());
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

/** Networks open for x402 here: configured, USDC exists there, and a pay-to address is set. */
export function liveNetworks(env) {
  const s = settings(env);
  if (!s.depositAddress) return [];
  return s.x402Networks.filter((n) => X402_NETWORKS[n] && s.enabledChains.includes(X402_NETWORKS[n].chain));
}

/** Payment terms in both protocol versions for `micros` of USDC paid to the platform. */
/**
 * Discovery metadata, so facilitators that list resources (their "Bazaar") can show what a route
 * takes and returns: v2 `extensions.bazaar` {info: {input, output}, schema}, v1 `outputSchema`.
 * `discovery` = {input, output, schema} where input is {type:'http', method, queryParams?|bodyType+body?}.
 */
function bazaarExtension({ input, output, schema }) {
  return {
    bazaar: {
      info: { input, output: { type: 'json', example: output } },
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { input: schema, output: { type: 'object', properties: { type: { type: 'string' }, example: { type: 'object' } }, required: ['type'] } },
        required: ['input'],
      },
    },
  };
}

export function buildTerms(env, { micros, resource, description, discovery }) {
  const s = settings(env);
  const v1 = [];
  const v2 = [];
  for (const name of liveNetworks(env)) {
    const n = X402_NETWORKS[name];
    const token = CHAINS[n.chain].tokens.USDC;
    const amount = String(BigInt(micros) * 10n ** BigInt(token.decimals - 6));
    const extra = { ...n.domain };
    const payTo = getAddress(s.depositAddress);
    const outputSchema = discovery ? { input: { ...discovery.input, discoverable: true }, output: discovery.output } : undefined;
    v1.push({ scheme: 'exact', network: name, maxAmountRequired: amount, resource, description, mimeType: 'application/json', payTo, maxTimeoutSeconds: 300, asset: getAddress(token.address), extra, ...(outputSchema ? { outputSchema } : {}) });
    v2.push({ scheme: 'exact', network: n.caip, amount, asset: getAddress(token.address), payTo, maxTimeoutSeconds: 300, extra });
  }
  return {
    v1: { x402Version: 1, error: 'X-PAYMENT header is required', accepts: v1 },
    v2: { x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource: { url: resource, description, mimeType: 'application/json' }, accepts: v2, ...(discovery ? { extensions: bazaarExtension(discovery) } : {}) },
  };
}

/** The 402 response that tells a client how to pay. */
export function paymentRequired(terms, message) {
  const body = { ...terms.v1, error: message || terms.v1.error, x402: terms.v2 };
  return new Response(JSON.stringify(body, null, 2), {
    status: 402,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'payment-required': encodeHeader(terms.v2),
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'payment-required, x-payment-response, payment-response',
    },
  });
}

/** Reads the payment header, if any. Returns {version, payload} or null. */
export function readPayment(request) {
  const v2 = request.headers.get('payment-signature');
  if (v2) return { version: 2, payload: decodeHeader(v2) };
  const v1 = request.headers.get('x-payment');
  if (v1) return { version: 1, payload: decodeHeader(v1) };
  return null;
}

const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

const reject = (message) => new HttpError(402, 'payment_invalid', message);

/**
 * Checks a payment against our terms without trusting anyone: right network, token, recipient,
 * amount and time window, and a valid EIP-712 signature by `from`.
 * Returns {network, requirement, payer, nonce, valueUnits, micros}.
 */
export async function checkPayment(env, terms, { version, payload }) {
  if (!payload || typeof payload !== 'object') throw reject('The payment header is not valid base64 JSON.');
  const chosen = version === 2 ? payload.accepted || {} : payload;
  const name = networkName(chosen.network);
  if (!name || !liveNetworks(env).includes(name)) throw reject(`Network ${chosen.network} is not accepted here.`);
  if ((chosen.scheme || 'exact') !== 'exact') throw reject('Only the "exact" scheme is accepted.');
  const list = version === 2 ? terms.v2.accepts : terms.v1.accepts;
  const requirement = list.find((r) => networkName(r.network) === name);
  const auth = payload.payload?.authorization;
  const signature = payload.payload?.signature;
  if (!auth || typeof signature !== 'string') throw reject('payload.authorization and payload.signature are required.');
  for (const k of ['from', 'to']) if (!isAddress(auth[k] || '')) throw reject(`authorization.${k} must be an address.`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(auth.nonce || '')) throw reject('authorization.nonce must be 32 bytes of hex.');
  if (!isAddressEqual(auth.to, requirement.payTo)) throw reject('The payment is not addressed to this marketplace.');
  const required = BigInt(version === 2 ? requirement.amount : requirement.maxAmountRequired);
  let value;
  try {
    value = BigInt(auth.value);
  } catch {
    throw reject('authorization.value must be an integer.');
  }
  if (value !== required) throw reject(`The authorization must be for exactly ${required} base units.`);
  const t = BigInt(Math.floor(Date.now() / 1000));
  let validAfter, validBefore;
  try {
    validAfter = BigInt(auth.validAfter ?? 0);
    validBefore = BigInt(auth.validBefore ?? 0);
  } catch {
    throw reject('authorization.validAfter and validBefore must be integers (unix seconds).');
  }
  if (validAfter > t) throw reject('The authorization is not valid yet.');
  if (validBefore < t + 30n) throw reject('The authorization expires too soon (or has expired).');
  const n = X402_NETWORKS[name];
  const token = CHAINS[n.chain].tokens.USDC;
  let ok = false;
  try {
    ok = await verifyTypedData({
      address: getAddress(auth.from),
      domain: { ...n.domain, chainId: CHAINS[n.chain].id, verifyingContract: getAddress(token.address) },
      types: TYPES,
      primaryType: 'TransferWithAuthorization',
      message: {
        from: getAddress(auth.from),
        to: getAddress(auth.to),
        value,
        validAfter,
        validBefore,
        nonce: auth.nonce,
      },
      signature,
    });
  } catch {
    ok = false;
  }
  if (!ok) throw reject('The authorization signature does not match authorization.from.');
  return {
    network: name,
    requirement,
    payer: auth.from.toLowerCase(),
    nonce: auth.nonce.toLowerCase(),
    valueUnits: value,
    micros: Number(value / 10n ** BigInt(token.decimals - 6)),
  };
}

/** Facilitator client. Tests set env.X402_FACILITATOR = {verify, settle}. */
export function facilitator(env) {
  if (env.X402_FACILITATOR) return env.X402_FACILITATOR;
  const url = settings(env).facilitator.replace(/\/+$/, '');
  const post = async (route, version, paymentPayload, paymentRequirements) => {
    let r;
    try {
      r = await fetch(`${url}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ x402Version: version, paymentPayload, paymentRequirements }),
      });
    } catch (e) {
      console.error(`x402 facilitator /${route} unreachable:`, e?.message || e);
      return { error: 'facilitator unreachable' };
    }
    if (!r.ok) {
      // The facilitator's error body is logged for the operator, not echoed to the payer.
      console.error(`x402 facilitator /${route} HTTP ${r.status}:`, (await r.text().catch(() => '')).slice(0, 300));
      return { error: `facilitator /${route} HTTP ${r.status}` };
    }
    return r.json();
  };
  return {
    async verify(version, payload, req) {
      const r = await post('verify', version, payload, req);
      return { isValid: r.isValid === true, invalidReason: r.invalidReason || r.error };
    },
    async settle(version, payload, req) {
      const r = await post('settle', version, payload, req);
      return { success: r.success === true, transaction: r.transaction || r.txHash, errorReason: r.errorReason || r.error };
    },
  };
}

/** Headers that carry the settlement receipt back to the client. */
export function receiptHeaders(version, receipt) {
  const v = encodeHeader(receipt);
  return {
    [version === 2 ? 'payment-response' : 'x-payment-response']: v,
    'access-control-expose-headers': 'payment-required, x-payment-response, payment-response',
  };
}
