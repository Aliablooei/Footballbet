import test from "node:test";
import assert from "node:assert/strict";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi, fx, lineupFor, oddsFor, historyFixtures } from "./helpers/fakeApi.js";
import * as repo from "../src/db/repo.js";
import { syncLeagues, resolveDefaultCompetitions, syncCompetitionFixtures, TARGET_COMPETITIONS } from "../src/jobs/sync.js";
import { runTick } from "../src/jobs/scheduler.js";
import { analyzeOne } from "../src/jobs/analysis.js";
import { scanLineups } from "../src/jobs/lineups.js";
import { quotaStatus } from "../src/lib/quota.js";

const TEAMS = [1, 2, 3, 4, 5, 6];
const STR = { 1: 1.7, 2: 1.2, 3: 1.0, 4: 0.9, 5: 0.75, 6: 0.55 };
const minutes = (m, base = Date.now()) => new Date(base + m * 60000).toISOString();
const q = async (db, sql, ...b) => (await db.prepare(sql).bind(...b).all()).results;
const n = async (db, sql, ...b) => Object.values((await db.prepare(sql).bind(...b).first()))[0];

async function setup({ upcoming = [{ id: 9001, home: 1, away: 6, in: 50 }] } = {}) {
  const db = createD1(), api = makeFakeApi();
  const env = { DB: db, API_FOOTBALL_KEY: "KEY-TEST-0001", EPICORE_ADMIN_TOKEN: "adm-token" };
  api.fixtures = [...historyFixtures({ teams: TEAMS, str: STR, rounds: 2, daysBack: 90 }), ...upcoming.map((u) => fx({ id: u.id, date: minutes(u.in), home: u.home, away: u.away }))];
  await syncLeagues(env, db, { country: "England" }, { kind: "manual", fetchImpl: api.fetchImpl });
  const r = await resolveDefaultCompetitions(db);
  assert.ok(r.matched.some((m) => m.label === "Premier League"));
  assert.ok(r.unmatched.includes("La Liga"), "targets not returned by the provider are reported, not invented");
  const comp = (await repo.competitionsForSync(db))[0];
  assert.equal(comp.season, 2026);
  await syncCompetitionFixtures(env, db, comp, { kind: "manual", fetchImpl: api.fetchImpl });
  return { db, api, env, comp };
}

