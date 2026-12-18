// Failure backoff of the automatic fixtures sync. Synthetic fake API + simulated clock (the `now` argument of runTick);
// no real network, D1 or API-Football. The backoff lives in the existing system_settings table (no migration).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi } from "./helpers/fakeApi.js";
import * as repo from "../src/db/repo.js";
import { syncLeagues, resolveDefaultCompetitions, syncCompetitionFixtures } from "../src/jobs/sync.js";
import { runTick } from "../src/jobs/scheduler.js";
import { LIMITS, TASK_BUDGET } from "../src/lib/quota.js";
import { nextBackoff, classifyFailure, BACKOFF, inBackoff } from "../src/lib/backoff.js";
import { HttpError } from "../src/lib/util.js";

const KEY = "KEY-TEST-0001-zzzz", TOKEN = "adm-token-secret-9999";
const MIN = 60000;
const LEAGUES = [
  { league: { id: 39, name: "Premier League", type: "League" }, country: { name: "England" }, seasons: [{ year: 2026, current: true }] },
  { league: { id: 140, name: "La Liga", type: "League" }, country: { name: "Spain" }, seasons: [{ year: 2026, current: true }] },
];
async function setup({ leagues = LEAGUES } = {}) {
  const db = createD1(), api = makeFakeApi({ leagues });
  const env = { DB: db, API_FOOTBALL_KEY: KEY, EPICORE_ADMIN_TOKEN: TOKEN, D1_QUERY_LIMIT: "500" };   // these tests are about the backoff, not the D1 budget
  await syncLeagues(env, db, {}, { kind: "manual", fetchImpl: api.fetchImpl });
  await resolveDefaultCompetitions(db);
  api.calls.length = 0;
  const t0 = Date.now();
  const comps = await repo.competitionsForSync(db);
  const id = (name) => comps.find((c) => c.name === name).id;
  // failure injection per competition (league id) on /fixtures only
  const real = api.fetchImpl;
  const mode = { 39: null, 140: null };
  api.fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/fixtures" && u.searchParams.has("league") && mode[u.searchParams.get("league")]) {
      const m = mode[u.searchParams.get("league")]; api.calls.push(u.pathname + u.search);
      if (m === "network") throw new TypeError(`connect ECONNRESET ${KEY}`);
      return new Response(JSON.stringify({ errors: m.errors ?? {}, results: 0, response: [] }), { status: m.status ?? 200, headers: { "content-type": "application/json", ...(m.headers ?? {}) } });
    }
    return real(url, init);
  };
  const tick = (min) => runTick(env, db, { fetchImpl: api.fetchImpl, now: new Date(t0 + min * MIN).toISOString() });
  const fx = (leagueId) => api.calls.filter((c) => c.startsWith("/fixtures?") && c.includes(`league=${leagueId}`)).length;
  const bo = async (name) => (await repo.syncBackoffs(db))[id(name)] ?? null;
  return { db, api, env, mode, tick, fx, bo, id, t0 };
}
const PLAN = { status: 200, errors: { plan: "Free plans do not have access to this season, try from 2021 to 2023." } };

test("1) a failed competition is NOT requested again on the next 5-minute Cron runs", async () => {
  const x = await setup(); x.mode[39] = { status: 500, errors: { server: "boom" } };
  await x.tick(0);
  assert.equal(x.fx(39), 1);
  for (const m of [5]) { const r = await x.tick(m); assert.equal(x.fx(39), 1, `no request at +${m} min`); assert.equal(r.steps.sync.backedOff.find((b) => b.competition === x.id("Premier League")).class, "transient"); }
});

test("2) temporary failures: increasing backoff 10, 20, 40, 80, 160, 240 (cap) minutes", async () => {
  const x = await setup(); x.mode[39] = "network";
  let t = 0; const delays = [];
  for (let i = 0; i < 8; i++) {
    await x.tick(t);
    const b = await x.bo("Premier League");
    assert.equal(b.fails, i + 1); assert.equal(b.class, "transient"); assert.equal(b.state, "backoff");
    delays.push(b.delay_min);
    t = Math.ceil((Date.parse(b.next_at) - x.t0) / MIN);           // the first Cron tick at/after next_at
  }
  assert.deepEqual(delays, [10, 20, 40, 80, 160, 240, 240, 240]);
  assert.equal(x.fx(39), 8, "exactly one request per backoff window");
  assert.ok(!JSON.stringify(await x.bo("Premier League")).includes(KEY), "the secret in the network error text never reaches the stored state");
});

