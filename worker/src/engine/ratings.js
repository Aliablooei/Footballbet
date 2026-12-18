import { clamp } from "../lib/util.js";

export const RATING_CFG = { decay: 0.06, kAll: 4, kVenue: 5, rateMin: 0.15, rateMax: 4.0, maxHistory: 20, baselinePriorN: 20, defaultBaseline: { home: 1.45, away: 1.15 } };

/** League baseline (goals per home/away team per match), shrunk toward defaults when samples are few. */
export function leagueBaseline(matches, cfg = RATING_CFG) {
  const n = matches.length;
  const sh = matches.reduce((s, m) => s + m.homeGoals, 0);
  const sa = matches.reduce((s, m) => s + m.awayGoals, 0);
  const k = cfg.baselinePriorN;
  return {
    home: (sh + k * cfg.defaultBaseline.home) / (n + k),
    away: (sa + k * cfg.defaultBaseline.away) / (n + k),
    n,
  };
}

const weights = (len, decay) => Array.from({ length: len }, (_, i) => Math.exp(-decay * i));

/**
 * Venue-normalised, recency-weighted, shrunk attack/defence multipliers for one team.
 * hist: most-recent-first [{gf, ga, isHome}] strictly BEFORE the target match.
 * base: {home, away} average rate per team per match at each venue.
 */
export function teamStrength(hist, base, venueIsHome, cfg = RATING_CFG) {
  const h = hist.slice(0, cfg.maxHistory);
  const w = weights(h.length, cfg.decay);
  // EXPERIMENTAL (off unless cfg.opponentAdjust): rows may carry opponent-adjusted observations (adjAtt/adjDef), computed from
  // the opponent's strength as known BEFORE that match. The production model does not enable this (see engine/experiments.js).
  const adj = cfg.opponentAdjust === true;
  const att = (x) => (adj && x.adjAtt != null ? x.adjAtt : x.gf / (x.isHome ? base.home : base.away));
  const def = (x) => (adj && x.adjDef != null ? x.adjDef : x.ga / (x.isHome ? base.away : base.home));
  const agg = (rows, ws, f, prior, k) => (rows.reduce((s, x, i) => s + ws[i] * f(x), 0) + k * prior) / (ws.reduce((s, v) => s + v, 0) + k);
  const attAll = agg(h, w, att, 1, cfg.kAll);
  const defAll = agg(h, w, def, 1, cfg.kAll);
  const idx = h.map((x, i) => i).filter((i) => h[i].isHome === venueIsHome);
  const vh = idx.map((i) => h[i]);
  const vw = idx.map((i) => w[i]);
  return {
    att: agg(vh, vw, att, attAll, cfg.kVenue),
    def: agg(vh, vw, def, defAll, cfg.kVenue),
    attAll, defAll,
    n: h.length,
    nVenue: vh.length,
    goalsFor: h.reduce((s, x) => s + x.gf, 0),
  };
}

/** Expected rates for the two sides of a fixture (used for goals and, with other inputs, corners). */
export function estimateRates(homeHist, awayHist, base, cfg = RATING_CFG) {
  const H = teamStrength(homeHist, base, true, cfg);
  const A = teamStrength(awayHist, base, false, cfg);
  const home = clamp(base.home * H.att * A.def, cfg.rateMin, cfg.rateMax);
  const away = clamp(base.away * A.att * H.def, cfg.rateMin, cfg.rateMax);
  return { home, away, H, A };
}
