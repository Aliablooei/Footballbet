import { clamp, median, round } from "../lib/util.js";
import { scoreGrid, marketsFromGrid, GOAL_LINES, overProbFromDist } from "./poisson.js";
import { estimateRates, RATING_CFG } from "./ratings.js";
import { corners as cornersModel, DEFAULT_CORNER_LINES } from "./corners.js";
import { applyBinary, applyMulti } from "./calibration.js";
import * as S from "./scoring.js";
import { VALUE_CFG, evaluateValueBet } from "./value.js";

export const MODEL_VERSION_ID = "epicore-poisson-1.0.0";
export const MODEL_CONFIG = {
  id: MODEL_VERSION_ID,
  description: "Independent Poisson goals model with venue-normalised shrunk team strengths, dedicated negative-binomial corners model, temperature calibration and multi-factor signal score.",
  ratings: RATING_CFG,
  // Corner probabilities are published for information only: there is no backtest on real historical corner data,
  // so corner SIGNALS and corner VALUE BETS are disabled until one exists (set true only after such a validation).
  cornerMarketValidated: false,
  minHistoryForPredictions: 5,
  minHistoryForSignal: 10,
  minFairOddsForSignal: 1.15,
  stabilityShift: 0.10,
  valueBet: VALUE_CFG,
  weights: S.WEIGHTS,
  thresholds: { signal: S.SIGNAL_THRESHOLD, levelA: S.LEVEL_A },
  concepts: "Prediction = model probability; Signal = statistical quality (score, no odds needed); Value Bet = EV = p x REAL market odds - 1 >= valueBet.minEdge with sane odds/margin. Independent.",
  absenceTreatment: "Absences reduce lineup quality (uncertainty); they do NOT shift expected goals (no validated player-impact model).",
};

export const marketGroup = (market) => market; // groups: 1X2 | TOTAL_GOALS | BTTS | TOTAL_CORNERS

export function goalProbabilities(xgH, xgA) {
  const m = marketsFromGrid(scoreGrid(xgH, xgA), GOAL_LINES);
  const out = { "1X2|HOME": m.home, "1X2|DRAW": m.draw, "1X2|AWAY": m.away, "BTTS|YES": m.btts };
  for (const l of GOAL_LINES) out[`TOTAL_GOALS|OVER_${l}`] = m.over[l];
  return out;
}

const relSE = (count) => 1 / Math.sqrt(Math.max(4, count));
const maxDelta = (base, scenarios, key) => Math.max(0, ...scenarios.map((s) => Math.abs(s[key] - base[key])));

export function medianOddsFor(rows, market, selection) {
  const r = (rows || []).filter((x) => x.market === market && x.selection === selection);
  if (!r.length) return null;
  return { odds: median(r.map((x) => x.odds)), bookmakers: r.length };
}

function cornerLinesFromOdds(rows) {
  const lines = new Set();
  for (const r of rows || []) if (r.market === "TOTAL_CORNERS") { const m = /_(\d+(?:\.\d+)?)$/.exec(r.selection); if (m) lines.add(Number(m[1])); }
  return [...lines].sort((a, b) => a - b);
}

/**
 * Pure analysis of one match. No I/O, no clock, no randomness => reproducible and unit-testable.
 * input: {homeHist, awayHist, baseline, tier, lineup:{confirmed,absences}, calibration:{[group]:{fitted,temperature,...}},
 *         history:{[market]:{n,hitRate,meanP}}, odds:[...], cornerHist:{home,away}|null}
 */
