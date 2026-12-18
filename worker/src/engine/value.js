import { median, round } from "../lib/util.js";

/**
 * VALUE BET = positive expected value against REAL market odds. It is a different concept from a Signal:
 *   Prediction : probability estimated by the model.
 *   Signal     : statistical quality / trustworthiness of that prediction (score >= threshold). Needs NO odds.
 *   Value Bet  : EV = probability x decimalOdds - 1 >= minEdge, computed ONLY from complete, fresh, per-bookmaker
 *                markets with a sane bookmaker margin. Fair odds (1/p) are NEVER used as market odds.
 *
 * Odds rows: {bookmaker, market, selection, odds, updatedAt?, capturedAt?}. Rows of one bookmaker and one market (and
 * one goals/corners line) form a SET. The margin (overround) is computed per bookmaker set, never by mixing the
 * home price of one bookmaker with the draw price of another. A set is valid only if it is complete, fresh,
 * internally time-consistent and has a margin inside [minOverround, maxOverround]. The market odds used for the EV are
 * the median of the selection's price across valid sets.
 */
export const VALUE_CFG = {
  minEdge: 0.03,          // minimum EV margin (configurable; env VALUE_MIN_EDGE)
  minOdds: 1.2,           // ignore degenerate prices
  maxOdds: 15,            // very long prices make EV dominated by probability error
  minBookmakers: 1,       // valid complete bookmaker sets required
  minOverround: 1.0,      // sum(1/odds) < 1 means inconsistent data (or arbitrage): never trusted
  maxOverround: 1.15,     // a larger bookmaker margin means a stale/odd market
  maxOddsAgeMinutes: 360, // odds older than this at analysis time are rejected
  maxSetSkewMinutes: 30,  // max time difference between the prices of one bookmaker set
};

/** Selections that together make a complete market with the given one, or null if unknown. */
export function complementSelections(market, selection) {
  if (market === "1X2") return ["HOME", "DRAW", "AWAY"];
  if (market === "BTTS") return ["YES", "NO"];
  const m = /^(OVER|UNDER)_(\d+(?:\.\d+)?)$/.exec(selection || "");
  if ((market === "TOTAL_GOALS" || market === "TOTAL_CORNERS") && m) return [`OVER_${m[2]}`, `UNDER_${m[2]}`];
  return null;
}

const tOf = (r) => { const t = Date.parse(r.updatedAt ?? r.capturedAt); return Number.isFinite(t) ? t : null; };
// Only real numbers (or non-blank numeric strings) > 1: null, undefined, '', whitespace, booleans, arrays are NOT odds.
const validOdds = (x) => (typeof x === "number" ? Number.isFinite(x) && x > 1 : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) && Number(x) > 1);
// A bookmaker must have a usable name/id; anonymous rows can never form a set.
const validBook = (b) => (typeof b === "string" ? b.trim() !== "" : typeof b === "number" && Number.isFinite(b));

/**
 * Builds the per-bookmaker sets for one market/line. Returns {sets:[{bookmaker, odds:{sel:x}, overround, t0, t1, reasons:[]}], anyRows}.
 * Duplicate prices of the same bookmaker+selection: the latest (by time) wins; identical timestamps with different
 * prices are ambiguous and make the set invalid.
 */
export function bookmakerSets(rows, market, selection) {
  const sels = complementSelections(market, selection);
  if (!sels) return { sets: [], anyRows: false, sels: null };
  const mine = (rows || []).filter((r) => r && r.market === market && sels.includes(r.selection) && validBook(r.bookmaker));
  const byBook = new Map();
  for (const r of mine) { const k = String(r.bookmaker).trim(); (byBook.get(k) || byBook.set(k, []).get(k)).push(r); }
  const sets = [];
  for (const [bookmaker, list] of byBook) {
    const reasons = [], pick = {};
    for (const sel of sels) {
      const c = list.filter((r) => r.selection === sel && validOdds(r.odds));
      if (!c.length) { reasons.push("incomplete"); continue; }
      const times = c.map(tOf);
      const best = c.reduce((a, b) => ((tOf(b) ?? -Infinity) > (tOf(a) ?? -Infinity) ? b : a));
      const ties = c.filter((r) => tOf(r) === tOf(best) && Number(r.odds) !== Number(best.odds));
      if (ties.length) reasons.push("conflicting_duplicates");
      pick[sel] = best; void times;
    }
    const ok = sels.every((s) => pick[s]);
    const ts = ok ? sels.map((s) => tOf(pick[s])) : [];
    sets.push({
      bookmaker, reasons, complete: ok, odds: ok ? Object.fromEntries(sels.map((s) => [s, Number(pick[s].odds)])) : null,
      overround: ok ? sels.reduce((a, s) => a + 1 / Number(pick[s].odds), 0) : null,
      t0: ok && ts.every((x) => x != null) ? Math.min(...ts) : null, t1: ok && ts.every((x) => x != null) ? Math.max(...ts) : null,
    });
  }
  return { sets, anyRows: mine.length > 0, sels };
}