test("end-to-end: no analysis before official lineups; exactly one analysis after; idempotent; D1 and quota budgets respected", async () => {
  const { db, api, env } = await setup();
  const t0 = Date.now();
  assert.equal(await n(db, "SELECT COUNT(*) FROM matches"), 61);
  assert.equal(await n(db, "SELECT COUNT(*) FROM match_results"), 60, "historical results stored");

  // ---- tick 1: lineups NOT published
  const r1 = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0, t0) });
  assert.ok(r1.d1_queries <= 45, `d1 queries ${r1.d1_queries}`);
  assert.deepEqual(r1.errors, []);
  assert.equal(api.count("/fixtures/lineups"), 1);
  assert.equal(api.count("/odds"), 0, "no odds/analysis requests before lineups");
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs"), 0);
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 0);
  assert.equal(await n(db, "SELECT COUNT(*) FROM signals"), 0);
  let m = await repo.getMatch(db, "9001");
  assert.equal(m.analysis_status, "waiting_lineups"); assert.equal(m.lineups_confirmed, 0); assert.equal(m.analyzed_at, null);
  const job = await db.prepare("SELECT status,attempts FROM scheduled_analysis_jobs WHERE match_id=?").bind(m.id).first();
  assert.deepEqual({ ...job }, { status: "pending", attempts: 1 });

  // ---- tick 2: lineups published (+odds) -> confirmed -> analysed once
  api.lineups.set("9001", [lineupFor(1), lineupFor(6)]);
  api.odds.set("9001", oddsFor());
  let analysedAt = null;
  for (let i = 0; i < 6 && !analysedAt; i++) {
    const r = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(15 + i, t0) });
    assert.ok(r.d1_queries <= 45, `tick ${i} used ${r.d1_queries} D1 queries`);
    assert.deepEqual(r.errors, []);
    analysedAt = (await repo.getMatch(db, "9001")).analyzed_at;
  }
  assert.ok(analysedAt, "analysis happened");
  m = await repo.getMatch(db, "9001");
  assert.equal(m.analysis_status, "analysis_succeeded"); assert.equal(m.lineups_confirmed, 1);
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs WHERE status='completed'"), 1);
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 13, "3 (1X2) + 8 (totals) + 2 (BTTS); corners absent: no corner data");
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions WHERE market='TOTAL_CORNERS'"), 0);
  assert.ok(await n(db, "SELECT COUNT(*) FROM odds_snapshots") > 0, "odds snapshot stored with source & time");
  assert.equal(await n(db, "SELECT COUNT(*) FROM data_snapshots WHERE data_type='lineups'"), 1);
  assert.equal(api.count("/odds"), 1);
  const run = await db.prepare("SELECT model_version_id,input_snapshot_json,output_json FROM analysis_runs").first();
  assert.equal(run.model_version_id, "epicore-poisson-1.0.0");
  assert.ok(JSON.parse(run.input_snapshot_json).homeHist.length >= 10);
  const out = JSON.parse(run.output_json);
  assert.ok(out.sample.nHome >= 10 && out.sample.nAway >= 10 && out.xg.home > out.xg.away);
  const sigRows = await q(db, "SELECT s.signal_level,s.score,d.market,d.selection,d.probability,d.fair_odds,d.model_version_id FROM signals s JOIN signal_details d ON d.signal_id=s.id");
  for (const s of sigRows) { assert.ok(s.score >= 70); assert.equal(s.signal_level, s.score >= 85 ? "A" : "B"); assert.ok(Math.abs(s.fair_odds - 1 / s.probability) < 1e-3); }

  // ---- idempotency: more ticks / direct re-run create nothing new
  const calls = api.calls.length, preds = await n(db, "SELECT COUNT(*) FROM predictions");
  await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(25, t0) });
  await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(26, t0) });
  const again = await analyzeOne(env, db, "9001", { fetchImpl: api.fetchImpl, now: minutes(26, t0) });
  assert.deepEqual(again, { skipped: "already_analyzed" });
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), preds);
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs"), 1);
  assert.equal(api.count("/odds"), 1); assert.equal(api.count("/fixtures/lineups"), 2);
  assert.ok(api.calls.length - calls <= 3, "only stats bookkeeping calls may follow");

  // ---- quota accounting equals the real number of upstream requests
  const qs = await quotaStatus(db);
  assert.equal(qs.total_used, api.calls.length);
  assert.ok(qs.total_used <= 90 && qs.auto_used <= 80);
  assert.equal(await n(db, "SELECT COUNT(*) FROM api_usage_logs WHERE cache_status IN ('MISS','BYPASS')"), api.calls.length);

  // ---- result arrives -> recorded -> signals evaluated against the real score
  const i = api.fixtures.findIndex((f) => f.fixture.id === 9001);
  api.fixtures[i] = fx({ id: 9001, date: minutes(50, t0), status: "FT", home: 1, away: 6, hg: 3, ag: 0 });
  await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(50 + 125, t0) });
  m = await repo.getMatch(db, "9001");
  assert.equal(m.status, "FT");
  const res = await db.prepare("SELECT home_score,away_score,source FROM match_results WHERE match_id=?").bind(m.id).first();
  assert.deepEqual({ ...res }, { home_score: 3, away_score: 0, source: "api-football" });
  const evals = await q(db, "SELECT e.status,e.actual_outcome,p.market,p.selection FROM signal_evaluations e JOIN signals s ON s.id=e.signal_id JOIN predictions p ON p.id=s.prediction_id");
  assert.equal(evals.length, await n(db, "SELECT COUNT(*) FROM signals"));
  for (const e of evals) {
    const want = (e.market === "1X2" && e.selection === "HOME") || (e.market === "TOTAL_GOALS" && e.selection === "UNDER_3.5") || (e.market === "TOTAL_GOALS" && /^OVER_(0|1|2)\.5$/.test(e.selection)) || (e.market === "BTTS" && e.selection === "NO");
    const lost = (e.market === "1X2" && e.selection !== "HOME") || (e.market === "BTTS" && e.selection === "YES") || (e.market === "TOTAL_GOALS" && (e.selection === "OVER_3.5" || /^UNDER_(0|1|2)\.5$/.test(e.selection)));
    if (want) assert.equal(e.status, "won", `${e.market} ${e.selection}`);
    if (lost) assert.equal(e.status, "lost", `${e.market} ${e.selection}`);
  }
  assert.equal(m.analysis_status, "evaluated");
});

test("concurrent analysis of the same match: exactly one run, one set of predictions/signals, one odds request", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9002, home: 2, away: 5, in: 40 }] });
  const mt = await repo.getMatch(db, "9002");
  api.odds.set("9002", oddsFor());
  assert.ok(await repo.confirmLineups(db, mt.id, null, { teams: [] }));
  const out = await Promise.all([1, 2, 3, 4].map(() => analyzeOne(env, db, "9002", { fetchImpl: api.fetchImpl, now: minutes(0) })));
  assert.equal(out.filter((o) => o.analyzed).length, 1);
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs WHERE match_id=?", mt.id), 1);
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 13);
  assert.equal(api.count("/odds"), 1);
  assert.equal(await n(db, "SELECT COUNT(*) FROM signals") , await n(db, "SELECT COUNT(DISTINCT id) FROM signals"));
});

