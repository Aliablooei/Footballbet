import test from "node:test";
import assert from "node:assert/strict";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi, fx, lineupFor, oddsFor, historyFixtures } from "./helpers/fakeApi.js";
import { handle, performance as perfOf } from "../src/api.js";
import { expectedColumns } from "../schema/expected-schema.js";
import * as repo from "../src/db/repo.js";
import { analyzeOne } from "../src/jobs/analysis.js";
import { MODEL_CONFIG } from "../src/engine/model.js";

const TOKEN = "adm-TOKEN-xyz", KEY = "API-KEY-abc123";
const minutes = (m) => new Date(Date.now() + m * 60000).toISOString();
function app() {
  const db = createD1(), api = makeFakeApi();
  const env = { DB: db, EPICORE_ADMIN_TOKEN: TOKEN, API_FOOTBALL_KEY: KEY, ALLOWED_ORIGINS: "https://aliablooei.github.io,https://aliabloei.github.io" };
  api.fixtures = [...historyFixtures({ teams: [1, 2, 3, 4, 5, 6], str: { 1: 1.7, 2: 1.2, 3: 1, 4: 0.9, 5: 0.75, 6: 0.55 }, rounds: 2 }), fx({ id: 9001, date: minutes(60), home: 1, away: 6 })];
  const call = async (method, path, { body, token = TOKEN, origin, ip = "5.5.5.5" } = {}) => {
    const headers = { "CF-Connecting-IP": ip, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}), ...(body ? { "content-type": "application/json" } : {}) };
    const res = await handle(new Request(`https://api.test${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, {}, { fetchImpl: api.fetchImpl });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
  };
  return { db, api, env, call };
}
async function bootstrap(a) {
  assert.equal((await a.call("POST", "/admin/sync-leagues", { body: { country: "England" } })).status, 200);
  assert.equal((await a.call("POST", "/admin/resolve-defaults", { body: {} })).json.matched.length, 1);
  const r = await a.call("POST", "/admin/sync-fixtures", { body: { competition: "39" } });
  assert.equal(r.status, 200, r.text);
}

test("health: reports DB + secret presence only, never secret values", async () => {
  const a = app();
  const r = await a.call("GET", "/health", { token: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "ok"); assert.equal(r.json.database, true); assert.equal(r.json.football_api, true);
  assert.ok(!r.text.includes(KEY) && !r.text.includes(TOKEN));
});

test("admin routes: 401 without/with wrong token, 200 with token; responses never contain secrets", async () => {
  const a = app();
  for (const path of ["/admin/status", "/admin/schema-check", "/admin/competitions"]) {
    assert.equal((await a.call("GET", path, { token: null })).status, 401, path);
    assert.equal((await a.call("GET", path, { token: "wrong" })).status, 401, path);
  }
  assert.equal((await a.call("POST", "/admin/sync-leagues", { token: null, body: {} })).status, 401);
  assert.equal(a.api.calls.length, 0, "unauthorised requests never reach the provider");
  const s = await a.call("GET", "/admin/status");
  assert.equal(s.status, 200);
  assert.deepEqual(s.json.quota.auto_limit, 80); assert.equal(s.json.quota.total_limit, 90);
  assert.equal(s.json.secrets.API_FOOTBALL_KEY, true);
  assert.ok(!s.text.includes(KEY) && !s.text.includes(TOKEN));
  assert.equal((await a.call("GET", "/admin/status", { token: null, ip: "6.6.6.6" })).status, 401);
  for (let i = 0; i < 10; i++) await a.call("GET", "/admin/status", { token: "bad", ip: "7.7.7.7" });
  assert.equal((await a.call("GET", "/admin/status", { ip: "7.7.7.7" })).status, 429);
});

test("admin bootstrap through HTTP: leagues -> defaults -> fixtures; public lists reflect real stored data", async () => {
  const a = app(); await bootstrap(a);
  const comps = await a.call("GET", "/api/competitions", { token: null });
  assert.equal(comps.json.competitions.length, 1);
  assert.equal(comps.json.competitions[0].name, "Premier League"); assert.equal(comps.json.competitions[0].is_active, 1); assert.equal(comps.json.competitions[0].tier, 1);
  const ms = await a.call("GET", "/api/matches", { token: null });
  assert.equal(ms.json.matches.length, 1, "default window is upcoming only");
  assert.equal(ms.json.matches[0].home_name, "Team 1");
  const hist = await a.call("GET", `/api/matches?from=${encodeURIComponent("2000-01-01")}&limit=300`, { token: null });
  assert.equal(hist.json.matches.length, 61);
  const legacy = await a.call("GET", "/db/matches", { token: null });
  assert.equal(legacy.json.matches.length, 1);
  assert.equal((await a.call("GET", "/api/matches?q=Team%203&from=2000-01-01", { token: null })).json.matches.every((m) => /Team 3/.test(m.home_name + m.away_name)), true);
  const st = await a.call("GET", "/admin/status");
  assert.equal(st.json.overview.counts.matches, 61); assert.equal(st.json.overview.counts.active_competitions, 1);
  assert.equal(st.json.quota.total_used, a.api.calls.length);
  const cn = await a.call("GET", "/api/countries", { token: null });
  assert.equal(cn.json.countries[0].country, "England");
});

test("input validation + SQL injection attempts are rejected or neutralised; tables intact", async () => {
  const a = app(); await bootstrap(a);
  const evil = "'; DROP TABLE matches; --";
  assert.equal((await a.call("POST", "/admin/sync-leagues", { body: { country: evil } })).status, 400);
  assert.equal((await a.call("POST", "/admin/sync-leagues", { body: { season: "abc" } })).status, 400);
  assert.equal((await a.call("POST", "/admin/sync-fixtures", { body: { competition: evil } })).status, 400);
  assert.equal((await a.call("POST", "/admin/run-analysis", { body: { match_id: evil } })).status, 400);
  assert.equal((await a.call("POST", "/admin/competitions", { body: { competition: "39", tier: 9 } })).status, 400);
  assert.equal((await a.call("POST", "/admin/competitions", { body: { competition: "39", coverage_status: "x" } })).status, 400);
  assert.equal((await a.call("GET", `/api/matches?q=${encodeURIComponent(evil)}&from=2000-01-01`, { token: null })).status, 400);
  assert.equal((await a.call("GET", `/api/matches?competition=${encodeURIComponent(evil)}`, { token: null })).status, 400);
  assert.equal((await a.call("GET", "/api/matches?q=%25%25_&from=2000-01-01", { token: null })).status, 400, "LIKE wildcards are rejected at validation");
  assert.equal((await a.call("GET", "/api/matches?from=not-a-date", { token: null })).status, 400);
  const bad = await handle(new Request("https://api.test/admin/sync-leagues", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{not json" }), a.env, {}, {});
  assert.equal(bad.status, 400);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM matches").first()).n, 61);
  assert.equal((await a.call("GET", "/nope", { token: null })).status, 404);
  assert.equal((await a.call("GET", "/admin/sync-leagues")).status, 405);
});

test("CORS: allowed origins echoed, others not; OPTIONS preflight", async () => {
  const a = app();
  assert.equal((await a.call("GET", "/health", { origin: "https://aliablooei.github.io", token: null })).headers.get("access-control-allow-origin"), "https://aliablooei.github.io");
  assert.equal((await a.call("GET", "/health", { origin: "https://evil.example", token: null })).headers.get("access-control-allow-origin"), null);
  const pre = await handle(new Request("https://api.test/admin/status", { method: "OPTIONS", headers: { Origin: "https://aliabloei.github.io" } }), a.env, {}, {});
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-headers"), /Authorization/);
});

test("lineup scan via admin never starts analysis; run-analysis refuses without lineups; after confirmation detail/signals/performance endpoints serve real stored data", async () => {
  const a = app(); await bootstrap(a);
  const noL = await a.call("POST", "/admin/lineup-scan", { body: { fixture_id: "9001" } });
  assert.equal(noL.json.confirmed, false); assert.equal(noL.json.analysis_started, false);
  assert.deepEqual((await a.call("POST", "/admin/run-analysis", { body: { match_id: "9001" } })).json.skipped, "lineups_not_confirmed");
  assert.equal(a.api.count("/odds"), 0);
  a.api.lineups.set("9001", [lineupFor(1), lineupFor(6)]); a.api.odds.set("9001", oddsFor());
  assert.equal((await a.call("POST", "/admin/lineup-scan", { body: { match_id: "9001" } })).json.confirmed, true);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM predictions").first()).n, 0, "scan alone: still no analysis");
  const ran = await a.call("POST", "/admin/run-analysis", { body: { match_id: "9001" } });
  assert.equal(ran.json.analyzed, true);
  assert.deepEqual((await a.call("POST", "/admin/run-analysis", { body: { match_id: "9001" } })).json, { ok: true, skipped: "already_analyzed" });
  const det = await a.call("GET", "/api/matches/9001", { token: null });
  assert.equal(det.status, 200);
  assert.equal(det.json.match.lineups_confirmed, true); assert.equal(det.json.predictions.length, 13);
  assert.ok(det.json.lineups.teams.length === 2 && det.json.analysis.model_version === "epicore-poisson-1.0.0" && det.json.odds_captured_at);
  assert.equal((await a.call("GET", "/api/matches/does-not-exist", { token: null })).status, 404);
  // Signal and Value Bet are separate objects in the API
  assert.ok(det.json.predictions.every((p) => "value_bet" in p && p.value_bet && typeof p.value_bet.isValue === "boolean" && Array.isArray(p.value_bet.blockedBy)));
  const home = det.json.predictions.find((p) => p.market === "1X2" && p.selection === "HOME");
  assert.equal(home.value_bet.marketOdds, 1.55); assert.ok(home.value_bet.overround > 1 && home.value_bet.overround < 1.15);
  assert.equal(home.value_bet.ev, Math.round((home.probability * 1.55 - 1) * 1e4) / 1e4);
  assert.equal(home.value_bet.isValue, home.value_bet.ev >= 0.03, "value bet follows EV only");
  const noOddsPred = det.json.predictions.find((p) => p.market === "TOTAL_GOALS" && p.selection === "OVER_1.5");
  assert.equal(noOddsPred.value_bet.isValue, false); assert.ok(noOddsPred.value_bet.blockedBy.includes("no_market_odds"));
  const vbs = await a.call("GET", "/api/value-bets", { token: null });
  assert.equal(vbs.status, 200); assert.ok(Array.isArray(vbs.json.value_bets));
  assert.equal(vbs.json.value_bets.length, det.json.predictions.filter((p) => p.value_bet.isValue).length);
  assert.ok(vbs.json.value_bets.every((v) => v.value_bet.isValue && v.value_bet.ev >= vbs.json.min_edge && "signal" in v));
  const perf0 = await a.call("GET", "/api/performance", { token: null });
  assert.equal(perf0.json.valueBets.bets, 0); assert.equal(perf0.json.valueBets.roi, null); assert.equal(perf0.json.valueBets.note, "no_settled_value_bets");
  const perf = await a.call("GET", "/api/performance", { token: null });
  assert.equal(perf.json.live.evaluatedPredictions, 0);
  assert.ok(perf.json.notice);
  const meta = await a.call("GET", "/api/meta", { token: null });
  assert.equal(meta.json.model.valueBet.minEdge, 0.03); assert.ok(meta.json.model.concepts.includes("Value Bet"));
  assert.equal(meta.json.model.thresholds.signal, 70); assert.equal(meta.json.model.thresholds.levelA, 85);
  const mid = det.json.match.id;
  // after a real result is recorded, settled value bets feed the statistics (real odds only)
  a.db.exec(`INSERT INTO match_results(id,match_id,home_score,away_score,result_status,source,recorded_at,created_at) VALUES('r1','${mid}',2,0,'FT','api-football','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`);
  const settledVb = await repo.valueBetOutcomes(a.db);
  assert.equal(settledVb.length, vbs.json.value_bets.filter((v) => ["1X2", "BTTS", "TOTAL_GOALS"].includes(v.market)).length);
  assert.ok(settledVb.every((r) => r.odds > 1 && typeof r.won === "boolean"));
  const perf1 = await a.call("GET", "/api/performance", { token: null });
  assert.equal(perf1.json.valueBets.bets, settledVb.length);
});

test("signal listing filters/sorting/history on stored signals (rows persisted through the real persistAnalysis path)", async () => {
  const a = app(); await bootstrap(a);
  const m = await repo.getMatch(a.db, "9001");
  await repo.confirmLineups(a.db, m.id, null, { teams: [] });
  await repo.claimForAnalysis(a.db, m.id);
  const mkp = (market, selection, probability, score) => ({ market, selection, line: null, lineSource: null, probability, probabilityRaw: probability, fairOdds: 1 / probability, confidence: 0.6, score, level: score >= 85 ? "A" : score >= 70 ? "B" : null, components: { data: 0.5 }, marketOdds: 1.7, bookmakers: 2, edge: 0.1, signal: score >= 70, signalBlockedBy: [] });
  const result = { xg: { home: 1.8, away: 0.7 }, corners: { available: false }, sample: { nHome: 20, nAway: 20 }, baseline: {}, flags: ["synthetic_test_rows"], predictions: [mkp("1X2", "HOME", 0.7, 88), mkp("BTTS", "NO", 0.6, 72), mkp("TOTAL_GOALS", "OVER_1.5", 0.8, 60)] };
  await repo.ensureModelVersion(a.db, MODEL_CONFIG);
  await repo.persistAnalysis(a.db, { match: m, modelVersion: "epicore-poisson-1.0.0", result, input: {}, odds: { capturedAt: null }, absences: 0, startedAt: new Date().toISOString() });
  const all = (await a.call("GET", "/api/signals?from=2000-01-01", { token: null })).json.signals;
  assert.deepEqual(all.map((s) => s.score), [88, 72], "sorted by score desc; sub-70 prediction produced no signal");
  assert.deepEqual(all.map((s) => s.signal_level), ["A", "B"]);
  assert.equal((await a.call("GET", "/api/signals?level=A", { token: null })).json.signals.length, 1);
  assert.equal((await a.call("GET", "/api/signals?market=BTTS", { token: null })).json.signals[0].selection, "NO");
  assert.equal((await a.call("GET", "/api/signals?market=1X2&level=B", { token: null })).json.signals.length, 0);
  assert.equal((await a.call("GET", "/api/ranking", { token: null })).json.signals.length, 2);
  assert.equal((await a.call("GET", "/api/signals?country=England&q=team%201", { token: null })).json.signals.length, 2);
  assert.equal((await a.call("GET", "/api/signals?country=Spain", { token: null })).json.signals.length, 0);
  assert.equal(all[0].home_name, "Team 1"); assert.equal(all[0].competition_name, "Premier League"); assert.equal(all[0].eval_status, null);
  const d = await a.call("GET", "/api/matches/9001", { token: null });
  assert.equal(d.json.predictions.find((p) => p.market === "1X2").signal_level, "A");
  assert.equal(d.json.predictions.find((p) => p.market === "1X2").market_odds, 1.7);
});

test("admin backtest on stored results: persists the run, refuses to apply unreliable calibration, never applies without apply:true", async () => {
  const a = app(); await bootstrap(a);
  const r = await a.call("POST", "/admin/backtest", { body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.result.reliable, false); assert.match(r.json.result.message, /not_reliable/);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM backtest_runs").first()).n, 1);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM model_calibrations").first()).n, 0);
  const apply = await a.call("POST", "/admin/backtest", { body: { apply: true } });
  assert.match(apply.json.refused, /not_applied/); assert.equal(apply.json.applied, 0);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM model_calibrations").first()).n, 0);
  const perf = await a.call("GET", "/api/performance", { token: null });
  assert.equal(perf.json.backtest.reliable, false);
});

