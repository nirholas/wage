import { bad } from './http.js';

const MICROS = 1_000_000n;

/** "46", "46.5", 46.5 → 46500000 (integer micros). Rejects more than 6 decimals and negatives. */
export function parseUsd(value, field = 'amount') {
  const s = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(s)) throw bad(`${field} must be a positive USD amount with at most 6 decimals, e.g. "46.50".`);
  const [whole, frac = ''] = s.split('.');
  const micros = BigInt(whole) * MICROS + BigInt(frac.padEnd(6, '0'));
  if (micros <= 0n) throw bad(`${field} must be greater than zero.`);
  return Number(micros);
}

export function formatUsd(micros) {
  const m = BigInt(micros);
  const neg = m < 0n;
  const a = neg ? -m : m;
  const whole = a / MICROS;
  let frac = (a % MICROS).toString().padStart(6, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** Integer micros → token base units for a token with `decimals` (6 or more). */
export function microsToUnits(micros, decimals) {
  if (decimals < 6) throw new Error('tokens with fewer than 6 decimals are not supported');
  return BigInt(micros) * 10n ** BigInt(decimals - 6);
}

/** Token base units → integer micros, rounding down (dust below 1e-6 is ignored). */
export function unitsToMicros(units, decimals) {
  if (decimals < 6) throw new Error('tokens with fewer than 6 decimals are not supported');
  return Number(BigInt(units) / 10n ** BigInt(decimals - 6));
}

export function feeOf(micros, feeBps) {
  return Math.floor((micros * feeBps) / 10_000);
}
