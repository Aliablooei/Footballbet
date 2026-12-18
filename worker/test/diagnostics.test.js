// Provider-failure diagnostics in the Cron report + dedicated D1BudgetError handling in the sync loop.
// Everything uses the synthetic fake API / mock fetch and the in-memory D1 shim. No real network, D1 or API-Football.
import test from "node:test";
import assert from "node:assert/strict";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi } from "./helpers/fakeApi.js";
import * as repo from "../src/db/repo.js";
import { syncLeagues, resolveDefaultCompetitions } from "../src/jobs/sync.js";
import { runTick, MAX_REPORT_ERRORS, CLOSING_RESERVE } from "../src/jobs/scheduler.js";
import { D1BudgetError, withQueryBudget } from "../src/lib/budget.js";
import { LIMITS, TASK_BUDGET, quotaStatus } from "../src/lib/quota.js";
import { sanitizeDiag, scrub, DIAG_LIMITS, HttpError } from "../src/lib/util.js";
import { classifyProviderFailure, providerGet, isProviderRateLimited } from "../src/lib/provider.js";

const KEY = "KEY-TEST-0001-zzzz", TOKEN = "adm-token-secret-9999";
const minutes = (m, base = Date.now()) => new Date(base + m * 60000).toISOString();
const n = async (db, sql, ...b) => Object.values((await db.prepare(sql).bind(...b).first()))[0];

const LEAGUES = [
  { league: { id: 39, name: "Premier League", type: "League" }, country: { name: "England" }, seasons: [{ year: 2026, current: true }] },
  { league: { id: 140, name: "La Liga", type: "League" }, country: { name: "Spain" }, seasons: [{ year: 2026, current: true }] },
];
async function setup({ leagues = LEAGUES } = {}) {
  const db = createD1(), api = makeFakeApi({ leagues });
  const env = { DB: db, API_FOOTBALL_KEY: KEY, EPICORE_ADMIN_TOKEN: TOKEN };
  await syncLeagues(env, db, {}, { kind: "manual", fetchImpl: api.fetchImpl });
  await resolveDefaultCompetitions(db);
  api.calls.length = 0;
  return { db, api, env };
}
const lastRun = async (db) => { const r = await db.prepare("SELECT status,finished_at,details_json FROM cron_runs ORDER BY started_at DESC, rowid DESC LIMIT 1").first(); return { ...r, details: JSON.parse(r.details_json || "{}") }; };
const lockReleased = async (db) => (await n(db, "SELECT locked_until FROM job_locks WHERE name='cron'")) < new Date().toISOString();
const syncErrors = (rep) => rep.errors.filter((e) => e.step === "sync");

// ---------------------------------------------------------------------------------------------------------------------
test("1) a provider failure is recorded in the Cron report with safe diagnostics (status, endpoint, class, error texts)", async () => {
  const { db, api, env } = await setup();
  api.failAll = { status: 200, errors: { plan: "Free plans do not have access to this season, try from 2021 to 2023." } };
  const rep = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
  const e = syncErrors(rep)[0];
  assert.ok(e, "sync error recorded");
  assert.equal(e.code, "provider_error");
  assert.equal(e.provider.http_status, 200);
  assert.equal(e.provider.endpoint, "/fixtures");
  assert.equal(e.provider.error_class, "plan");
  assert.match(e.provider.errors.plan, /Free plans do not have access/);
  assert.ok(e.provider.headers["content-type"], "allow-listed response header kept");
  const stored = await lastRun(db);
  assert.equal(stored.status, "partial");
  assert.deepEqual(stored.details.errors[0].provider.errors, e.provider.errors, "the same diagnostics are what is stored in cron_runs");
});