test("admin competitions endpoint toggles activation and is audited", async () => {
  const a = app(); await bootstrap(a);
  assert.equal((await a.call("POST", "/admin/competitions", { body: { competition: "39", is_active: false, tier: 2 } })).status, 200);
  assert.equal((await a.call("GET", "/api/competitions", { token: null })).json.competitions.length, 0);
  assert.equal((await a.call("GET", "/api/competitions?all=1", { token: null })).json.competitions[0].tier, 2);
  assert.ok((await a.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='update_state'").first()).n >= 1);
  assert.equal((await a.call("POST", "/admin/competitions", { body: { competition: "99999" } })).status, 404);
});

test("schema-check detects a missing column / table against the expected schema (read-only)", async () => {
  const a = app();
  assert.equal((await a.call("GET", "/admin/schema-check")).json.ok, true);
  a.db.exec("ALTER TABLE matches DROP COLUMN venue");
  a.db.exec("DROP TABLE cron_runs");
  const r = (await a.call("GET", "/admin/schema-check")).json;
  assert.equal(r.ok, false);
  assert.deepEqual(r.tables.matches.missing_columns, ["venue"]);
  assert.equal(r.tables.cron_runs.exists, false);
  assert.equal(r.tables.teams.pk_not_text, false);
});

test("run-cron via admin executes a real tick and reports D1 usage", async () => {
  const a = app(); await bootstrap(a);
  const r = await a.call("POST", "/admin/run-cron", { body: {} });
  assert.equal(r.status, 200);
  assert.ok(r.json.report.d1_queries <= 45);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM cron_runs").first()).n, 1);
  assert.equal((await a.call("POST", "/admin/run-cron", { body: { only: "evil" } })).status, 400);
});

test("provider failure surfaces as a clean 502 without leaking the API key", async () => {
  const a = app();
  a.api.failNext = { token: `invalid key ${KEY}` };
  const r = await a.call("POST", "/admin/sync-leagues", { body: { country: "England" } });
  assert.equal(r.status, 502);
  assert.ok(!r.text.includes(KEY));
  const noKey = { ...a.env, API_FOOTBALL_KEY: undefined };
  const res = await handle(new Request("https://api.test/admin/sync-leagues", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{}" }), noKey, {}, {});
  assert.equal(res.status, 503);
});


test("schema-check: a non-TEXT primary key makes the overall result NOT ok", async () => {
  const a = app();
  assert.equal((await a.call("GET", "/admin/schema-check")).json.ok, true);
  const cols = expectedColumns("cron_runs");
  a.db.exec("DROP TABLE cron_runs");
  a.db.exec(`CREATE TABLE cron_runs(${cols.map((c) => (c === "id" ? "id INTEGER PRIMARY KEY" : c)).join(",")})`);
  const r = (await a.call("GET", "/admin/schema-check")).json;
  assert.equal(r.tables.cron_runs.pk_not_text, true);
  assert.deepEqual(r.tables.cron_runs.missing_columns, []);
  assert.equal(r.ok, false, "pk_not_text alone must fail the check");
});

test("performance: evaluatedPredictions counts only settleable predictions; corners without complete data are excluded; CLV stays null", () => {
  const base = { home_score: 2, away_score: 1, probability: 0.6, signal_level: null, market_odds: null };
  const rows = [
    { ...base, market: "1X2", selection: "HOME", corner_rows: 0, corners_total: null },
    { ...base, market: "TOTAL_GOALS", selection: "OVER_2.5", corner_rows: 0, corners_total: null },
    { ...base, market: "TOTAL_CORNERS", selection: "OVER_9.5", corner_rows: 0, corners_total: null },  // no corner data
    { ...base, market: "TOTAL_CORNERS", selection: "OVER_9.5", corner_rows: 1, corners_total: 7 },     // only one team -> not valid
    { ...base, market: "TOTAL_CORNERS", selection: "OVER_9.5", corner_rows: 2, corners_total: 11 },    // complete
  ];
  const p = perfOf(rows);
  assert.equal(p.storedPredictionsWithResult, 5);
  assert.equal(p.evaluatedPredictions, 3);
  assert.equal(p.notEvaluable, 2);
  assert.equal(p.markets.TOTAL_CORNERS.n, 1);
  assert.equal(Object.values(p.markets).reduce((s, m) => s + m.n, 0), p.evaluatedPredictions);
  assert.equal(p.clv.value, null);
});