test("analysis refuses: lineups unconfirmed, kickoff passed, wrong status — and makes no provider call", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9003, home: 3, away: 4, in: 40 }, { id: 9004, home: 1, away: 2, in: -10 }] });
  const before = api.calls.length;
  assert.deepEqual(await analyzeOne(env, db, "9003", { fetchImpl: api.fetchImpl }), { skipped: "lineups_not_confirmed" });
  const m4 = await repo.getMatch(db, "9004");
  await db.prepare("UPDATE matches SET lineups_confirmed=1,analysis_status='lineups_confirmed' WHERE id=?").bind(m4.id).run();
  assert.deepEqual(await analyzeOne(env, db, "9004", { fetchImpl: api.fetchImpl }), { skipped: "kickoff_passed" });
  assert.equal(api.calls.length, before);
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs"), 0);
  assert.equal((await repo.getMatch(db, "9004")).analysis_status, "not_analyzed");
  await assert.rejects(analyzeOne(env, db, "nope", { fetchImpl: api.fetchImpl }), (e) => e.status === 404);
});

test("lineups never published before kickoff => match expires as not_analyzed, no signal, no analysis, bounded API use", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9005, home: 3, away: 5, in: 50 }] });
  const t0 = Date.now();
  for (const mins of [0, 12, 30, 45, 60]) await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(mins, t0) });
  assert.ok(api.count("/fixtures/lineups") <= 3, `lineup requests: ${api.count("/fixtures/lineups")}`);
  const m = await repo.getMatch(db, "9005");
  assert.equal(m.analysis_status, "not_analyzed"); assert.equal(m.analyzed_at, null);
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 0);
  assert.equal(await n(db, "SELECT COUNT(*) FROM signals"), 0);
  assert.equal(api.count("/odds"), 0);
  const job = await db.prepare("SELECT status FROM scheduled_analysis_jobs WHERE match_id=?").bind(m.id).first();
  assert.ok(job.status === "cancelled");
});

test("two simultaneous cron ticks: the lock lets only one run (no duplicate analysis or API spend)", async () => {
  const { db, api, env } = await setup();
  api.lineups.set("9001", [lineupFor(1), lineupFor(6)]);
  const t = minutes(15);
  const [a, b] = await Promise.all([runTick(env, db, { fetchImpl: api.fetchImpl, now: t }), runTick(env, db, { fetchImpl: api.fetchImpl, now: t })]);
  assert.ok([a, b].some((x) => x.skipped === "locked"));
  assert.ok((await n(db, "SELECT COUNT(*) FROM analysis_runs")) <= 1);
  const again = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(16) });
  assert.ok(!again.skipped, "lock released after the tick");
});

test("lineup scan alone never starts analysis and scan of an analysed match is skipped by the caller", async () => {
  const { db, api, env } = await setup();
  api.lineups.set("9001", [lineupFor(1), lineupFor(6)]);
  const m = await repo.getMatch(db, "9001");
  const r = await scanLineups(env, db, { match_id: m.id, provider_fixture_id: m.provider_fixture_id, kickoff_at: m.kickoff_at }, { kind: "manual", fetchImpl: api.fetchImpl });
  assert.equal(r.confirmed, true);
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs"), 0);
  assert.equal((await repo.getMatch(db, "9001")).analysis_status, "lineups_confirmed");
});

test("fixture re-sync never resets analysis state or duplicates rows; postponed match returns to the queue; cancelled is not analysed", async () => {
  const { db, api, env, comp } = await setup();
  const m = await repo.getMatch(db, "9001");
  await db.prepare("UPDATE matches SET lineups_confirmed=1,analysis_status='analysis_succeeded',analyzed_at='2026-12-01T00:00:00.000Z' WHERE id=?").bind(m.id).run();
  await syncCompetitionFixtures(env, db, comp, { kind: "manual", force: true, fetchImpl: api.fetchImpl });
  const m2 = await repo.getMatch(db, "9001");
  assert.equal(m2.analyzed_at, "2026-12-01T00:00:00.000Z"); assert.equal(m2.lineups_confirmed, 1); assert.equal(m2.analysis_status, "analysis_succeeded");
  assert.equal(await n(db, "SELECT COUNT(*) FROM matches"), 61);
  api.fixtures.push(fx({ id: 9100, date: minutes(300), home: 2, away: 3 }));
  await syncCompetitionFixtures(env, db, comp, { kind: "manual", force: true, fetchImpl: api.fetchImpl });
  api.fixtures[api.fixtures.length - 1] = fx({ id: 9100, date: minutes(300), status: "PST", home: 2, away: 3 });
  await syncCompetitionFixtures(env, db, comp, { kind: "manual", force: true, fetchImpl: api.fetchImpl });
  assert.equal((await repo.getMatch(db, "9100")).analysis_status, "cancelled");
  api.fixtures[api.fixtures.length - 1] = fx({ id: 9100, date: minutes(900), home: 2, away: 3 });
  await syncCompetitionFixtures(env, db, comp, { kind: "manual", force: true, fetchImpl: api.fetchImpl });
  assert.equal((await repo.getMatch(db, "9100")).analysis_status, "received");
});

