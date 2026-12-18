// Quota: sync budget 16, manual requests do not use task budgets, atomic task reservation with rollback, scheduler behaviour.
// Synthetic fake API + in-memory D1 shim only. No real network, D1 or API-Football.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi } from "./helpers/fakeApi.js";
import * as repo from "../src/db/repo.js";
import { reserveQuota, reserveQuotaDetailed, quotaStatus, LIMITS, TASK_BUDGET } from "../src/lib/quota.js";
import { providerGet } from "../src/lib/provider.js";
import { syncLeagues, resolveDefaultCompetitions, TARGET_COMPETITIONS, SYNC_INTERVAL_HOURS } from "../src/jobs/sync.js";
import { runTick } from "../src/jobs/scheduler.js";

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
const DAY = "2026-02-02";
const granted = (rs) => rs.filter((r) => (r.granted ?? r) === true).length;

test("1) budgets: sync = 16 (8 competitions x 24h/12h), the others unchanged except stats, sum stays 80 = auto cap", () => {
  assert.equal(TASK_BUDGET.sync, 16);
  assert.equal(TARGET_COMPETITIONS.length * (24 / SYNC_INTERVAL_HOURS), 16, "the nominal sync need is exactly the new budget");
  assert.deepEqual(TASK_BUDGET, { sync: 16, lineups: 30, analysis: 22, results: 10, stats: 2 });
  assert.equal(sum(TASK_BUDGET), 80); assert.equal(sum(TASK_BUDGET), LIMITS.auto);
  assert.deepEqual(LIMITS, { auto: 80, total: 90 });
});

test("2) the hard cap of 80 automatic requests holds, with and without tasks; the reason says which limit refused", async () => {
  const db = createD1();
  const plan = Object.entries(TASK_BUDGET).flatMap(([t, n]) => Array(n).fill(t));
  for (const t of plan) assert.equal((await reserveQuotaDetailed(db, { kind: "auto", task: t, day: DAY })).granted, true);
  const s = await quotaStatus(db, DAY);
  assert.equal(s.auto_used, 80); assert.deepEqual(s.by_task, TASK_BUDGET);
  assert.deepEqual(await reserveQuotaDetailed(db, { kind: "auto", day: DAY }), { granted: false, reason: "quota" }, "no task: only the hard cap speaks");
  assert.deepEqual(await reserveQuotaDetailed(db, { kind: "auto", task: "sync", day: DAY }), { granted: false, reason: "task_budget" });
  const db2 = createD1();
  const r = await Promise.all(Array.from({ length: 200 }, () => reserveQuota(db2, { kind: "auto", day: DAY })));
  assert.equal(granted(r), 80); assert.equal((await quotaStatus(db2, DAY)).auto_used, 80);
});

test("3) the hard cap of 90 total requests holds (manual + automatic)", async () => {
  const db = createD1();
  for (let i = 0; i < 25; i++) assert.ok(await reserveQuota(db, { kind: "manual", day: DAY }));
  const r = await Promise.all(Array.from({ length: 200 }, (_, i) => reserveQuota(db, { kind: i % 3 ? "auto" : "manual", day: DAY })));
  const s = await quotaStatus(db, DAY);
  assert.equal(s.total_used, 90); assert.ok(s.auto_used <= 80); assert.equal(s.auto_used + s.manual_used, 90);
  assert.equal(granted(r), 65);
});

test("4) a MANUAL request counts in manual/total but never uses an automatic task budget", async () => {
  const db = createD1();
  for (let i = 0; i < 30; i++) assert.ok(await reserveQuota(db, { kind: "manual", task: "sync", day: DAY }));
  let s = await quotaStatus(db, DAY);
  assert.equal(s.manual_used, 30); assert.equal(s.total_used, 30); assert.equal(s.auto_used, 0);
  assert.deepEqual(s.by_task, {}, "no task counter was touched");
  const auto = await Promise.all(Array.from({ length: 30 }, () => reserveQuota(db, { kind: "auto", task: "sync", day: DAY })));
  assert.equal(granted(auto), 16, "the full automatic sync budget is still available after 30 manual sync requests");
});

