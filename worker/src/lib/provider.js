import { HttpError, nowIso, sha256Hex, redact } from "./util.js";
import { reserveQuota, taskHasBudget } from "./quota.js";
import { parseLeagues, parseFixtures, parseLineups, parseOdds, parseStatistics, parseInjuries } from "./parsers.js";

export const PROVIDER = "api-football";
const BASE = "https://v3.football.api-sports.io";

function hasProviderErrors(body) {
  const e = body?.errors;
  if (!e) return false;
  return Array.isArray(e) ? e.length > 0 : Object.keys(e).length > 0;
}

// Diagnostics for failed provider calls: only an allow-list of response headers and the (redacted, truncated) error
// texts. Never the request headers, so the API key can not appear here.
const DIAG_HEADERS = ["retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-requests-limit", "x-ratelimit-requests-remaining", "content-type", "server", "cf-ray"];
function failureDiagnostics(res, body, env) {
  const headers = {};
  for (const h of DIAG_HEADERS) { const v = res.headers?.get?.(h); if (v != null) headers[h] = redact(v, env).slice(0, 120); }
  const e = body?.errors;
  const entries = Array.isArray(e) ? e.map((v, i) => [String(i), v]) : Object.entries(e && typeof e === "object" ? e : {});
  const errors = {};
  for (const [k, v] of entries.slice(0, 6)) errors[redact(k, env).slice(0, 40)] = redact(typeof v === "string" ? v : JSON.stringify(v), env).slice(0, 200);
  return { http_status: res.status, headers, errors, results: body?.results ?? null };
}

async function logUsage(db, { endpoint, hash, status, cache, count }) {
  const t = nowIso();
  try {
    await db.prepare("INSERT INTO api_usage_logs(id,provider,endpoint,request_hash,response_status,cache_status,response_count,requested_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(`use_${crypto.randomUUID()}`, PROVIDER, endpoint, hash, status, cache, count ?? 0, t, t).run();
  } catch { /* logging must never break a request */ }
}

/**
 * Single choke point for every API-Football call:
 *  cache lookup -> atomic quota reservation -> fetch -> error handling -> cache write -> usage log.
 * The API key is read from the Worker secret and is never logged or returned.
 */
export async function providerGet(env, db, path, params = {}, opts = {}) {
  const { kind = "auto", task = null, ttlSec = 0, force = false, fetchImpl = globalThis.fetch } = opts;
  const qs = Object.keys(params).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join("&");
  const full = qs ? `${path}?${qs}` : path;
  const hash = await sha256Hex(full);
  const t = nowIso();

  if (ttlSec > 0 && !force) {
    const hit = await db.prepare("SELECT response_json,expires_at FROM api_cache WHERE cache_key=?").bind(hash).first();
    if (hit && hit.expires_at > t) {
      const body = JSON.parse(hit.response_json);
      await logUsage(db, { endpoint: path, hash, status: 200, cache: "HIT", count: body?.response?.length ?? 0 });
      return { body, cache: "HIT" };
    }
  }

  if (!env.API_FOOTBALL_KEY) throw new HttpError(503, "provider_not_configured", "API_FOOTBALL_KEY secret is missing");
  if (kind === "auto" && task && !(await taskHasBudget(db, task))) {
    await logUsage(db, { endpoint: path, hash, status: 0, cache: "TASK_BUDGET_BLOCKED", count: 0 });
    throw new HttpError(429, "task_budget_exhausted", `Daily soft budget for task '${task}' is used up`);
  }
  if (!(await reserveQuota(db, { kind, task }))) {
    await logUsage(db, { endpoint: path, hash, status: 0, cache: "QUOTA_BLOCKED", count: 0 });
    throw new HttpError(429, "quota_exhausted", "Daily API-Football quota is exhausted");
  }

  let res, body;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      res = await fetchImpl(`${BASE}${full}`, { headers: { "x-apisports-key": env.API_FOOTBALL_KEY, accept: "application/json" }, signal: ctrl.signal });
      body = await res.json();
    } finally { clearTimeout(timer); }
  } catch (e) {
    await logUsage(db, { endpoint: path, hash, status: 0, cache: "ERROR", count: 0 });
    throw new HttpError(502, "provider_unreachable", redact(e?.message, env));
  }
  if (!res.ok || hasProviderErrors(body)) {
    await logUsage(db, { endpoint: path, hash, status: res.status, cache: "ERROR", count: 0 });
    const keys = body?.errors ? Object.keys(body.errors) : [];
    throw new HttpError(502, "provider_error", `API-Football error (HTTP ${res.status}${keys.length ? `, ${keys.join(",")}` : ""})`, { provider: failureDiagnostics(res, body, env) });
  }
  if (ttlSec > 0) {
    await db.prepare("INSERT INTO api_cache(cache_key,endpoint,params_json,response_json,status_code,fetched_at,expires_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET response_json=excluded.response_json,status_code=excluded.status_code,fetched_at=excluded.fetched_at,expires_at=excluded.expires_at")
      .bind(hash, path, JSON.stringify(params), JSON.stringify(body), res.status, t, new Date(Date.now() + ttlSec * 1000).toISOString()).run();
  }
  await logUsage(db, { endpoint: path, hash, status: res.status, cache: ttlSec > 0 ? "MISS" : "BYPASS", count: body?.response?.length ?? 0 });
  return { body, cache: "MISS" };
}

/** Provider boundary: the rest of the system only talks to these normalized methods. */
export function createProvider(env, db, { kind = "auto", fetchImpl } = {}) {
  const call = (path, params, o = {}) => providerGet(env, db, path, params, { kind, fetchImpl, ...o });
  return {
    name: PROVIDER,
    async leagues({ country, season, id, current } = {}, o = {}) {
      const p = {}; if (country) p.country = country; if (season) p.season = season; if (id) p.id = id; if (current) p.current = "true";
      return parseLeagues((await call("/leagues", p, { task: "sync", ttlSec: 6 * 3600, ...o })).body);
    },
    async seasonFixtures({ league, season }, o = {}) {
      return parseFixtures((await call("/fixtures", { league, season }, { task: "sync", ttlSec: 3600, ...o })).body);
    },
    async fixturesByIds(ids, o = {}) {
      return parseFixtures((await call("/fixtures", { ids: ids.join("-") }, { task: "results", ...o })).body);
    },
    async lineups(fixtureId, o = {}) {
      return parseLineups((await call("/fixtures/lineups", { fixture: fixtureId }, { task: "lineups", ...o })).body);
    },
    async odds(fixtureId, o = {}) {
      return parseOdds((await call("/odds", { fixture: fixtureId }, { task: "analysis", ...o })).body);
    },
    async injuries(fixtureId, o = {}) {
      return parseInjuries((await call("/injuries", { fixture: fixtureId }, { task: "analysis", ...o })).body);
    },
    async statistics(fixtureId, o = {}) {
      return parseStatistics((await call("/fixtures/statistics", { fixture: fixtureId }, { task: "stats", ...o })).body);
    },
  };
}