test("insufficient history => analysis_failed with a recorded reason, no predictions, never silently invented", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9200, home: 7, away: 8, in: 40 }] });
  const m = await repo.getMatch(db, "9200");
  await repo.confirmLineups(db, m.id, null, { teams: [] });
  const r = await analyzeOne(env, db, "9200", { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.equal(r.failed, "insufficient_history");
  assert.equal((await repo.getMatch(db, "9200")).analysis_status, "analysis_failed");
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 0);
  assert.match(await n(db, "SELECT error_message FROM analysis_runs WHERE status='failed'"), /insufficient_history/);
});

test("odds failure (provider error / exhausted quota) does not block the independent analysis and is flagged", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9300, home: 1, away: 3, in: 40 }] });
  const m = await repo.getMatch(db, "9300");
  await repo.confirmLineups(db, m.id, null, { teams: [] });
  api.failNext = { rateLimit: "Too many requests" };
  const r = await analyzeOne(env, db, "9300", { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.ok(r.analyzed);
  assert.ok(r.flags.some((f) => f.startsWith("odds_unavailable")) && r.flags.includes("no_market_odds"));
  assert.equal(await n(db, "SELECT COUNT(*) FROM odds_snapshots"), 0);
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 13);
});

test("corner statistics are collected into match_team_stats and, once enough exist, corner predictions appear (provider lines => signal-eligible lines)", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9400, home: 1, away: 2, in: 40 }] });
  // give every finished match real corner stats via the stats collector
  const fixtures = (await q(db, "SELECT provider_fixture_id pf FROM matches WHERE status='FT'")).map((r) => r.pf);
  fixtures.forEach((id, i) => api.stats.set(id, [{ team: { id: 0 }, statistics: [] }]));
  // map stats by real team ids
  for (const r of await q(db, "SELECT m.provider_fixture_id pf,h.provider_id hp,a.provider_id ap FROM matches m JOIN teams h ON h.id=m.home_team_id JOIN teams a ON a.id=m.away_team_id WHERE m.status='FT'")) {
    api.stats.set(r.pf, [{ team: { id: Number(r.hp) }, statistics: [{ type: "Corner Kicks", value: 4 + (Number(r.pf) % 5) }] }, { team: { id: Number(r.ap) }, statistics: [{ type: "Corner Kicks", value: 3 + (Number(r.pf) % 4) }] }]);
  }
  const { collectStats } = await import("../src/jobs/results.js");
  for (let i = 0; i < 25; i++) await collectStats(env, db, { limit: 5, kind: "manual", fetchImpl: api.fetchImpl });
  assert.ok(await n(db, "SELECT COUNT(*) FROM match_team_stats WHERE corners IS NOT NULL") >= 40);
  const m = await repo.getMatch(db, "9400");
  await repo.confirmLineups(db, m.id, null, { teams: [] });
  api.odds.set("9400", [{ bookmakers: [{ name: "BookA", bets: [{ id: 45, name: "Corners Over Under", values: [{ value: "Over 9.5", odd: "1.9" }, { value: "Under 9.5", odd: "1.9" }] }] }] }]);
  const r = await analyzeOne(env, db, "9400", { fetchImpl: api.fetchImpl, now: minutes(0) });
  assert.ok(r.analyzed);
  const rows = await q(db, "SELECT selection,probability FROM predictions WHERE market='TOTAL_CORNERS'");
  assert.deepEqual(rows.map((x) => x.selection).sort(), ["OVER_9.5", "UNDER_9.5"]);
  assert.ok(Math.abs(rows[0].probability + rows[1].probability - 1) < 1e-4);
});