test("4b) manual sync-leagues through the provider leaves the automatic sync budget untouched", async () => {
  const db = createD1(), api = makeFakeApi({});
  await syncLeagues({ DB: db, API_FOOTBALL_KEY: "k" }, db, {}, { kind: "manual", fetchImpl: api.fetchImpl });
  const s = await quotaStatus(db);
  assert.equal(s.manual_used, 1); assert.equal(s.auto_used, 0); assert.equal(s.by_task.sync ?? 0, 0);
});

test("5) an AUTOMATIC request uses the budget of its task (and only that task)", async () => {
  const db = createD1();
  await reserveQuota(db, { kind: "auto", task: "lineups", day: DAY }); await reserveQuota(db, { kind: "auto", task: "lineups", day: DAY }); await reserveQuota(db, { kind: "auto", task: "results", day: DAY });
  const s = await quotaStatus(db, DAY);
  assert.deepEqual(s.by_task, { lineups: 2, results: 1 }); assert.equal(s.auto_used, 3); assert.equal(s.manual_used, 0);
});

test("6) concurrent requests can NEVER exceed a task budget (atomic conditional reservation)", async () => {
  for (const [task, cap] of [["sync", 16], ["stats", 2], ["results", 10]]) {
    const db = createD1();
    const r = await Promise.all(Array.from({ length: 150 }, () => reserveQuotaDetailed(db, { kind: "auto", task, day: DAY })));
    assert.equal(granted(r), cap, task);
    assert.equal(r.filter((x) => x.reason === "task_budget").length, 150 - cap);
    const s = await quotaStatus(db, DAY);
    assert.equal(s.by_task[task], cap); assert.equal(s.auto_used, cap);
  }
  // all tasks at once, 400 concurrent requests: every task <= its cap and the counters agree with what was granted
  const db = createD1(), tasks = Object.keys(TASK_BUDGET);
  const r = await Promise.all(Array.from({ length: 400 }, (_, i) => reserveQuotaDetailed(db, { kind: "auto", task: tasks[i % tasks.length], day: DAY }).then((x) => ({ ...x, task: tasks[i % tasks.length] }))));
  const s = await quotaStatus(db, DAY);
  for (const t of tasks) { assert.ok((s.by_task[t] ?? 0) <= TASK_BUDGET[t], t); assert.equal(s.by_task[t] ?? 0, r.filter((x) => x.granted && x.task === t).length, `${t}: counter == granted`); }
  assert.equal(s.auto_used, granted(r)); assert.ok(s.auto_used <= 80);
});

test("7) when the overall quota refuses, the task counter does not keep a phantom unit (rollback)", async () => {
  // (a) auto cap reached
  let db = createD1();
  for (let i = 0; i < 80; i++) await reserveQuota(db, { kind: "auto", day: DAY });             // untracked: only the hard cap
  const a = await Promise.all(Array.from({ length: 20 }, () => reserveQuotaDetailed(db, { kind: "auto", task: "lineups", day: DAY })));
  assert.ok(a.every((x) => !x.granted && x.reason === "quota"));
  assert.equal((await quotaStatus(db, DAY)).by_task.lineups ?? 0, 0, "no phantom usage after refusals");
  // (b) total cap reached by manual requests
  db = createD1();
  for (let i = 0; i < 90; i++) await reserveQuota(db, { kind: "manual", day: DAY });
  const b = await reserveQuotaDetailed(db, { kind: "auto", task: "analysis", day: DAY });
  assert.deepEqual(b, { granted: false, reason: "quota" });
  assert.equal((await quotaStatus(db, DAY)).by_task.analysis ?? 0, 0);
  // (c) global room for only 2 more while 30 concurrent task requests race: the counter equals what was really granted
  db = createD1();
  for (let i = 0; i < 78; i++) await reserveQuota(db, { kind: "auto", day: DAY });
  const c = await Promise.all(Array.from({ length: 30 }, () => reserveQuotaDetailed(db, { kind: "auto", task: "analysis", day: DAY })));
  const s = await quotaStatus(db, DAY);
  assert.equal(granted(c), 2); assert.equal(s.by_task.analysis, 2, "granted units only"); assert.equal(s.auto_used, 80);
  // (d) the compensation statement itself runs (a refused request after a task unit was taken)
  const seen = []; const spy = { prepare: (sql) => { seen.push(sql); return db.prepare(sql); }, batch: (x) => db.batch(x) };
  await reserveQuotaDetailed(spy, { kind: "auto", task: "analysis", day: DAY });
  assert.ok(seen.some((q) => /SET used=used-1/.test(q)), "the task unit taken first is given back by an explicit compensation statement");
  assert.equal((await quotaStatus(db, DAY)).by_task.analysis, 2, "and the counter is back to the granted units");
});