export function analyzeMatch(input, cfg = MODEL_CONFIG) {
  const { homeHist, awayHist, baseline } = input;
  const nHome = homeHist.length, nAway = awayHist.length;
  if (Math.min(nHome, nAway) < cfg.minHistoryForPredictions) {
    return { ok: false, reason: "insufficient_history", nHome, nAway, minRequired: cfg.minHistoryForPredictions };
  }
  const rates = estimateRates(homeHist, awayHist, baseline, cfg.ratings);
  const xgH = rates.home, xgA = rates.away;
  const baseRaw = goalProbabilities(xgH, xgA);
  const sh = cfg.stabilityShift;
  const stabScenarios = [[1 + sh, 1 + sh], [1 - sh, 1 - sh], [1 + sh, 1 - sh], [1 - sh, 1 + sh]].map(([a, b]) => goalProbabilities(xgH * a, xgA * b));
  const seH = 0.5 * Math.sqrt(relSE(rates.H.goalsFor) ** 2 + relSE(awayHist.reduce((s, x) => s + x.ga, 0)) ** 2);
  const seA = 0.5 * Math.sqrt(relSE(rates.A.goalsFor) ** 2 + relSE(homeHist.reduce((s, x) => s + x.ga, 0)) ** 2);
  const uncScenarios = [[1 + seH, 1 + seA], [1 - seH, 1 - seA], [1 + seH, 1 - seA], [1 - seH, 1 + seA]].map(([a, b]) => goalProbabilities(xgH * clamp(a, 0.3, 3), xgA * clamp(b, 0.3, 3)));

  const cal = input.calibration || {};
  const T = (g) => (cal[g]?.fitted ? cal[g].temperature : 1);
  const items = [];

  // --- 1X2 (multi-class calibration)
  const c3 = applyMulti([baseRaw["1X2|HOME"], baseRaw["1X2|DRAW"], baseRaw["1X2|AWAY"]], T("1X2"));
  [["HOME", c3[0]], ["DRAW", c3[1]], ["AWAY", c3[2]]].forEach(([sel, p]) =>
    items.push({ market: "1X2", selection: sel, line: null, raw: baseRaw[`1X2|${sel}`], p, key: `1X2|${sel}`, lineSource: null }));
  // --- Totals
  for (const l of GOAL_LINES) {
    const k = `TOTAL_GOALS|OVER_${l}`;
    const over = applyBinary(baseRaw[k], T("TOTAL_GOALS"));
    items.push({ market: "TOTAL_GOALS", selection: `OVER_${l}`, line: l, raw: baseRaw[k], p: over, key: k });
    items.push({ market: "TOTAL_GOALS", selection: `UNDER_${l}`, line: l, raw: 1 - baseRaw[k], p: 1 - over, key: k, flip: true });
  }
  // --- BTTS
  const yes = applyBinary(baseRaw["BTTS|YES"], T("BTTS"));
  items.push({ market: "BTTS", selection: "YES", line: null, raw: baseRaw["BTTS|YES"], p: yes, key: "BTTS|YES" });
  items.push({ market: "BTTS", selection: "NO", line: null, raw: 1 - baseRaw["BTTS|YES"], p: 1 - yes, key: "BTTS|YES", flip: true });

  // --- Corners (separate model; only with real corner data)
  const flags = [];
  let corners = { available: false, reason: "no_corner_history" };
  if (input.cornerHist) corners = cornersModel(input.cornerHist.home, input.cornerHist.away);
  const cornerScen = {};
  if (corners.available) {
    const providerLines = cornerLinesFromOdds(input.odds);
    const lines = providerLines.length ? providerLines : DEFAULT_CORNER_LINES;
    const lineSource = providerLines.length ? "provider" : "default";
    if (lineSource === "default") flags.push("corner_lines_default_no_provider_lines");
    const m = corners.expected.total;
    const se = 0.5 * relSE(corners.cornersObserved / 2);
    const scen = [1 + sh, 1 - sh, 1 + se, 1 - se].map((f) => corners.withDist(clamp(m * f, 0.5, 30)));
    for (const l of lines) {
      const over = overProbFromDist(corners.dist, l);
      const cOver = applyBinary(clamp(over, 1e-4, 1 - 1e-4), T("TOTAL_CORNERS"));
      const stab = Math.max(...scen.slice(0, 2).map((d) => Math.abs(overProbFromDist(d, l) - over)));
      const unc = Math.max(...scen.slice(2).map((d) => Math.abs(overProbFromDist(d, l) - over)));
      cornerScen[l] = { stab, unc };
      items.push({ market: "TOTAL_CORNERS", selection: `OVER_${l}`, line: l, raw: over, p: cOver, key: `C|${l}`, lineSource, cornerKey: l });
      items.push({ market: "TOTAL_CORNERS", selection: `UNDER_${l}`, line: l, raw: 1 - over, p: 1 - cOver, key: `C|${l}`, lineSource, cornerKey: l, flip: true });
    }
  } else {
    flags.push(`corners_unavailable:${corners.reason}`);
  }

  const lineup = input.lineup || { confirmed: false, absences: 0 };
  const dq = S.dataQuality({ nHome, nAway, baselineN: baseline.n ?? 0 });
  const lq = S.lineupQuality(lineup);
  const cq = S.conditionsQuality(input.tier);
  const limited = Math.min(nHome, nAway) < 10;
  if (limited) flags.push(`limited_sample:${nHome}/${nAway}`);
  for (const g of ["1X2", "TOTAL_GOALS", "BTTS"]) if (!cal[g]?.fitted) flags.push(`uncalibrated:${g}`);
  if (corners.available && !cal.TOTAL_CORNERS?.fitted) flags.push("uncalibrated:TOTAL_CORNERS");
  if (corners.available && !cfg.cornerMarketValidated) flags.push("corners_not_validated");
  if (!(input.odds || []).length) flags.push("no_market_odds");

  const predictions = items.map((it) => {
    const stabDelta = it.cornerKey != null ? cornerScen[it.cornerKey].stab : maxDelta(baseRaw, stabScenarios, it.key);
    const uncDelta = it.cornerKey != null ? cornerScen[it.cornerKey].unc : maxDelta(baseRaw, uncScenarios, it.key);
    const comp = {
      probability: S.probabilityStrength(it.p, it.market),
      data: dq, lineup: lq, conditions: cq,
      stability: 1 - clamp(stabDelta / 0.12, 0, 1),
      uncertainty: 1 - clamp(uncDelta / 0.15, 0, 1),
      calibration: S.calibrationQuality(cal[it.market]),
      history: S.historyQuality(input.history?.[it.market]),
    };
    const { score, components } = S.computeScore(comp);
    const confidence = S.computeConfidence(comp);
    const fairOdds = 1 / it.p;
    const mo = medianOddsFor(input.odds, it.market, it.selection);
    const level = S.signalLevel(score);
    const reasons = [];
    if (!lineup.confirmed) reasons.push("lineups_not_confirmed");
    if (Math.min(nHome, nAway) < cfg.minHistoryForSignal) reasons.push("history_below_minimum");
    if (fairOdds < cfg.minFairOddsForSignal) reasons.push("fair_odds_too_low");
    if (it.market === "TOTAL_CORNERS" && it.lineSource !== "provider") reasons.push("corner_line_not_from_provider");
    if (it.market === "TOTAL_CORNERS" && !cfg.cornerMarketValidated) reasons.push("corner_market_not_validated");
    return {
      market: it.market, selection: it.selection, line: it.line, lineSource: it.lineSource ?? null,
      probabilityRaw: round(it.raw, 6), probability: round(it.p, 6), fairOdds: round(fairOdds, 4), confidence,
      score, level, components,
      marketOdds: mo ? round(mo.odds, 3) : null, bookmakers: mo?.bookmakers ?? 0,
      edge: null, // filled below from the validated value-bet EV (null unless a valid complete bookmaker market exists)
      valueBet: (() => {
        const vb = evaluateValueBet(it.p, input.odds, it.market, it.selection, { ...VALUE_CFG, ...(cfg.valueBet || {}) }, input.asOf ?? null);
        if (it.market === "TOTAL_CORNERS" && !cfg.cornerMarketValidated) { vb.blockedBy.push("corner_market_not_validated"); vb.isValue = false; }
        return vb;
      })(),
      signal: level != null && reasons.length === 0,
      signalBlockedBy: level != null ? reasons : [],
    };
  });
  for (const p of predictions) p.edge = p.valueBet.ev;
  predictions.sort((a, b) => b.score - a.score);
  return {
    ok: true, modelVersion: cfg.id,
    xg: { home: round(xgH, 4), away: round(xgA, 4) },
    corners: corners.available ? { expectedTotal: round(corners.expected.total, 3), dispersion: round(corners.dispersion, 2), nHome: corners.nHome, nAway: corners.nAway } : { available: false, reason: corners.reason, nHome: corners.nHome, nAway: corners.nAway },
    sample: { nHome, nAway, baselineN: baseline.n ?? 0, limited },
    baseline: { home: round(baseline.home, 4), away: round(baseline.away, 4) },
    flags, predictions,
  };
}