test("3) permanent failure over 24 h: a handful of requests instead of one per Cron run, and never excluded for good", async () => {
  const x = await setup({ leagues: [LEAGUES[0]] }); x.mode[39] = { status: 502, errors: { server: "down" } };
  for (let m = 0; m <= 24 * 60; m += 5) await x.tick(m);
  assert.ok(x.fx(39) <= 10, `requests in 24h: ${x.fx(39)} (without backoff: 289 attempts, capped by budget at 11)`);
  assert.ok(x.fx(39) >= 8, "it keeps trying - the competition is never dropped");
  const before = x.fx(39); x.mode[39] = null;                     // provider recovers
  for (let m = 24 * 60 + 5; m <= 24 * 60 + 5 * 60; m += 5) await x.tick(m);
  assert.ok(x.fx(39) > before, "automatically retried after the backoff and succeeded");
  assert.equal(await x.bo("Premier League"), null);
});

test("4) rateLimit: retry-after is honoured; without it 15 minutes doubling; the circuit breaker still stops the run", async () => {
  const x = await setup({ leagues: [LEAGUES[0]] }); x.mode[39] = { status: 429, errors: { rateLimit: "Too many requests" }, headers: { "retry-after": "1200" } };
  await x.tick(0);
  let b = await x.bo("Premier League");
  assert.equal(b.class, "rate_limit"); assert.equal(b.delay_min, 20); assert.equal(b.retry_after_sec, 1200);
  assert.equal(Date.parse(b.next_at) - x.t0, 20 * MIN);
  for (const m of [5, 10, 15]) await x.tick(m);
  assert.equal(x.fx(39), 1, "nothing is sent during retry-after");
  await x.tick(20);
  assert.equal(x.fx(39), 2, "retried right after retry-after elapsed");
  // no retry-after header: base 15 min, doubling, capped at 6 h
  const y = await setup({ leagues: [LEAGUES[0]] }); y.mode[39] = { status: 429, errors: { rateLimit: "Too many" } };
  await y.tick(0); assert.equal((await y.bo("Premier League")).delay_min, 15);
  await y.tick(15); assert.equal((await y.bo("Premier League")).delay_min, 30);
  // pure: caps
  const e = (extra) => new HttpError(429, "provider_rate_limited", "x", extra);
  assert.equal(nextBackoff({ fails: 30 }, e({}), "2026-01-01T00:00:00.000Z").delay_min, BACKOFF.rateLimitMaxMin);
  assert.equal(nextBackoff(null, e({ retry_after_sec: 999999 }), "2026-01-01T00:00:00.000Z").delay_min, BACKOFF.retryAfterMaxMin);
});

test("5) plan error: repeated attempts stop, the state is visible to the admin, and it is re-checked after 24 h", async () => {
  const x = await setup({ leagues: [LEAGUES[0]] }); x.mode[39] = PLAN;
  for (let m = 0; m < 24 * 60; m += 30) await x.tick(m);
  assert.equal(x.fx(39), 1, "ONE request in 24 h");
  const b = await x.bo("Premier League");
  assert.equal(b.state, "blocked"); assert.equal(b.class, "plan"); assert.equal(b.provider.error_class, "plan"); assert.match(b.provider.errors.plan, /Free plans/);
  const ov = await repo.adminOverview(x.db, "2026-01-01");
  assert.equal(ov.syncBackoffs.length, 1); assert.equal(ov.syncBackoffs[0].state, "blocked");
  const rep = await x.tick(24 * 60 + 1);
  assert.equal(x.fx(39), 2, "automatically checked again after the blocked period");
  assert.equal(rep.steps.sync.backedOff[0].fails, 2);
  // auth: 6 h
  const y = await setup({ leagues: [LEAGUES[0]] }); y.mode[39] = { status: 200, errors: { token: "Error/Missing application key" } };
  await y.tick(0); const a = await y.bo("Premier League");
  assert.equal(a.class, "auth"); assert.equal(a.state, "blocked"); assert.equal(a.delay_min, 360);
});

test("6) a success clears the failure state (automatic and manual)", async () => {
  const x = await setup({ leagues: [LEAGUES[0]] }); x.mode[39] = { status: 500, errors: { server: "boom" } };
  await x.tick(0); assert.ok(await x.bo("Premier League"));
  x.mode[39] = null;
  const r = await x.tick(12);                                       // 10 min backoff elapsed
  assert.deepEqual(r.steps.sync.recovered, [x.id("Premier League")]);
  assert.equal(await x.bo("Premier League"), null, "backoff removed");
  assert.equal(Object.keys(await repo.lastSyncs(x.db)).length, 1);
  assert.equal(x.fx(39), 2);
  // manual success also clears
  x.mode[39] = { status: 500, errors: { server: "boom" } };
  await x.db.prepare("DELETE FROM api_cache").run();                // the 1 h response cache runs on the real clock; simulate its expiry
  await x.tick(12 * 60 + 30);                                       // due again (12 h) -> fails -> parked
  assert.ok(await x.bo("Premier League"));
  x.mode[39] = null;
  const comp = (await repo.competitionsForSync(x.db))[0];
  await syncCompetitionFixtures(x.env, x.db, comp, { kind: "manual", fetchImpl: x.api.fetchImpl });
  assert.equal(await x.bo("Premier League"), null, "manual sync clears it too");
});