test("lineup queue: a match whose official lineups are already confirmed never enters (or stays in) the lineup queue; analysis is not repeated", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9500, home: 1, away: 2, in: 40 }, { id: 9501, home: 3, away: 4, in: 40 }] });
  env.D1_QUERY_LIMIT = "500"; // this test is about the queue, not the D1 budget (tested separately)
  const confirmed = await repo.getMatch(db, "9500");
  await repo.confirmLineups(db, confirmed.id, null, { teams: [] });          // e.g. a manual admin scan, before any job exists
  const t0 = Date.now();
  const r = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0, t0) });
  assert.equal(await n(db, "SELECT COUNT(*) FROM scheduled_analysis_jobs WHERE idempotency_key=?", "lineup:" + confirmed.id), 0, "confirmed match is not queued");
  assert.equal(await n(db, "SELECT COUNT(*) FROM scheduled_analysis_jobs WHERE idempotency_key=?", "lineup:" + (await repo.getMatch(db, "9501")).id), 1, "unconfirmed match is queued on schedule");
  assert.equal(api.calls.filter((c) => c.startsWith("/fixtures/lineups") && c.includes("fixture=9500")).length, 0, "no lineup request for the confirmed match");
  assert.equal(api.calls.filter((c) => c.startsWith("/fixtures/lineups") && c.includes("fixture=9501")).length, 1);
  assert.equal(r.steps.analysis.analyzed, 1);
  const r2 = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(6, t0) });
  assert.equal(r2.steps.analysis.analyzed, 0, "analysis runs once");
  assert.equal(await n(db, "SELECT COUNT(*) FROM analysis_runs WHERE match_id=?", confirmed.id), 1);

  // a PENDING job for a match that was confirmed afterwards (manual scan) is completed, not polled
  const m2 = await repo.getMatch(db, "9501");
  await repo.confirmLineups(db, m2.id, null, { teams: [] });
  const before = api.count("/fixtures/lineups");
  await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(12, t0) });
  assert.equal(api.count("/fixtures/lineups"), before, "no lineup request after manual confirmation");
  assert.equal(await n(db, "SELECT status FROM scheduled_analysis_jobs WHERE idempotency_key=?", "lineup:" + m2.id), "completed");
});

// ---------------------------------------------------------------- provider rate limit: Cron circuit breaker
const RL429 = { status: 429, errors: { rateLimit: "Too many requests. You have exceeded the limit of requests per minute of your subscription." }, headers: { "retry-after": "30" } };
const RL200 = { status: 200, errors: { rateLimit: "Too many requests" } };           // HTTP 200 with errors.rateLimit in the body
const tickRL = async (ctx, now, spec) => {
  ctx.env.D1_QUERY_LIMIT = "500"; ctx.api.failAll = spec; const base = ctx.api.calls.length;
  const report = await runTick(ctx.env, ctx.db, { fetchImpl: ctx.api.fetchImpl, now });
  return { report, sent: ctx.api.calls.slice(base) };
};
const deferredAll = (r) => ["results", "sync", "stats"].every((s) => r.steps[s].deferred === "provider_rate_limited" || r.steps[s].stoppedBy === "provider_rate_limited");

test("circuit breaker @lineups: first rate limit stops every later provider call in the run; independent analysis still runs and is stored", async () => {
  const ctx = await setup({ upcoming: [{ id: 9350, home: 1, away: 2, in: 40 }, { id: 9351, home: 3, away: 4, in: 40 }] });
  const { db } = ctx;
  await repo.confirmLineups(db, (await repo.getMatch(db, "9350")).id, null, { teams: [] });
  ctx.env.ENABLE_INJURIES = "1";
  const { report, sent } = await tickRL(ctx, minutes(0), RL429);
  assert.equal(sent.length, 1, `only the first request reached API-Football: ${sent.join(" ")}`);
  assert.ok(sent[0].startsWith("/fixtures/lineups"));
  assert.equal(report.steps.lineups.stoppedBy, "provider_rate_limited");
  assert.equal(report.steps.analysis.analyzed, 1, "analysis continues from stored history");
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions WHERE analysis_run_id IN (SELECT id FROM analysis_runs WHERE match_id=?)", (await repo.getMatch(db, "9350")).id), 13);
  const out = await n(db, "SELECT output_json FROM analysis_runs WHERE status='completed'");
  assert.match(out, /odds_unavailable:provider_rate_limited/); assert.match(out, /absences_unknown:provider_rate_limited/);
  assert.ok(deferredAll(report));
  assert.ok(report.steps.evaluate && !report.steps.evaluate.error, "local evaluation still runs");
  assert.equal(report.providerRateLimit.step, "lineups"); assert.equal(report.providerRateLimit.status, 429); assert.equal(report.providerRateLimit.retry_after_sec, 30);
  assert.ok(report.errors.some((e) => e.code === "provider_rate_limited" && e.step === "lineups"));
  assert.equal(report.errors.filter((e) => e.code === "provider_rate_limited").length, 1, "reported once");
  assert.ok(!JSON.stringify(report).includes("KEY-TEST-0001"));
  // the lineup attempt was NOT consumed by the rate limit
  assert.equal(await n(db, "SELECT attempts FROM scheduled_analysis_jobs WHERE idempotency_key=?", "lineup:" + (await repo.getMatch(db, "9351")).id), 0);

  // next Cron run: breaker is per run, so work resumes
  ctx.api.failAll = null;
  const r2 = await runTick(ctx.env, db, { fetchImpl: ctx.api.fetchImpl, now: minutes(6) });
  assert.equal(r2.providerRateLimit, undefined);
  assert.equal(r2.steps.lineups.checked, 1);
});