test("2) API key, admin token, Authorization/cookie headers and secret-looking strings never reach the report", async () => {
  const { db, api, env } = await setup();
  const hex40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  api.failAll = {
    status: 500,
    errors: { token: `bad key ${KEY} for ${TOKEN}`, note: `Bearer abcdef1234567890XYZ and ${hex40}`, auth: `api-key: ${hex40}` },
    headers: { authorization: `Bearer ${TOKEN}`, "set-cookie": `s=${KEY}`, "x-api-key": KEY, "x-ratelimit-remaining": "0", "retry-after": "30" },
  };
  const rep = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
  const stored = await lastRun(db);
  for (const text of [JSON.stringify(rep), stored.details_json]) {
    assert.ok(!text.includes(KEY), "api key");
    assert.ok(!text.includes(TOKEN), "admin token");
    assert.ok(!text.includes(hex40), "long hex string");
    assert.ok(!/bearer\s+[a-z0-9]/i.test(text), "bearer token");
    assert.ok(!/set-cookie|x-api-key|"authorization"/i.test(text), "sensitive headers are not stored");
  }
  const d = syncErrors(rep)[0].provider;
  assert.deepEqual(Object.keys(d.headers).sort(), ["content-type", "retry-after", "x-ratelimit-remaining"]);
  assert.ok(Object.values(d.errors).every((v) => !v.includes(KEY)));
});

test("3) diagnostics are bounded: header/error counts, text lengths and the whole object are capped; unknown fields are dropped", async () => {
  const huge = { http_status: 500, endpoint: "/" + "x".repeat(500), error_class: "other", evil_extra: { a: 1 }, results: 0,
    headers: Object.fromEntries([...Array(40)].map((_, i) => [i % 2 ? `x-ratelimit-${i}` : "server", "v".repeat(400)])),
    errors: Object.fromEntries([...Array(60)].map((_, i) => [`k${i}`.repeat(30), "E".repeat(5000)])) };
  huge.headers["retry-after"] = "5"; huge.headers["authorization"] = "Bearer should-not-survive";
  const d = sanitizeDiag(huge, { API_FOOTBALL_KEY: KEY });
  assert.ok(JSON.stringify(d).length <= DIAG_LIMITS.totalChars, `size ${JSON.stringify(d).length}`);
  assert.ok(Object.keys(d.errors).length <= DIAG_LIMITS.errors);
  assert.ok(Object.keys(d.headers).length <= DIAG_LIMITS.headers);
  assert.ok(d.endpoint.length <= DIAG_LIMITS.endpointLen);
  assert.ok(!("evil_extra" in d) && !("authorization" in d.headers));
  assert.equal(sanitizeDiag(null), null); assert.equal(sanitizeDiag("text"), null);
  assert.equal(scrub("a\u0000b\nc", {}, 10), "a b c");
  // the same through a real tick with a hostile 200-body
  const { db, api, env } = await setup();
  api.failAll = { status: 502, errors: Object.fromEntries([...Array(50)].map((_, i) => [`e${i}`, "Z".repeat(3000)])) };
  const rep = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.ok((await lastRun(db)).details_json.length < 8000, "the stored report stays small");
  assert.ok(syncErrors(rep)[0].message.length <= 500);
});