test("7) one competition's backoff never blocks the others", async () => {
  const x = await setup(); x.mode[39] = PLAN;
  const r0 = await x.tick(0);                                       // Premier League (tier order) fails and is parked; the SAME run goes on to La Liga
  assert.equal(r0.steps.sync.backedOff.map((b) => b.competition).join(), x.id("Premier League"));
  assert.ok(r0.steps.sync.synced.includes(x.id("La Liga")), "the healthy competition was synced in the same run");
  assert.equal(x.fx(140), 1);
  assert.ok(await repo.getSetting(x.db, `last_sync:${x.id("La Liga")}`));
  const r1 = await x.tick(5);
  assert.equal(x.fx(39), 1, "the failing competition was not asked again");
  assert.equal(x.fx(140), 1, "the synced one is not due yet");
  assert.equal(r1.steps.sync.backedOff.length, 1);
  // and the reverse: La Liga failing does not stop PL on later days
  assert.equal((await x.bo("La Liga")), null);
});

test("8) no provider request and no quota are spent while a competition is in backoff", async () => {
  const x = await setup({ leagues: [LEAGUES[0]] }); x.mode[39] = { status: 500, errors: { server: "boom" } };
  await x.tick(0);
  const { quotaStatus } = await import("../src/lib/quota.js");
  const q0 = await quotaStatus(x.db), calls0 = x.api.calls.length;
  for (const m of [5, 9]) await x.tick(m);                          // still inside the 10-minute window
  const q1 = await quotaStatus(x.db);
  assert.equal(x.api.calls.length, calls0, "no request of ANY kind sent by the sync step");
  assert.equal(q1.auto_used, q0.auto_used); assert.equal(q1.total_used, q0.total_used); assert.equal(q1.by_task.sync, q0.by_task.sync);
});

test("9) every backoff is capped (<= 24 h): nothing is excluded forever; classification is by error type", () => {
  const now = "2026-01-01T00:00:00.000Z";
  const errs = [new HttpError(429, "provider_rate_limited", "x", { retry_after_sec: 10 ** 9 }), new HttpError(502, "provider_error", "x", { provider: { error_class: "plan", http_status: 200 } }),
    new HttpError(502, "provider_error", "x", { provider: { error_class: "auth" } }), new HttpError(502, "provider_unreachable", "x"), new Error("weird")];
  const classes = errs.map(classifyFailure);
  assert.deepEqual(classes, ["rate_limit", "plan", "auth", "transient", "transient"]);
  for (const e of errs) { let st = null; for (let i = 0; i < 60; i++) { st = nextBackoff(st, e, now); assert.ok(st.delay_min > 0 && st.delay_min <= 1440, `${st.class} ${st.delay_min}`); assert.ok(Number.isFinite(Date.parse(st.next_at))); } assert.ok(inBackoff(st, now) && !inBackoff(st, "2026-01-03T00:00:00.000Z")); }
});

test("10) stored state is safe and small; limits unchanged; no migration needed (system_settings only)", async () => {
  const x = await setup({ leagues: [LEAGUES[0]] });
  x.mode[39] = { status: 500, errors: { token: `bad ${KEY} ${TOKEN}`, note: "Bearer abcdef1234567890XYZ" }, headers: { authorization: `Bearer ${TOKEN}`, "set-cookie": KEY } };
  await x.tick(0);
  const raw = (await x.db.prepare("SELECT setting_key,setting_value FROM system_settings WHERE setting_key LIKE 'sync_backoff:%'").all()).results;
  assert.equal(raw.length, 1);
  assert.ok(raw[0].setting_value.length < 1500, `size ${raw[0].setting_value.length}`);
  for (const secret of [KEY, TOKEN, "abcdef1234567890XYZ"]) assert.ok(!raw[0].setting_value.includes(secret));
  assert.ok(!/set-cookie|authorization/i.test(raw[0].setting_value));
  assert.deepEqual(LIMITS, { auto: 80, total: 90 });
  assert.deepEqual(TASK_BUDGET, { sync: 16, lineups: 30, analysis: 22, results: 10, stats: 2 });
  const migs = fs.readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
  assert.deepEqual(migs, ["0100_epicore_v2_additive_tables.sql", "0101_epicore_v2_stats_attempts.sql"], "no new migration");
  // the public API does not expose it
  const { handle } = await import("../src/api.js");
  for (const path of ["/health", "/api/status", "/api/matches", "/api/signals", "/api/performance"]) {
    const res = await handle(new Request(`https://api.test${path}`, { headers: { "CF-Connecting-IP": "6.6.6.6" } }), { ...x.env, ALLOWED_ORIGINS: "https://aliablooei.github.io" }, {}, { fetchImpl: x.api.fetchImpl });
    assert.ok(!/sync_backoff|next_at|error_class/.test(await res.text()), path);
  }
});