test("circuit breaker @odds: rate limit while fetching odds stops injuries and everything else; analysis result is still saved", async () => {
  const ctx = await setup({ upcoming: [{ id: 9352, home: 1, away: 3, in: 40 }] });
  const { db } = ctx; ctx.env.ENABLE_INJURIES = "1";
  await repo.confirmLineups(db, (await repo.getMatch(db, "9352")).id, null, { teams: [] });
  const { report, sent } = await tickRL(ctx, minutes(0), RL429);
  assert.equal(sent.length, 1); assert.ok(sent[0].startsWith("/odds"));
  assert.equal(sent.filter((c) => c.startsWith("/injuries")).length, 0);
  assert.equal(report.steps.analysis.analyzed, 1);
  assert.ok((await repo.getMatch(db, "9352")).analyzed_at);
  assert.equal(await n(db, "SELECT COUNT(*) FROM predictions"), 13);
  assert.ok(deferredAll(report));
  assert.equal(report.providerRateLimit.step, "analysis"); assert.equal(report.providerRateLimit.endpoint, "/odds");
});

test("circuit breaker @results (HTTP 200 + errors.rateLimit): no sync/stats requests; evaluation continues", async () => {
  const ctx = await setup({ upcoming: [{ id: 9360, home: 1, away: 2, in: -180 }] });
  const { report, sent } = await tickRL(ctx, minutes(0), RL200);
  assert.equal(sent.length, 1); assert.ok(sent[0].startsWith("/fixtures?ids="));
  assert.equal(report.steps.results.stoppedBy, "provider_rate_limited");
  assert.equal(report.steps.sync.deferred, "provider_rate_limited"); assert.equal(report.steps.stats.deferred, "provider_rate_limited");
  assert.ok(report.steps.evaluate && !report.steps.evaluate.error);
  assert.equal(report.providerRateLimit.step, "results"); assert.equal(report.providerRateLimit.status, 200);
  assert.equal(await repo.getSetting(ctx.db, "throttle:results"), null, "a rate-limited results check is not recorded as done");
});

test("circuit breaker @sync: a stale competition triggers one request; the rate limit stops the other competitions and stats", async () => {
  const ctx = await setup({ upcoming: [] });
  await repo.setSetting(ctx.db, `last_sync:${ctx.comp.id}`, "2020-01-01T00:00:00.000Z", "test");
  await ctx.db.prepare("DELETE FROM api_cache").run();   // fixtures are cached for 1h: a cache hit correctly sends no request
  const { report, sent } = await tickRL(ctx, minutes(0), RL429);
  assert.equal(sent.length, 1); assert.ok(sent[0].startsWith("/fixtures?"));
  assert.equal(report.steps.sync.stoppedBy, "provider_rate_limited");
  assert.equal(report.steps.stats.deferred, "provider_rate_limited");
  assert.equal(report.providerRateLimit.step, "sync");
});

test("circuit breaker @stats: rate limit on the first statistics request ends the run", async () => {
  const ctx = await setup({ upcoming: [{ id: 9370, home: 1, away: 2, in: 60 * 30 }] });   // outside the lineup planning horizon
  const { report, sent } = await tickRL(ctx, minutes(0), RL429);
  assert.equal(sent.length, 1, sent.join(" ")); assert.ok(sent[0].startsWith("/fixtures/statistics"));
  assert.equal(report.steps.stats.stoppedBy, "provider_rate_limited");
  assert.equal(report.providerRateLimit.step, "stats");
});

test("circuit breaker: ordinary provider errors (bad key / plan / HTTP 500) are NOT rate limits and do not stop the run", async () => {
  const ctx = await setup({ upcoming: [{ id: 9380, home: 1, away: 4, in: 40 }] });
  const { db } = ctx; ctx.env.ENABLE_INJURIES = "1"; ctx.env.D1_QUERY_LIMIT = "500";
  await repo.confirmLineups(db, (await repo.getMatch(db, "9380")).id, null, { teams: [] });
  ctx.api.failNext = { errors: { plan: "Free plans do not have access to this season, try from 2021 to 2023." } };   // once: odds fails with a plan error
  const base = ctx.api.calls.length;
  const report = await runTick(ctx.env, db, { fetchImpl: ctx.api.fetchImpl, now: minutes(0) });
  const sent = ctx.api.calls.slice(base);
  assert.ok(sent.some((c) => c.startsWith("/odds")) && sent.some((c) => c.startsWith("/injuries")), "injuries are still requested after a plan error: " + sent.join(" "));
  assert.equal(report.providerRateLimit, undefined);
  assert.ok(!report.errors.some((e) => e.code === "provider_rate_limited"));
  assert.equal(report.steps.analysis.analyzed, 1);
  assert.notEqual(report.steps.results.deferred, "provider_rate_limited");
});