test("8) provider: refusal reasons map to task_budget_exhausted vs quota_exhausted, and neither sends a network request", async () => {
  const api = makeFakeApi({}), env = { API_FOOTBALL_KEY: "k" };
  let db = createD1();
  for (let i = 0; i < 16; i++) await reserveQuota(db, { kind: "auto", task: "sync" });
  await assert.rejects(providerGet(env, db, "/fixtures", { league: 39, season: 2026 }, { kind: "auto", task: "sync", fetchImpl: api.fetchImpl }), (e) => e.code === "task_budget_exhausted");
  const s = await quotaStatus(db);
  assert.equal(s.by_task.sync, 16); assert.equal(s.auto_used, 16);
  db = createD1();
  for (let i = 0; i < 90; i++) await reserveQuota(db, { kind: "manual" });
  await assert.rejects(providerGet(env, db, "/leagues", {}, { kind: "auto", task: "sync", fetchImpl: api.fetchImpl }), (e) => e.code === "quota_exhausted");
  assert.equal(api.calls.length, 0, "no network call in either case");
  // a manual call with task=sync is not blocked by an exhausted automatic sync budget
  db = createD1();
  for (let i = 0; i < 16; i++) await reserveQuota(db, { kind: "auto", task: "sync" });
  const r = await providerGet(env, db, "/leagues", {}, { kind: "manual", task: "sync", fetchImpl: api.fetchImpl });
  assert.ok(r.body); assert.equal(api.calls.length, 1);
});

async function eightCompetitions() {
  const mk = (id, name, country) => ({ league: { id, name, type: "League" }, country: { name: country }, seasons: [{ year: 2026, current: true }] });
  const leagues = [mk(39, "Premier League", "England"), mk(140, "La Liga", "Spain"), mk(78, "Bundesliga", "Germany"), mk(135, "Serie A", "Italy"), mk(61, "Ligue 1", "France"),
    mk(290, "Persian Gulf Pro League", "Iran"), mk(2, "UEFA Champions League", "World"), mk(3, "UEFA Europa League", "World")];
  const db = createD1(), api = makeFakeApi({ leagues });
  const env = { DB: db, API_FOOTBALL_KEY: "KEY-TEST-0001-zzzz", EPICORE_ADMIN_TOKEN: "adm-token-secret-9999" };
  await syncLeagues(env, db, {}, { kind: "manual", fetchImpl: api.fetchImpl });
  const r = await resolveDefaultCompetitions(db);
  api.calls.length = 0;
  return { db, api, env, matched: r.matched.length };
}

