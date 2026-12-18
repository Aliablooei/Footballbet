import * as repo from "./db/repo.js";
import { requireAdmin } from "./lib/auth.js";
import { quotaStatus, LIMITS, TASK_BUDGET } from "./lib/quota.js";
import { json, HttpError, redact, nowIso } from "./lib/util.js";
import { MODEL_CONFIG, MODEL_VERSION_ID } from "./engine/model.js";
import { settle } from "./engine/outcome.js";
import * as M from "./engine/metrics.js";
import { runBacktest } from "./engine/backtest.js";
import { valueConfig } from "./jobs/analysis.js";
import { syncLeagues, resolveDefaultCompetitions, syncCompetitionFixtures, TARGET_COMPETITIONS } from "./jobs/sync.js";
import { scanLineups } from "./jobs/lineups.js";
import { analyzeOne } from "./jobs/analysis.js";
import { runTick } from "./jobs/scheduler.js";
import { updateResults, evaluateSignals } from "./jobs/results.js";
import { EXISTING, ADDITIVE_ALL as ADDITIVE, expectedColumns } from "../schema/expected-schema.js";

const ID_RE = /^[A-Za-z0-9:_.\-]{1,80}$/;
const need = (cond, msg) => { if (!cond) throw new HttpError(400, "invalid_input", msg); };
const optId = (v, name) => { if (v == null || v === "") return null; need(ID_RE.test(String(v)), `${name} is invalid`); return String(v); };
const optInt = (v, name, lo, hi) => { if (v == null || v === "") return null; const n = Number(v); need(Number.isInteger(n) && n >= lo && n <= hi, `${name} must be an integer ${lo}..${hi}`); return n; };
const optIso = (v, name) => { if (v == null || v === "") return null; need(!Number.isNaN(Date.parse(v)), `${name} must be an ISO date`); return new Date(v).toISOString(); };
const optText = (v, name, max = 60) => { if (v == null || v === "") return null; need(typeof v === "string" && v.length <= max && /^[\p{L}\p{N} .'\-&]+$/u.test(v), `${name} is invalid`); return v; };

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean);
  const h = { "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "Content-Type,Authorization", "access-control-max-age": "86400", vary: "Origin" };
  if (allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) h["access-control-allow-origin"] = origin;
  return h;
}

async function body(request) {
  if (Number(request.headers.get("content-length") || 0) > 20000) throw new HttpError(413, "payload_too_large", "Body too large");
  try { const t = await request.text(); return t ? JSON.parse(t) : {}; } catch { throw new HttpError(400, "invalid_json", "Body must be JSON"); }
}

export function performance(rows) {
  let settled = 0;
  const by = {}, levels = { A: { n: 0, hits: 0, roi: [] }, B: { n: 0, hits: 0, roi: [] } };
  for (const r of rows) {
    const won = settle(r.market, r.selection, r.home_score, r.away_score, r.corner_rows >= 2 ? r.corners_total : null);
    if (won == null) continue; // e.g. corner predictions without complete corner data are NOT evaluable
    settled++;
    (by[r.market] ||= []).push({ p: r.probability, y: won ? 1 : 0 });
    if (r.signal_level && levels[r.signal_level]) { levels[r.signal_level].n++; levels[r.signal_level].hits += won ? 1 : 0; if (r.market_odds > 1) levels[r.signal_level].roi.push({ odds: r.market_odds, won }); }
  }
  const markets = Object.fromEntries(Object.entries(by).map(([m, items]) => [m, {
    n: items.length, brier: M.brier(items), logLoss: M.logLoss(items), accuracy: M.accuracy(items), calibrationBins: M.calibrationBins(items),
    reliable: items.length >= 300, note: items.length >= 300 ? null : "sample_too_small",
  }]));
  const lv = (x) => ({ n: x.n, hitRate: x.n ? x.hits / x.n : null, roi: M.roi(x.roi), reliable: x.n >= 100 });
  return { evaluatedPredictions: settled, storedPredictionsWithResult: rows.length, notEvaluable: rows.length - settled, markets, signals: { A: lv(levels.A), B: lv(levels.B) }, clv: { value: null, note: "closing_odds_not_collected" } };
}

export async function schemaCheck(db) {
  const tables = {};
  let ok = true;
  for (const t of [...Object.keys(EXISTING), ...Object.keys(ADDITIVE)]) {
    const cols = (await db.prepare("SELECT name,type,pk FROM pragma_table_info(?1)").bind(t).all()).results || [];
    const have = cols.map((c) => c.name), want = expectedColumns(t);
    const missing = want.filter((c) => !have.includes(c)), extra = have.filter((c) => !want.includes(c));
    const pk = cols.find((c) => c.pk === 1);
    const exists = cols.length > 0;
    const isNew = t in ADDITIVE;
    const pkNotText = !!pk && !/text|char|clob/i.test(pk.type || "");
    if (!exists || missing.length || pkNotText) ok = false;
    tables[t] = { exists, additive_table: isNew, missing_columns: missing, extra_columns: extra, primary_key: pk ? `${pk.name} ${pk.type}` : null, pk_not_text: pkNotText };
  }
  return { ok, note: "Read-only check against the specification-derived expected schema. 'extra_columns' are harmless; 'missing_columns' or pk_not_text need attention in src/db/repo.js.", tables };
}

export async function handle(request, env, ctx, deps = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const cors = corsHeaders(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  try {
    const res = await route(request, url, path, env, ctx, deps);
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) h.set(k, v);
    h.set("x-content-type-options", "nosniff");
    return new Response(res.body, { status: res.status, headers: h });
  } catch (e) {
    const known = e instanceof HttpError;
    if (!known) console.error("unhandled", redact(e?.stack || e?.message, env));
    return json({ error: known ? e.code : "internal_error", message: known ? redact(e.message, env) : "Internal error", ...(known ? e.extra : {}) }, known ? e.status : 500, cors);
  }
}

async function route(request, url, path, env, ctx, deps) {
  const db = env.DB;
  const q = (k) => url.searchParams.get(k);
  const GET = request.method === "GET";
  const POST = request.method === "POST";
  const fetchImpl = deps.fetchImpl;

  // ---------------------------------------------------------------- public
  if (path === "/health" && GET) {
    const dbOk = await db.prepare("SELECT 1 AS ok").first().then(() => true).catch(() => false);
    return json({ status: "ok", service: "EPICORE API", version: "2.0.0", database: dbOk, football_api: !!env.API_FOOTBALL_KEY, football_api_note: "configured != verified; check /admin/status", at: nowIso() });
  }
  if (path === "/api/meta" && GET) return json({ model: { id: MODEL_VERSION_ID, description: MODEL_CONFIG.description, weights: MODEL_CONFIG.weights, thresholds: MODEL_CONFIG.thresholds, minHistoryForSignal: MODEL_CONFIG.minHistoryForSignal, minFairOddsForSignal: MODEL_CONFIG.minFairOddsForSignal, absenceTreatment: MODEL_CONFIG.absenceTreatment, concepts: MODEL_CONFIG.concepts, valueBet: valueConfig(env).valueBet }, markets: ["1X2", "TOTAL_GOALS", "BTTS", "TOTAL_CORNERS"], quotaLimits: LIMITS });
  if (path === "/api/competitions" && GET) return json({ competitions: await repo.listCompetitions(db, { activeOnly: q("all") !== "1" }) });
  if (path === "/api/countries" && GET) return json({ countries: await repo.listCountries(db) });
  if ((path === "/api/matches" || path === "/db/matches") && GET) {
    const matches = await repo.listMatches(db, { from: optIso(q("from"), "from") ?? new Date(Date.now() - 864e5).toISOString(), to: optIso(q("to"), "to") ?? (q("from") ? null : new Date(Date.now() + 14 * 864e5).toISOString()), competition: optId(q("competition"), "competition"), country: optText(q("country"), "country"), status: optId(q("status"), "status"), q: optText(q("q"), "q", 60), limit: optInt(q("limit"), "limit", 1, 300), order: q("order") === "desc" ? "desc" : "asc" });
    return json({ matches });
  }
  if (path === "/db/competitions" && GET) return json({ competitions: await repo.listCompetitions(db, { activeOnly: false }) });
  let m;
  if ((m = /^\/api\/matches\/([^/]+)$/.exec(path)) && GET) {
    const d = await repo.matchDetail(db, decodeURIComponent(m[1]));
    if (!d) throw new HttpError(404, "match_not_found", "Match not found");
    return json(d);
  }
  if (path === "/api/signals" && GET) {
    const ev = q("evaluated");
    return json({ signals: await repo.listSignals(db, { from: optIso(q("from"), "from"), to: optIso(q("to"), "to"), market: optId(q("market"), "market"), level: ["A", "B"].includes(q("level")) ? q("level") : null, competition: optId(q("competition"), "competition"), country: optText(q("country"), "country"), q: optText(q("q"), "q", 60), sort: q("sort"), evaluated: ev === "1" ? true : ev === "0" ? false : undefined, limit: optInt(q("limit"), "limit", 1, 300) }) });
  }
  if (path === "/api/value-bets" && GET) return json({ concept: "Value Bet = EV (probability x real market odds - 1) >= minEdge; independent of Signal.", min_edge: valueConfig(env).valueBet.minEdge, value_bets: await repo.listValueBets(db, { from: nowIso(), limit: optInt(q("limit"), "limit", 1, 300) }) });
  if (path === "/api/ranking" && GET) return json({ signals: await repo.listSignals(db, { from: nowIso(), evaluated: false, sort: "score", limit: 30 }) });
  if (path === "/api/signals/history" && GET) return json({ signals: await repo.listSignals(db, { to: nowIso(), sort: "time_desc", market: optId(q("market"), "market"), level: ["A", "B"].includes(q("level")) ? q("level") : null, competition: optId(q("competition"), "competition"), limit: optInt(q("limit"), "limit", 1, 300) ?? 150 }) });
  if (path === "/api/performance" && GET) {
    const rows = await repo.predictionOutcomes(db, { limit: 5000, competitionId: optId(q("competition"), "competition") });
    const bt = await repo.latestBacktest(db);
    let backtest = null;
    try { backtest = bt ? { id: bt.id, created_at: bt.created_at, reliable: !!bt.reliable, notes: bt.notes, metrics: JSON.parse(bt.metrics_json) } : null; } catch { backtest = null; }
    const vbs = M.valueBetStats(await repo.valueBetOutcomes(db, { limit: 1000 }));
    return json({ live: performance(rows), valueBets: { ...vbs, note: vbs.bets ? "Odds are the real market medians recorded at analysis time; closing odds are not collected, so CLV is null." : "no_settled_value_bets" }, backtest, notice: "Live metrics come only from stored predictions with recorded real results. Small samples are flagged and not reliable." });
  }

  // ---------------------------------------------------------------- admin
  if (path.startsWith("/admin/")) {
    await requireAdmin(request, env, db);
    if (path === "/admin/status" && GET) {
      const day = new Date().toISOString().slice(0, 10);
      return json({ overview: await repo.adminOverview(db, day), quota: await quotaStatus(db, day), secrets: { API_FOOTBALL_KEY: !!env.API_FOOTBALL_KEY, EPICORE_ADMIN_TOKEN: true }, d1_query_limit: Number(env.D1_QUERY_LIMIT) || 45, target_competitions: TARGET_COMPETITIONS.map((t) => t.label) });
    }
    if (path === "/admin/schema-check" && GET) return json(await schemaCheck(db));
    if (path === "/admin/competitions" && GET) return json({ competitions: await repo.listCompetitions(db, { activeOnly: false }) });
    if (path === "/admin/countries" && GET) return json({ countries: await repo.listCountries(db) });
    if (!POST) throw new HttpError(405, "method_not_allowed", "Use POST");
    const b = await body(request);

    if (path === "/admin/sync-leagues") {
      const r = await syncLeagues(env, db, { country: optText(b.country, "country"), season: optInt(b.season, "season", 1990, 2100) }, { kind: "manual", fetchImpl });
      return json({ ok: true, ...r });
    }
    if (path === "/admin/competitions") {
      const c = await repo.findCompetition(db, optId(b.competition ?? b.id ?? b.provider_id, "competition") ?? "");
      if (!c) throw new HttpError(404, "competition_not_found", "Competition not found; run sync-leagues first");
      const tier = optInt(b.tier, "tier", 1, 3);
      const cov = b.coverage_status == null ? null : (need(["active", "limited", "disabled"].includes(b.coverage_status), "coverage_status invalid"), b.coverage_status);
      const before = await repo.setCompetitionState(db, c.id, { isActive: b.is_active == null ? null : !!b.is_active, tier, coverageStatus: cov });
      await repo.audit(db, { entityType: "competition", entityId: c.id, action: "update_state", oldValue: before, newValue: { is_active: b.is_active, tier, coverage_status: cov }, source: "admin" });
      return json({ ok: true, id: c.id });
    }
    if (path === "/admin/resolve-defaults") return json({ ok: true, ...(await resolveDefaultCompetitions(db)) });
    if (path === "/admin/sync-fixtures") {
      const c = await repo.findCompetition(db, optId(b.competition ?? b.league ?? b.provider_id, "competition") ?? "");
      if (!c) throw new HttpError(404, "competition_not_found", "Competition not found; run sync-leagues first");
      const season = optInt(b.season, "season", 1990, 2100);
      const cs = (await repo.competitionsForSync(db)).find((x) => x.id === c.id);
      const r = await syncCompetitionFixtures(env, db, { id: c.id, provider_id: c.provider_id, season: cs?.season }, { season, kind: "manual", force: !!b.force, fetchImpl });
      return json({ ok: true, ...r });
    }
    if (path === "/admin/lineup-scan") {
      const match = await repo.getMatch(db, optId(b.match_id ?? b.fixture_id, "match_id") ?? "");
      if (!match) throw new HttpError(404, "match_not_found", "match not found in D1");
      if (match.analyzed_at) return json({ ok: true, skipped: true, reason: "already_analyzed" });
      if (!["NS", "TBD"].includes(match.status) || new Date(match.kickoff_at) <= new Date()) return json({ ok: true, skipped: true, reason: "kickoff_passed" });
      const r = await scanLineups(env, db, { match_id: match.id, provider_fixture_id: match.provider_fixture_id, kickoff_at: match.kickoff_at }, { kind: "manual", fetchImpl });
      return json({ ok: true, ...r, analysis_started: false, note: "Analysis runs from the scheduler or POST /admin/run-analysis; it is never started by a lineup scan." });
    }
    if (path === "/admin/run-analysis") {
      const r = await analyzeOne(env, db, optId(b.match_id, "match_id") ?? "", { kind: "manual", fetchImpl });
      return json({ ok: true, ...r });
    }
    if (path === "/admin/run-cron") {
      const only = b.only == null ? null : (need(["plan", "lineups", "analysis", "results", "evaluate", "sync", "stats"].includes(b.only), "unknown task"), b.only);
      return json({ ok: true, report: await runTick(env, db, { fetchImpl, only }) });
    }
    if (path === "/admin/evaluate") {
      const r1 = await updateResults(env, db, { kind: "manual", fetchImpl });
      return json({ ok: true, results: r1, evaluation: await evaluateSignals(db) });
    }
    if (path === "/admin/backtest") {
      const competitionId = optId(b.competition, "competition");
      const matches = await repo.finishedMatchesForBacktest(db, { competitionId, from: optIso(b.from, "from"), to: optIso(b.to, "to"), limit: optInt(b.limit, "limit", 50, 3000) ?? 3000 });
      const result = runBacktest(matches);
      await repo.ensureModelVersion(db, MODEL_CONFIG);
      const id = await repo.saveBacktestRun(db, { modelVersionId: MODEL_VERSION_ID, config: { competitionId, from: b.from ?? null, to: b.to ?? null, matches: matches.length }, metrics: result, reliable: result.reliable, notes: result.message });
      let applied = 0;
      if (b.apply === true) {
        if (!result.reliable && b.force !== true) return json({ ok: true, id, applied: 0, refused: "calibration_not_applied_because_evaluation_not_reliable", result });
        applied = await repo.saveCalibrations(db, MODEL_VERSION_ID, result.calibration, { trainFrom: result.split.train.from, trainTo: result.split.train.to, valFrom: result.split.validation.from, valTo: result.split.validation.to }, `backtest:${id}`);
        await repo.audit(db, { entityType: "model_calibration", entityId: MODEL_VERSION_ID, action: "apply_calibration", newValue: { backtest: id, groups: applied }, source: "admin" });
      }
      return json({ ok: true, id, applied, result });
    }
    throw new HttpError(404, "not_found", "Unknown admin endpoint");
  }
  throw new HttpError(404, "not_found", `No route for ${request.method} ${path}`);
}