test("4) D1BudgetError inside the sync loop gets its own handling: stoppedBy=d1_query_budget, not logged as a provider error", async () => {
  const { db, api, env } = await setup();
  let armed = true;
  const failing = { prepare: (sql) => {
    const s = db.prepare(sql);
    if (armed && sql.includes("UPDATE api_quota_daily")) { armed = false; const rej = () => Promise.reject(new D1BudgetError(43, 43)); const st = { bind: () => st, run: rej, all: rej, first: rej, raw: rej }; return st; }
    return s;
  }, batch: (x) => db.batch(x) };
  const rep = await runTick(env, failing, { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.equal(rep.steps.sync.stoppedBy, "d1_query_budget");
  assert.equal(syncErrors(rep).length, 0, "not recorded as an ordinary error");
  assert.ok(!rep.errors.some((e) => /d1_query_budget_exhausted|D1 query budget/.test(JSON.stringify(e))), "no D1 error in the provider/errors list");
  assert.equal((await lastRun(db)).status, "ok");
});

test("5) the sync loop STOPS after D1BudgetError: the next competition is not attempted and no provider request is sent", async () => {
  const { db, api, env } = await setup();
  assert.equal((await repo.competitionsForSync(db)).length, 2, "two competitions are due");
  let armed = true;
  const failing = { prepare: (sql) => {
    const s = db.prepare(sql);
    if (armed && sql.includes("UPDATE api_quota_daily")) { armed = false; const rej = () => Promise.reject(new D1BudgetError(43, 43)); const st = { bind: () => st, run: rej, all: rej, first: rej, raw: rej }; return st; }
    return s;
  }, batch: (x) => db.batch(x) };
  const rep = await runTick(env, failing, { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.equal(rep.steps.sync.synced.length, 0);
  assert.equal(api.count("/fixtures?"), 0, "no fixtures request after the budget error (the second competition was never tried)");
  assert.equal(Object.keys(await repo.lastSyncs(db)).length, 0);
});

test("6) the two closing statements stay reserved: finishCronRun + releaseLock always fit, exactly CLOSING_RESERVE=2", async () => {
  const raw = { prepare: () => ({ bind() { return this; }, run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }), first: async () => null }), batch: async () => [] };
  const b = withQueryBudget(raw, 10, { reserve: CLOSING_RESERVE });
  for (let i = 0; i < 8; i++) await b.prepare("x").bind().run();
  assert.equal(b.remaining(), 0);
  await assert.rejects(() => b.prepare("x").bind().run(), (e) => e instanceof D1BudgetError);
  b.openReserve();
  await b.prepare("finish").bind().run(); await b.prepare("release").bind().run();
  await assert.rejects(() => b.prepare("x").bind().run(), (e) => e instanceof D1BudgetError, "nothing beyond the reserve");
  assert.equal(CLOSING_RESERVE, 2);
  assert.equal(b.used(), 10);
});

test("7) the Cron lock is released and the run is finished even when a step fails with a D1 budget error or a provider error", async () => {
  for (const mode of ["d1", "provider"]) {
    const { db, api, env } = await setup();
    let armed = mode === "d1";
    if (mode === "provider") api.failAll = { status: 500, errors: { server: "boom" } };
    const wrapped = { prepare: (sql) => {
      if (armed && sql.includes("UPDATE api_quota_daily")) { armed = false; const rej = () => Promise.reject(new D1BudgetError(43, 43)); const st = { bind: () => st, run: rej, all: rej, first: rej, raw: rej }; return st; }
      return db.prepare(sql);
    }, batch: (x) => db.batch(x) };
    const rep = await runTick(env, wrapped, { fetchImpl: api.fetchImpl, now: minutes(0) });
    const run = await lastRun(db);
    assert.ok(run.finished_at, `${mode}: cron run finished`);
    assert.ok(await lockReleased(db), `${mode}: lock released`);
    assert.ok(rep.d1_queries <= 45, `${mode}: d1 ${rep.d1_queries}`);
    // and a following tick is not blocked by a stale lock
    const again = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(6) });
    assert.notEqual(again.skipped, "locked");
  }
});

test("8) provider_rate_limited, provider_error and plan errors are told apart (code, class, circuit breaker)", async () => {
  const cases = [
    { name: "HTTP 429", spec: { status: 429, errors: { rateLimit: "Too many requests. You have reached the limit." }, headers: { "retry-after": "60" } }, code: "provider_rate_limited", cls: "rate_limit", trips: true },
    { name: "HTTP 200 + errors.rateLimit", spec: { status: 200, errors: { rateLimit: "Too many requests" } }, code: "provider_rate_limited", cls: "rate_limit", trips: true },
    { name: "HTTP 200 + errors.requests (daily cap)", spec: { status: 200, errors: { requests: "You have reached the request limit for the day" } }, code: "provider_rate_limited", cls: "rate_limit", trips: true },
    { name: "plan error", spec: { status: 200, errors: { plan: "Free plans do not have access to this season" } }, code: "provider_error", cls: "plan", trips: false },
    { name: "auth error", spec: { status: 200, errors: { token: "Error/Missing application key" } }, code: "provider_error", cls: "auth", trips: false },
    { name: "HTTP 500", spec: { status: 500, errors: { server: "internal" } }, code: "provider_error", cls: "other", trips: false },
  ];
  for (const c of cases) {
    const { db, api, env } = await setup();
    api.failAll = c.spec;
    const rep = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
    const e = rep.errors.find((x) => x.step === "sync") ?? rep.errors.find((x) => x.code === c.code);
    assert.ok(e, c.name);
    assert.equal(e.code, c.code, c.name);
    assert.equal(e.provider?.error_class, c.cls, c.name);
    assert.equal(!!rep.providerRateLimit, c.trips, `${c.name}: circuit breaker`);
    if (c.trips) { assert.equal(rep.providerRateLimit.provider.error_class, "rate_limit"); assert.equal(api.count("/fixtures?"), 1, "one request, then the breaker stops further calls"); }
    else { assert.notEqual(rep.steps.sync.stoppedBy, "provider_rate_limited", `${c.name}: not treated as a rate limit`); assert.ok(api.count("/fixtures?") >= 1, `${c.name}: the request was attempted`); }
  }
  // classification is a pure function too
  const res = (status) => ({ status });
  assert.equal(classifyProviderFailure(res(200), { errors: { plan: "x", rateLimit: "y" } }), "rate_limit", "rate limit wins when both are present");
  assert.equal(classifyProviderFailure(res(403), { errors: {} }), "auth");
  assert.equal(classifyProviderFailure(res(502), { errors: ["bad"] }), "other");
  assert.ok(isProviderRateLimited(new HttpError(429, "provider_rate_limited", "x")) && !isProviderRateLimited(new HttpError(502, "provider_error", "x")));
});