/** Median per-bookmaker-set overround of a complete market (null when no bookmaker quotes the whole market). */
export function marketOverround(rows, market, selection) {
  const { sets } = bookmakerSets(rows, market, selection);
  const o = sets.filter((s) => s.complete).map((s) => s.overround);
  return o.length ? median(o) : null;
}

export function evaluateValueBet(prob, rows, market, selection, cfg = VALUE_CFG, asOf = null) {
  const blockedBy = [];
  const out = { isValue: false, ev: null, minEdge: cfg.minEdge, marketOdds: null, bestOdds: null, bookmakers: 0, overround: null, impliedProb: null, noVigProb: null, oddsUpdatedAt: null, blockedBy };
  const { sets, anyRows } = bookmakerSets(rows, market, selection);
  if (!anyRows || !(rows || []).some((r) => r && validBook(r.bookmaker) && r.market === market && r.selection === selection && validOdds(r.odds))) { blockedBy.push("no_market_odds"); return out; }
  const now = asOf == null ? null : Date.parse(asOf);
  const valid = [], rej = new Set();
  for (const s of sets) {
    if (!s.complete || s.reasons.length) { rej.add(s.reasons.includes("conflicting_duplicates") ? "odds_conflicting_duplicates" : "no_complete_bookmaker_set"); continue; }
    if (s.t0 == null || now == null || !Number.isFinite(now)) { rej.add("odds_time_unknown"); continue; }
    if (s.t1 > now + 60000) { rej.add("odds_time_in_future"); continue; }
    if (now - s.t1 > cfg.maxOddsAgeMinutes * 60000) { rej.add("odds_stale"); continue; }
    if ((s.t1 - s.t0) / 60000 > cfg.maxSetSkewMinutes) { rej.add("odds_time_skew"); continue; }
    if (s.overround < cfg.minOverround) { rej.add("overround_below_1"); continue; }
    if (s.overround > cfg.maxOverround) { rej.add("market_margin_too_high"); continue; }
    valid.push(s);
  }
  if (!valid.length) { blockedBy.push(...(rej.size ? [...rej] : ["no_complete_bookmaker_set"])); return out; }
  if (valid.length < cfg.minBookmakers) { blockedBy.push("too_few_bookmakers"); out.bookmakers = valid.length; return out; }
  const sel = valid.map((s) => s.odds[selection]);
  const mo = median(sel);
  out.marketOdds = round(mo, 3); out.bestOdds = round(Math.max(...sel), 3); out.bookmakers = valid.length;
  out.overround = round(median(valid.map((s) => s.overround)), 4);
  out.noVigProb = round(median(valid.map((s) => (1 / s.odds[selection]) / s.overround)), 4);
  out.impliedProb = round(1 / mo, 4);
  out.oddsUpdatedAt = new Date(Math.max(...valid.map((s) => s.t1))).toISOString();
  if (mo < cfg.minOdds || mo > cfg.maxOdds) blockedBy.push("odds_out_of_range");
  if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) blockedBy.push("probability_invalid");
  else {
    out.ev = round(prob * mo - 1, 4);
    if (!(out.ev > 0)) blockedBy.push("ev_not_positive");
    else if (out.ev < cfg.minEdge) blockedBy.push("edge_below_minimum");
  }
  out.isValue = blockedBy.length === 0;
  return out;
}