test("9) scheduler: all 8 active competitions are synced on schedule within the 16-request budget, and are not asked again within 12 h", async () => {
  const { db, api, env, matched } = await eightCompetitions();
  assert.equal(matched, 8);
  const t0 = Date.now(); let tasksBudgetErrors = 0;
  for (let i = 0; i < 20; i++) { const r = await runTick(env, db, { fetchImpl: api.fetchImpl, now: new Date(t0 + i * 5 * 60000).toISOString() }); if (r.steps.sync.stoppedBy === "task_budget_exhausted") tasksBudgetErrors++; }
  const fx = api.calls.filter((c) => c.startsWith("/fixtures?league")).length;
  assert.equal(fx, 8, "one request per competition");
  assert.equal(Object.keys(await repo.lastSyncs(db)).length, 8, "all 8 competitions synced");
  assert.equal(tasksBudgetErrors, 0);
  // second window, 12 h later: the cache (real clock) expired and every last_sync is 13 h old -> the second round also fits (8 + 8 = 16)
  await db.prepare("DELETE FROM api_cache").run();
  await db.prepare("UPDATE system_settings SET setting_value=? WHERE setting_key LIKE 'last_sync:%'").bind(new Date(t0 - 13 * 3600e3).toISOString()).run();
  for (let i = 0; i < 20; i++) await runTick(env, db, { fetchImpl: api.fetchImpl, now: new Date(t0 + i * 5 * 60000).toISOString() });
  assert.equal(api.calls.filter((c) => c.startsWith("/fixtures?league")).length, 16);
  const s = await quotaStatus(db);
  assert.equal(s.by_task.sync, 16); assert.equal(s.auto_used, 16);
  assert.equal(s.manual_used, 1, "only the manual sync-leagues request");
});

test("10) scheduler: an exhausted task budget costs NO API request and NO extra quota, is not recorded as a provider error and writes no backoff", async () => {
  const { db, api, env } = await eightCompetitions();
  for (let i = 0; i < 16; i++) await reserveQuota(db, { kind: "auto", task: "sync" });
  const before = await quotaStatus(db);
  const t0 = Date.now(); let last;
  for (let i = 0; i < 10; i++) last = await runTick(env, db, { fetchImpl: api.fetchImpl, now: new Date(t0 + i * 5 * 60000).toISOString() });
  const after = await quotaStatus(db);
  assert.equal(api.calls.filter((c) => c.startsWith("/fixtures?league")).length, 0, "no sync request while the budget is exhausted");
  assert.equal(after.auto_used - before.auto_used, 0); assert.equal(after.total_used, before.total_used); assert.equal(after.by_task.sync, 16);
  assert.equal(last.steps.sync.stoppedBy, "task_budget_exhausted");
  assert.deepEqual(last.errors, [], "not an ordinary provider error");
  assert.deepEqual(await repo.syncBackoffs(db), {}, "no backoff is written for a budget refusal");
  assert.ok(last.d1_queries <= 45, `D1 budget respected: ${last.d1_queries}`);
});

test("11) Backoff for real provider failures still works with the new budget (one failure => parked, not retried)", async () => {
  const { db, api, env } = await eightCompetitions();
  const real = api.fetchImpl;
  const f = async (url, init) => { const u = new URL(url); if (u.pathname === "/fixtures" && u.searchParams.get("league") === "39") { api.calls.push(u.pathname + u.search); return new Response(JSON.stringify({ errors: { server: "boom" }, response: [] }), { status: 500 }); } return real(url, init); };
  const t0 = Date.now();
  for (let i = 0; i < 6; i++) await runTick(env, db, { fetchImpl: f, now: new Date(t0 + i * 5 * 60000).toISOString() });
  assert.equal(api.calls.filter((c) => c.startsWith("/fixtures?league=39")).length, 2, "league 39: asked at +0 and +10 min (10-minute backoff), never on the 5-minute ticks in between");
  const bo = await repo.syncBackoffs(db);
  assert.equal(Object.values(bo)[0].class, "transient");
  const s = await quotaStatus(db);
  assert.ok(s.by_task.sync <= 16);
});

test("12) no migration needed: only the application code changed (same tables, no new SQL files)", () => {
  const migs = fs.readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
  assert.deepEqual(migs, ["0100_epicore_v2_additive_tables.sql", "0101_epicore_v2_stats_attempts.sql"]);
});
