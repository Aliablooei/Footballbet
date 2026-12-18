// Controlled, leakage-safe experiments on the temporal backtest. NOTHING here changes the production model:
// a candidate is only ever reported as `accepted` when it measurably beats the current model on the TEST block.
import { runBacktest } from "./backtest.js";

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
function paired(candidate, current, key) {
  const cur = new Map(current.map((r) => [r.id, r[key]]));
  const d = candidate.filter((r) => cur.has(r.id)).map((r) => r[key] - cur.get(r.id)); // negative = candidate better (lower log-loss)
  const n = d.length;
  if (n < 2) return { n, meanDiff: null, se: null, z: null };
  const m = mean(d), v = d.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1), se = Math.sqrt(v / n);
  return { n, meanDiff: m, se, z: se > 0 ? m / se : 0 };
}

/**
 * Opponent-strength adjustment (separately for attack and defence): every historical observation is divided by the
 * opponent's defence/attack multiplier AS KNOWN BEFORE THAT MATCH. Compared with the current model on the same
 * matches, same split, same calibration protocol, using paired per-match log-loss differences on the TEST block.
 * Acceptance rule (all required): test block reliable (>= minTestForReliable), 1X2 log-loss improves with |z| >= 2,
 * and neither goals-totals nor BTTS log-loss gets significantly worse (z < 2).
 */
export function compareOpponentAdjustment(matches, o = {}) {
  const common = { ...o, perMatch: true };
  const current = runBacktest(matches, { ...common, opponentAdjust: false });
  const candidate = runBacktest(matches, { ...common, opponentAdjust: true });
  const minTest = current.config.minTestForReliable;
  const stats = { "1X2": paired(candidate.perMatch, current.perMatch, "ll1x2"), TOTAL_GOALS: paired(candidate.perMatch, current.perMatch, "llGoals"), BTTS: paired(candidate.perMatch, current.perMatch, "llBtts") };
  const reasons = [];
  if (current.split.test.n < minTest) reasons.push(`test_set_too_small:${current.split.test.n}<${minTest}`);
  if (!(stats["1X2"].meanDiff < 0 && stats["1X2"].z <= -2)) reasons.push("no_significant_1X2_improvement");
  for (const m of ["TOTAL_GOALS", "BTTS"]) if (stats[m].z != null && stats[m].z >= 2) reasons.push(`significantly_worse:${m}`);
  const accepted = reasons.length === 0;
  const pick = (r) => ({ "1X2": r.metrics.calibrated["1X2"].logLoss, TOTAL_GOALS: r.metrics.calibrated.TOTAL_GOALS.logLoss, BTTS: r.metrics.calibrated.BTTS.logLoss, brier1x2: r.metrics.calibrated["1X2"].brier });
  return {
    candidate: "opponent-adjusted attack/defence (online, past-only)", testN: current.split.test.n,
    current: pick(current), adjusted: pick(candidate), paired: stats, accepted, reasons,
    decision: accepted ? "candidate_measurably_better_on_temporal_test" : "keep_current_model",
  };
}
