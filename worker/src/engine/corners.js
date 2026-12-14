import { estimateRates } from "./ratings.js";
import { negBinPmf, pmfArray, overProbFromDist } from "./poisson.js";
import { clamp } from "../lib/util.js";

export const CORNER_CFG = { minMatchesPerTeam: 8, decay: 0.06, kAll: 4, kVenue: 6, rateMin: 1.0, rateMax: 10, maxHistory: 20, baselinePrior: 10, maxCorners: 40 };
export const DEFAULT_CORNER_LINES = [8.5, 9.5, 10.5, 11.5];

/**
 * Dedicated corners model (NOT derived from the goals model).
 * homeHist/awayHist: most-recent-first [{cf, ca, isHome}] containing ONLY matches where real corner data exists for both sides.
 * Returns {available:false, reason, ...} when the sample is too small — no probability is fabricated.
 */
export function corners(homeHist, awayHist, cfg = CORNER_CFG) {
  const nHome = homeHist.length, nAway = awayHist.length;
  if (nHome < cfg.minMatchesPerTeam || nAway < cfg.minMatchesPerTeam) {
    return { available: false, reason: "insufficient_corner_data", nHome, nAway, minRequired: cfg.minMatchesPerTeam };
  }
  const toRates = (hist) => hist.map((x) => ({ gf: x.cf, ga: x.ca, isHome: x.isHome }));
  const pool = [...toRates(homeHist), ...toRates(awayHist)];
  const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
  const overall = mean(pool.map((x) => x.gf));
  const hv = pool.filter((x) => x.isHome), av = pool.filter((x) => !x.isHome);
  const shrink = (xs) => (xs.reduce((s, x) => s + x.gf, 0) + cfg.baselinePrior * overall) / (xs.length + cfg.baselinePrior);
  const base = { home: shrink(hv), away: shrink(av), n: pool.length };
  const r = estimateRates(toRates(homeHist), toRates(awayHist), base, { ...cfg });
  const mTotal = r.home + r.away;
  const totals = pool.map((x) => x.gf + x.ga);
  const tm = mean(totals);
  const tv = totals.reduce((s, v) => s + (v - tm) ** 2, 0) / Math.max(1, totals.length - 1);
  // Overdispersed => negative binomial; otherwise Poisson-like (large r).
  const dispersion = tv > tm * 1.05 ? clamp((tm * tm) / (tv - tm), 2, 200) : 200;
  const dist = pmfArray((k) => negBinPmf(k, mTotal, dispersion), cfg.maxCorners);
  return {
    available: true,
    expected: { home: r.home, away: r.away, total: mTotal },
    dispersion, nHome, nAway, base, dist,
    over: (line) => overProbFromDist(dist, line),
    cornersObserved: pool.reduce((s, x) => s + x.gf, 0),
    withDist: (m) => pmfArray((k) => negBinPmf(k, m, dispersion), cfg.maxCorners),
  };
}
