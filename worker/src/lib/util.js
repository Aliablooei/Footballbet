export const nowIso = (d = new Date()) => d.toISOString();
export const dayUtc = (d = new Date()) => d.toISOString().slice(0, 10);
export const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const round = (x, n = 4) => (Number.isFinite(x) ? Math.round(x * 10 ** n) / 10 ** n : null);
export const addMinutes = (iso, m) => new Date(new Date(iso).getTime() + m * 60000).toISOString();

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison (avoids early exit on first differing byte). */
export function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Removes anything that looks like a secret from text that may be logged or returned. */
export function redact(text, env = {}) {
  let s = String(text ?? "");
  for (const k of ["API_FOOTBALL_KEY", "EPICORE_ADMIN_TOKEN"]) {
    const v = env?.[k];
    if (v && String(v).length >= 4) s = s.split(String(v)).join("[redacted]");
  }
  return s.slice(0, 500);
}

export const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

export const median = (xs) => {
  const a = xs.filter(Number.isFinite).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

/** Small seeded PRNG (mulberry32) used by tests/backtest tooling only. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
