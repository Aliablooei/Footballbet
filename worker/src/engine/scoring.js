import { clamp, round } from "../lib/util.js";

export const SIGNAL_THRESHOLD = 70;
export const LEVEL_A = 85;
export const WEIGHTS = { probability: 0.30, data: 0.15, lineup: 0.10, stability: 0.15, uncertainty: 0.05, calibration: 0.10, history: 0.10, conditions: 0.05 };
export const MIN_HISTORY_FOR_HISTORY_QUALITY = 30;

export function signalLevel(score) {
  if (!(score >= SIGNAL_THRESHOLD)) return null; // below 70 (or NaN): no signal
  return score >= LEVEL_A ? "A" : "B";
}

/** Probability mapped to a 0..1 strength above the market's neutral point. NOT the signal score. */
export function probabilityStrength(p, market) {
  const p0 = market === "1X2" ? 0.35 : 0.5;
  return clamp((p - p0) / (0.8 - p0), 0, 1);
}

export function dataQuality({ nHome, nAway, baselineN }) {
  return clamp(0.75 * Math.min(1, Math.min(nHome, nAway) / 15) + 0.25 * Math.min(1, baselineN / 150), 0, 1);
}
export function lineupQuality({ confirmed, absences = 0 }) {
  if (!confirmed) return 0;
  return clamp(1 - 0.04 * absences, 0.5, 1);
}
export const conditionsQuality = (tier) => ({ 1: 1, 2: 0.8, 3: 0.6 }[tier] ?? 0.6);

/** History quality = how well past predictions in this market matched outcomes (needs >=30 evaluated). */
export function historyQuality(stat) {
  if (!stat || stat.n < MIN_HISTORY_FOR_HISTORY_QUALITY) return 0.5; // neutral: no evidence either way
  return clamp(1 - Math.abs(stat.hitRate - stat.meanP) / 0.15, 0, 1);
}
export function calibrationQuality(cal) {
  if (!cal || !cal.fitted) return 0.35; // uncalibrated model: penalised
  const e = cal.eceAfter ?? 0.1;
  return clamp((1 - e / 0.08) * Math.min(1, cal.n / 1000), 0.2, 1);
}

export function computeScore(c) {
  const parts = {
    probability: c.probability, data: c.data, lineup: c.lineup, stability: c.stability,
    uncertainty: c.uncertainty, calibration: c.calibration, history: c.history, conditions: c.conditions,
  };
  let s = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) s += w * clamp(parts[k], 0, 1);
  return { score: round(100 * s, 2), components: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round(v, 4)])) };
}

/** Confidence = how much the estimate can be trusted. Deliberately excludes the probability itself. */
export function computeConfidence(c) {
  return round((c.data + c.lineup + c.stability + c.uncertainty + c.calibration) / 5, 4);
}
