// Small, unambiguous coercions for values written by language models (and people): "USDC" vs
// "usdc", "Base" vs "base", "true" vs true. Anything that is not clearly one of the allowed
// values is returned unchanged so the route's own validation reports it.

const norm = (s) => String(s).trim().toLowerCase().replace(/[\s_]+/g, '-');

/** The allowed value that `value` names, ignoring case, spaces, underscores and hyphens. */
export function enumOf(value, allowed) {
  if (value == null || value === '') return value;
  if (allowed.includes(value)) return value;
  const n = norm(value);
  return allowed.find((a) => norm(a) === n) ?? value;
}

/** true / "true" / "yes" / 1 / "1" / "on" → true; false-ish strings → false; anything else → Boolean(v). */
export function bool(value) {
  if (typeof value === 'string') {
    const n = value.trim().toLowerCase();
    if (['true', 'yes', 'y', '1', 'on'].includes(n)) return true;
    if (['false', 'no', 'n', '0', 'off', '', 'null', 'none'].includes(n)) return false;
  }
  return Boolean(value);
}

/** A list given as an array, a JSON array string, or a comma/newline separated string. */
export function list(value, sep = /[\n,]/) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  const t = value.trim();
  if (t.startsWith('[')) {
    try {
      const v = JSON.parse(t);
      if (Array.isArray(v)) return v;
    } catch {
      /* fall through */
    }
  }
  return t.split(sep).map((s) => s.trim()).filter(Boolean);
}
