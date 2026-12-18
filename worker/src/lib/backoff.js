import { providerDiag, addMinutes } from "./util.js";

/**
 * Failure backoff for the automatic fixtures sync, kept per competition in the existing `system_settings` table
 * (key `sync_backoff:<competition id>`, JSON value) - no schema change.
 *
 *  class        meaning                                   delay                                                state
 *  rate_limit   HTTP 429 / errors.rateLimit|requests     provider retry-after if sent, else 15 min doubling   backoff
 *  plan         errors.plan (season/plan not allowed)    24 h                                                 blocked
 *  auth         bad/missing key, HTTP 401/403            6 h                                                  blocked
 *  transient    network/5xx/unknown provider error       10 min doubling per consecutive failure, max 4 h     backoff
 *
 * Every delay is capped (max 24 h), so no competition is ever excluded for good: when `next_at` passes the competition
 * is tried again automatically. A successful sync (automatic or manual) deletes the entry.
 */
export const BACKOFF = Object.freeze({
  transientBaseMin: 10, transientMaxMin: 240,
  rateLimitBaseMin: 15, rateLimitMaxMin: 360, retryAfterMaxMin: 1440,
  planMin: 1440, authMin: 360,
});
export const BACKOFF_PREFIX = "sync_backoff:";
export const backoffKey = (competitionId) => BACKOFF_PREFIX + competitionId;

export function classifyFailure(e) {
  if (e?.code === "provider_rate_limited") return "rate_limit";
  const c = providerDiag(e)?.error_class;
  if (c === "plan" || c === "auth") return c;
  return "transient";
}

export function parseBackoff(text) {
  try { const o = JSON.parse(text); return o && typeof o === "object" && Number.isFinite(Date.parse(o.next_at)) ? o : null; } catch { return null; }
}
export const inBackoff = (state, now) => !!state && Date.parse(state.next_at) > Date.parse(now);

/** The new backoff state after one more failure `e` at `now`, given the previous state (or null). Pure. */
export function nextBackoff(prev, e, now, env = {}) {
  const cls = classifyFailure(e);
  const fails = Math.min(50, (prev?.fails ?? 0) + 1);
  const B = BACKOFF;
  let minutes;
  if (cls === "rate_limit") {
    const ra = Number(e?.extra?.retry_after_sec);
    minutes = Number.isFinite(ra) && ra > 0 ? Math.min(Math.max(ra / 60, 1), B.retryAfterMaxMin) : Math.min(B.rateLimitBaseMin * 2 ** (fails - 1), B.rateLimitMaxMin);
  } else if (cls === "plan") minutes = B.planMin;
  else if (cls === "auth") minutes = B.authMin;
  else minutes = Math.min(B.transientBaseMin * 2 ** (fails - 1), B.transientMaxMin);
  const d = providerDiag(e, env);
  return {
    state: cls === "plan" || cls === "auth" ? "blocked" : "backoff",
    class: cls, code: String(e?.code || "error").slice(0, 60), http_status: d?.http_status ?? null,
    fails, first_failed_at: prev?.first_failed_at ?? now, last_failed_at: now,
    retry_after_sec: Number.isFinite(Number(e?.extra?.retry_after_sec)) ? Number(e.extra.retry_after_sec) : null,
    delay_min: Math.round(minutes * 100) / 100, next_at: addMinutes(now, minutes),
    ...(d ? { provider: d } : {}),
  };
}
