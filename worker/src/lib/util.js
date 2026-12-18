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

// ---- Safe diagnostics for failed provider calls (stored in the Cron report; admin-only) ------------------------------
const SECRET_PATTERNS = [/bearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, /\b[A-Fa-f0-9]{32,}\b/g, /(api[-_ ]?key|token|authorization|secret)["']?\s*[:=]\s*["']?[^\s"',;}{]{6,}/gi];
/** Text from an external source: configured secrets and secret-looking strings removed, control characters dropped, length capped. */
export function scrub(text, env = {}, max = 160) {
  let s = String(text ?? "");
  for (const k of ["API_FOOTBALL_KEY", "EPICORE_ADMIN_TOKEN"]) {
    const v = env?.[k];
    if (v && String(v).length >= 4) s = s.split(String(v)).join("[redacted]");
  }
  for (const re of SECRET_PATTERNS) s = s.replace(re, "[redacted]");
  return s.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
}
export const DIAG_LIMITS = { headers: 6, errors: 4, keyLen: 30, headerLen: 80, valueLen: 160, endpointLen: 60, totalChars: 900 };
const DIAG_HEADER_ALLOW = new Set(["retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-requests-limit", "x-ratelimit-requests-remaining", "content-type", "server", "cf-ray"]);
const DIAG_CLASSES = new Set(["rate_limit", "plan", "auth", "other"]);
const intOrNull = (x) => (Number.isFinite(Number(x)) && x !== null && x !== "" ? Math.trunc(Number(x)) : null);
/**
 * Reduces raw provider diagnostics (HttpError.extra.provider, or a circuit-breaker record) to an allow-listed, bounded,
 * redacted object. Unknown fields are dropped; nothing from request headers can ever be in the input; the whole
 * object is capped (headers are dropped first, then error texts shrink) so a hostile or huge body can not bloat the report.
 */
export function sanitizeDiag(raw, env = {}) {
  if (!raw || typeof raw !== "object") return null;
  const L = DIAG_LIMITS;
  const out = { http_status: intOrNull(raw.http_status), endpoint: raw.endpoint == null ? null : scrub(raw.endpoint, env, L.endpointLen), error_class: DIAG_CLASSES.has(raw.error_class) ? raw.error_class : "other", retry_after_sec: intOrNull(raw.retry_after_sec), results: intOrNull(raw.results), headers: {}, errors: {} };
  const h = raw.headers && typeof raw.headers === "object" ? Object.entries(raw.headers) : [];
  for (const [k, v] of h) { const key = String(k).toLowerCase(); if (DIAG_HEADER_ALLOW.has(key) && Object.keys(out.headers).length < L.headers && typeof v !== "object") out.headers[key] = scrub(v, env, L.headerLen); }
  const e = raw.errors && typeof raw.errors === "object" ? Object.entries(raw.errors) : [];
  for (const [k, v] of e.slice(0, L.errors)) out.errors[scrub(k, env, L.keyLen)] = scrub(typeof v === "string" ? v : JSON.stringify(v ?? null), env, L.valueLen);
  if (JSON.stringify(out).length > L.totalChars) out.headers = {};
  while (JSON.stringify(out).length > L.totalChars && Object.keys(out.errors).length > 1) delete out.errors[Object.keys(out.errors).pop()];
  if (JSON.stringify(out).length > L.totalChars) for (const k of Object.keys(out.errors)) out.errors[k] = out.errors[k].slice(0, 60);
  return out;
}
/** Sanitized provider diagnostics carried by an HttpError, or null. */
export const providerDiag = (e, env = {}) => sanitizeDiag(e?.extra?.provider, env);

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