test("9) API limits are NOT raised; with the failure backoff a failing sync no longer burns its budget every 5 minutes", async () => {
  assert.deepEqual(LIMITS, { auto: 80, total: 90 });
  assert.deepEqual(TASK_BUDGET, { sync: 12, lineups: 30, analysis: 22, results: 10, stats: 6 });
  assert.equal(Object.values(TASK_BUDGET).reduce((a, b) => a + b, 0), 80);
  const { db, api, env } = await setup();
  api.failAll = { status: 200, errors: { plan: "Free plans do not have access to this season" } };
  const t0 = Date.now();
  for (let i = 0; i < 25; i++) await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(i * 5, t0) });
  const st = await quotaStatus(db);
  // 2 competitions, plan error => each is tried ONCE and then parked for 24 h (before the backoff: 11 requests in 25 ticks).
  assert.equal(api.count("/fixtures?"), 2, "failed provider calls are tried once per competition, then parked");
  assert.ok(st.by_task.sync <= 12 && st.auto_used <= 80 && st.total_used <= 90);
});

test("10) other scheduler behaviour is unchanged: non-provider errors keep the plain shape, a healthy tick has no errors and no provider block", async () => {
  const { db, api, env } = await setup();
  const ok = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.providerRateLimit, undefined);
  assert.equal(ok.errors_dropped, 0);
  // The D1 budget (remaining() >= 24 before each competition) lets ONE competition through per tick; the other follows next tick.
  assert.equal(ok.steps.sync.synced.length, 1);
  const next = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(5) });
  assert.equal(next.steps.sync.synced.length, 1);
  assert.equal(Object.keys(await repo.lastSyncs(db)).length, 2, "both competitions are synced after two ticks");
  // network failure (no HTTP response at all): code provider_unreachable, no diagnostics block invented
  const { db: db2, env: env2 } = await setup();
  const rep = await runTick(env2, db2, { fetchImpl: async () => { throw new TypeError(`connect failed for key ${KEY}`); }, now: minutes(0) });
  const e = syncErrors(rep)[0];
  assert.equal(e.code, "provider_unreachable");
  assert.ok(!("provider" in e));
  assert.ok(!JSON.stringify(rep).includes(KEY));
  assert.equal(MAX_REPORT_ERRORS, 25);
});

test("11) diagnostics stay out of every public endpoint (only the admin overview carries the Cron report)", async () => {
  const { handle } = await import("../src/api.js");
  const { db, api, env } = await setup();
  env.ALLOWED_ORIGINS = "https://aliablooei.github.io";
  api.failAll = { status: 200, errors: { plan: "Free plans do not have access to this season" } };
  await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
  for (const path of ["/health", "/api/status", "/api/matches", "/api/signals", "/api/value-bets", "/api/performance", "/api/competitions"]) {
    const res = await handle(new Request(`https://api.test${path}`, { headers: { "CF-Connecting-IP": "6.6.6.6" } }), env, {}, { fetchImpl: api.fetchImpl });
    const text = await res.text();
    assert.ok(!/error_class|Free plans do not have access|retry_after_sec|details_json/.test(text), `${path} must not expose provider diagnostics`);
  }
  const anon = await handle(new Request("https://api.test/admin/overview", { headers: { "CF-Connecting-IP": "6.6.6.7" } }), env, {}, {});
  assert.equal(anon.status, 401, "the Cron report is admin-only");
});
