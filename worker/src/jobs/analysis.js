import * as repo from "../db/repo.js";
import { createProvider } from "../lib/provider.js";
import { analyzeMatch, MODEL_CONFIG, MODEL_VERSION_ID } from "../engine/model.js";
import { leagueBaseline } from "../engine/ratings.js";
import { marketHistory } from "../engine/outcome.js";
import { HttpError, nowIso } from "../lib/util.js";
import { VALUE_CFG } from "../engine/value.js";

/** Value-bet thresholds are configurable (env VALUE_MIN_EDGE, VALUE_MAX_OVERROUND); everything else keeps the model defaults. */
export function valueConfig(env = {}) {
  const vb = { ...VALUE_CFG };
  const e = Number(env.VALUE_MIN_EDGE); if (env.VALUE_MIN_EDGE != null && env.VALUE_MIN_EDGE !== "" && Number.isFinite(e) && e > 0 && e < 1) vb.minEdge = e;
  const o = Number(env.VALUE_MAX_OVERROUND); if (env.VALUE_MAX_OVERROUND != null && env.VALUE_MAX_OVERROUND !== "" && Number.isFinite(o) && o >= 1 && o < 1.5) vb.maxOverround = o;
  return { ...MODEL_CONFIG, valueBet: vb };
}

const MAX_BOOKMAKERS = 5;
const MAX_ANALYSIS_ATTEMPTS = 3;

function limitBookmakers(rows) {
  const keep = new Set();
  for (const r of rows) { keep.add(r.bookmaker); if (keep.size >= MAX_BOOKMAKERS) break; }
  return rows.filter((r) => keep.has(r.bookmaker));
}

/**
 * Runs the one-shot analysis for a match. Preconditions (all re-checked atomically):
 * official lineups confirmed, analyzed_at NULL, kickoff not passed, status not started.
 * Idempotent: a second call (or a concurrent one) returns {skipped} and never writes anything.
 */
export async function analyzeOne(env, db, matchId, { kind = "auto", fetchImpl, now = nowIso(), breaker = null } = {}) {
  const match = await repo.getMatch(db, matchId);
  if (!match) throw new HttpError(404, "match_not_found", "Match not found");
  if (match.analyzed_at) return { skipped: "already_analyzed" };
  if (!match.lineups_confirmed) return { skipped: "lineups_not_confirmed" };
  if (!["NS", "TBD"].includes(match.status) || new Date(match.kickoff_at) <= new Date(now)) {
    await repo.markNotAnalyzed(db, match.id).catch(() => {});
    return { skipped: "kickoff_passed" };
  }
  if (!(await repo.claimForAnalysis(db, match.id))) return { skipped: "not_claimable" };

  const startedAt = nowIso();
  try {
    await repo.ensureModelVersion(db, MODEL_CONFIG);
    const provider = createProvider(env, db, { kind, fetchImpl, breaker });
    const flags = [];

    // Odds are optional: a failure or exhausted quota must never block the independent model.
    let odds = { capturedAt: null, rows: [] };
    try {
      const rows = limitBookmakers(await provider.odds(match.provider_fixture_id));
      if (rows.length) { const at = nowIso(); await repo.saveOdds(db, match.id, rows, at); odds = { capturedAt: at, rows: rows.map((r) => ({ ...r, capturedAt: at })) }; }
    } catch (e) { flags.push(`odds_unavailable:${e.code || "error"}`); }

    let absences = 0;
    if (env.ENABLE_INJURIES === "1" && breaker?.tripped) flags.push("absences_unknown:provider_rate_limited");
    else if (env.ENABLE_INJURIES === "1") try {
      const inj = await provider.injuries(match.provider_fixture_id);
      const count = (pid) => inj.filter((i) => i.teamProviderId === String(pid) && /missing/i.test(i.type || "")).length;
      absences = Math.max(count(match.home_pid), count(match.away_pid));
    } catch (e) { flags.push(`absences_unknown:${e.code || "error"}`); }
    else flags.push("absences_not_fetched");

    const [homeHist, awayHist, baseRows, homeC, awayC, calibration, outcomes] = await Promise.all([
      repo.teamHistory(db, match.home_team_id, match.kickoff_at, 20),
      repo.teamHistory(db, match.away_team_id, match.kickoff_at, 20),
      repo.baselineMatches(db, match.competition_id, match.kickoff_at, 400),
      repo.cornerHistory(db, match.home_team_id, match.kickoff_at, 20),
      repo.cornerHistory(db, match.away_team_id, match.kickoff_at, 20),
      repo.activeCalibrations(db, MODEL_VERSION_ID),
      repo.predictionOutcomes(db, { limit: 3000 }),
    ]);
    const input = {
      homeHist, awayHist, baseline: leagueBaseline(baseRows), tier: match.tier,
      asOf: odds.capturedAt ?? now, lineup: { confirmed: true, absences }, calibration, history: marketHistory(outcomes), odds: odds.rows,
      cornerHist: homeC.length || awayC.length ? { home: homeC, away: awayC } : null,
    };
    const result = analyzeMatch(input, valueConfig(env));
    if (!result.ok) {
      await repo.recordAnalysisFailure(db, match, MODEL_VERSION_ID, `${result.reason} (${result.nHome}/${result.nAway} < ${result.minRequired})`, repo.ST.FAILED);
      return { failed: result.reason, nHome: result.nHome, nAway: result.nAway };
    }
    result.flags.push(...flags);
    const snapshot = { homeHist, awayHist, baseline: input.baseline, calibration, lineup: input.lineup, oddsRows: odds.rows.length, cornerHist: { home: homeC.length, away: awayC.length } };
    const saved = await repo.persistAnalysis(db, { match, modelVersion: MODEL_VERSION_ID, result, input: snapshot, odds, absences, startedAt });
    return { analyzed: true, ...saved, flags: result.flags };
  } catch (e) {
    const attempts = await repo.bumpAnalysisAttempts(db, match.id, e.message).catch(() => MAX_ANALYSIS_ATTEMPTS);
    if (attempts >= MAX_ANALYSIS_ATTEMPTS) await repo.recordAnalysisFailure(db, match, MODEL_VERSION_ID, e.message, repo.ST.FAILED).catch(() => {});
    else await repo.releaseClaim(db, match.id, repo.ST.LINEUPS).catch(() => {});
    throw e;
  }
}