test("corner statistics: attempts are tracked separately from data; back-off retry (6h/24h/72h), capped at 4; partial data is never stored; late data is picked up; legacy NULL rows are upgraded", async () => {
  const { db, api, env } = await setup({ upcoming: [{ id: 9410, home: 1, away: 2, in: 60 * 24 * 6 }] });
  const t0 = Date.now(), H = 60;
  const { collectStats } = await import("../src/jobs/results.js");
  const run = async (min) => { await db.prepare("DELETE FROM api_quota_daily").run(); await db.prepare("DELETE FROM api_quota_task_daily").run(); return runStats(min); };
  const runStats = (min) => collectStats(env, db, { limit: 100, kind: "manual", fetchImpl: api.fetchImpl, now: minutes(min, t0) });
  const rowsOf = (pf) => q(db, "SELECT s.corners FROM match_team_stats s JOIN matches m ON m.id=s.match_id WHERE m.provider_fixture_id=?", pf);
  const att = (pf) => q(db, "SELECT a.attempts,a.last_status,a.next_attempt_at FROM match_stats_attempts a JOIN matches m ON m.id=a.match_id WHERE m.provider_fixture_id=?", pf);
  const reqs = (pf) => api.calls.filter((c) => c === `/fixtures/statistics?fixture=${pf}`).length;
  const cand = (await q(db, "SELECT m.provider_fixture_id pf,h.provider_id hp,a.provider_id ap FROM matches m JOIN teams h ON h.id=m.home_team_id JOIN teams a ON a.id=m.away_team_id WHERE m.status='FT' AND (h.provider_id IN ('1','2') OR a.provider_id IN ('1','2')) ORDER BY m.id"));
  assert.ok(cand.length >= 6);
  const [F, G, L] = cand;
  const stat = (c, v) => ({ team: { id: Number(c) }, statistics: [{ type: "Corner Kicks", value: v }] });

  // 1) feed has no corner data at all: nothing stored (no NULL placeholders), every attempt recorded
  const r1 = await run(0);
  assert.equal(r1.attempted, cand.length); assert.equal(r1.withCorners, 0);
  assert.equal(await n(db, "SELECT COUNT(*) FROM match_team_stats"), 0, "no placeholder rows");
  assert.equal(await n(db, "SELECT COUNT(*) FROM match_stats_attempts WHERE last_status='no_corners' AND attempts=1"), cand.length);
  // 2) not asked again inside the back-off window (no API requests at all)
  const calls = api.calls.length;
  assert.equal((await run(1 * H)).attempted, 0); assert.equal(api.calls.length, calls);
  // 3) the feed now has data for F (both teams) but only ONE team for G
  api.stats.set(F.pf, [stat(F.hp, 7), stat(F.ap, 4)]);
  api.stats.set(G.pf, [stat(G.hp, 6)]);
  const r2 = await run(7 * H);
  assert.equal(r2.attempted, cand.length); assert.equal(r2.withCorners, 1, "only F is complete");
  assert.deepEqual((await rowsOf(F.pf)).map((r) => r.corners).sort(), [4, 7]);
  assert.equal((await rowsOf(G.pf)).length, 0, "partial data is not stored");
  assert.equal((await att(F.pf))[0].last_status, "ok"); assert.equal((await att(G.pf))[0].last_status, "no_corners");
  assert.ok((await att(G.pf))[0].next_attempt_at > minutes(30 * H, t0), "second failure backs off ~24h");
  // 4) F is done and never requested again; G follows the schedule 24h then 72h, then is given up after 4 attempts
  assert.equal((await run(32 * H)).attempted, cand.length - 1);
  assert.equal((await run(105 * H)).attempted, cand.length - 1);
  assert.equal((await att(G.pf))[0].attempts, 4);
  assert.equal((await run(5 * 24 * H)).attempted, 0, "attempt cap reached");
  assert.equal(reqs(F.pf), 2, "F: first no-data attempt, then success; never again");
  assert.equal(reqs(G.pf), 4);
  // 5) legacy rows (NULL corners from the old behaviour) do not block the match, and real data upgrades them
  await db.prepare("DELETE FROM match_stats_attempts WHERE match_id=(SELECT id FROM matches WHERE provider_fixture_id=?)").bind(L.pf).run();
  const lid = await n(db, "SELECT id FROM matches WHERE provider_fixture_id=?", L.pf);
  const [lh, la] = [await n(db, "SELECT home_team_id FROM matches WHERE id=?", lid), await n(db, "SELECT away_team_id FROM matches WHERE id=?", lid)];
  await db.prepare("INSERT INTO match_team_stats(id,match_id,team_id,corners,source,captured_at) VALUES(?,?,?,NULL,'api-football','x'),(?,?,?,NULL,'api-football','x')").bind(`mts:${lid}:${lh}`, lid, lh, `mts:${lid}:${la}`, lid, la).run();
  api.stats.set(L.pf, [stat(L.hp, 9), stat(L.ap, 2)]);
  assert.equal((await run(5 * 24 * H + 1)).withCorners, 1);
  assert.deepEqual((await rowsOf(L.pf)).map((r) => r.corners).sort(), [2, 9]);
  assert.equal(await n(db, "SELECT COUNT(*) FROM match_team_stats WHERE match_id=?", lid), 2, "upgraded in place, no duplicates");
});


