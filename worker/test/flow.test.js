import test from "node:test";
import assert from "node:assert/strict";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi, fx, lineupFor, oddsFor, historyFixtures } from "./helpers/fakeApi.js";
import * as repo from "../src/db/repo.js";
import { syncLeagues, resolveDefaultCompetitions, syncCompetitionFixtures } from "../src/jobs/sync.js";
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