test("scheduler: every D1 statement (lock, cron start/finish, release) is counted; lock is released even when the budget is exhausted", async () => {
  for (const limit of ["8", "12", "20", "45"]) {
    const { db, api, env } = await setup();
    env.D1_QUERY_LIMIT = limit;
    let real = 0; const prep = db.prepare.bind(db); const bat = db.batch.bind(db);
    const counting = {
      prepare: (sql) => { const st = prep(sql); return new Proxy(st, { get(t, p) { if (p === "bind") return (...a) => { const b = t.bind(...a); return new Proxy(b, { get(t2, p2) { if (["run", "all", "first", "raw"].includes(p2)) return (...x) => { real++; return t2[p2](...x); }; return typeof t2[p2] === "function" ? t2[p2].bind(t2) : t2[p2]; } }); }; if (["run", "all", "first", "raw"].includes(p)) return (...x) => { real++; return t[p](...x); }; return typeof t[p] === "function" ? t[p].bind(t) : t[p]; } }); },
      batch: (b) => { real += b.length; return bat(b); },
    };
    const r = await runTick(env, counting, { fetchImpl: api.fetchImpl, now: minutes(0) });
    assert.ok(r.d1_queries <= Number(limit), `limit ${limit}: reported ${r.d1_queries}`);
    assert.equal(real, r.d1_queries, `limit ${limit}: reported equals real statements (${real})`);
    assert.ok(real <= Number(limit), `limit ${limit}: real ${real}`);
    assert.equal(await n(db, "SELECT COUNT(*) FROM job_locks WHERE name='cron' AND locked_until>?", new Date().toISOString()), 0, "lock released");
    assert.equal(await n(db, "SELECT COUNT(*) FROM cron_runs WHERE finished_at IS NULL"), 0, "cron run finished");
  }
});


test("target competitions: exactly the 8 product-scope leagues (no Azadegan)", () => {
  assert.deepEqual(TARGET_COMPETITIONS.map((t) => t.label), ["Premier League", "La Liga", "Bundesliga", "Serie A", "Ligue 1", "Persian Gulf Pro League", "UEFA Champions League", "UEFA Europa League"]);
  assert.equal(TARGET_COMPETITIONS.length, 8);
  assert.ok(!TARGET_COMPETITIONS.some((t) => /azadegan/i.test(t.label) || t.name.test("Azadegan League")));
});

test("resolution works with >1000 leagues in D1 (targets sorted late), activates exactly the 8, ignores same-name leagues of other countries", async () => {
  const db = createD1(), api = makeFakeApi();
  const env = { DB: db, API_FOOTBALL_KEY: "KEY-TEST-0001", EPICORE_ADMIN_TOKEN: "adm-token" };
  const L = (id, name, country, type = "League") => ({ league: { id, name, type }, country: { name: country }, seasons: [{ year: 2026, current: true }] });
  const filler = Array.from({ length: 1250 }, (_, i) => L(100000 + i, `A Filler League ${String(i).padStart(4, "0")}`, `Aaa${i % 50}`));
  const decoys = [L(900001, "Premier League", "Egypt"), L(900002, "Bundesliga", "Austria"), L(900003, "Serie A", "Brazil"), L(900004, "La Liga", "Venezuela"), L(900005, "Azadegan League", "Iran")];
  const targets = [L(39, "Premier League", "England"), L(140, "La Liga", "Spain"), L(78, "Bundesliga", "Germany"), L(135, "Serie A", "Italy"), L(61, "Ligue 1", "France"), L(290, "Persian Gulf Pro League", "Iran"), L(2, "UEFA Champions League", "World", "Cup"), L(3, "UEFA Europa League", "World", "Cup")];
  api.leagues = [...filler, ...decoys, ...targets];
  await syncLeagues(env, db, {}, { kind: "manual", fetchImpl: api.fetchImpl });
  assert.ok((await n(db, "SELECT COUNT(*) FROM competitions")) > 1000);
  const r = await resolveDefaultCompetitions(db);
  assert.deepEqual(r.unmatched, []);
  assert.equal(r.matched.length, 8);
  const active = (await db.prepare("SELECT provider_id FROM competitions WHERE is_active=1 ORDER BY provider_id").all()).results.map((x) => x.provider_id).sort();
  assert.deepEqual(active, ["135", "140", "2", "290", "3", "39", "61", "78"].sort());
  // idempotent
  assert.equal((await resolveDefaultCompetitions(db)).matched.length, 8);
  assert.equal(await n(db, "SELECT COUNT(*) FROM competitions WHERE is_active=1"), 8);
});
