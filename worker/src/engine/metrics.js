import { clamp, median } from "../lib/util.js";

const EPS = 1e-9;
/** items: [{p, y}] for binary; [{probs:[], y:index}] for multi. */
export function brier(items, multi = false) {
  if (!items.length) return null;
  return items.reduce((s, it) => s + (multi ? it.probs.reduce((a, p, k) => a + (p - (k === it.y ? 1 : 0)) ** 2, 0) : (it.p - it.y) ** 2), 0) / items.length;
}
export function logLoss(items, multi = false) {
  if (!items.length) return null;
  return items.reduce((s, it) => s + (multi ? -Math.log(Math.max(it.probs[it.y], EPS)) : -(it.y ? Math.log(clamp(it.p, EPS, 1)) : Math.log(clamp(1 - it.p, EPS, 1)))), 0) / items.length;
}
export function accuracy(items, multi = false) {
  if (!items.length) return null;
  return items.filter((it) => (multi ? it.probs.indexOf(Math.max(...it.probs)) === it.y : (it.p >= 0.5) === (it.y === 1))).length / items.length;
}
export function calibrationBins(pairs, bins = 10) {
  const b = Array.from({ length: bins }, (_, i) => ({ from: i / bins, to: (i + 1) / bins, n: 0, meanP: 0, rate: 0 }));
  for (const { p, y } of pairs) { const i = Math.min(bins - 1, Math.floor(p * bins)); b[i].n++; b[i].meanP += p; b[i].rate += y; }
  return b.map((x) => ({ ...x, meanP: x.n ? x.meanP / x.n : null, rate: x.n ? x.rate / x.n : null }));
}

/** Closing Line Value: mean(takenOdds/closingOdds - 1). Needs real taken AND closing odds; otherwise null. */
export function clv(rows) {
  const ok = rows.filter((r) => r.taken > 1 && r.closing > 1);
  if (!ok.length) return { value: null, n: 0, note: "no_closing_odds" };
  return { value: ok.reduce((s, r) => s + (r.taken / r.closing - 1), 0) / ok.length, n: ok.length };
}
/** Hypothetical flat-stake ROI at real market odds only; never at fair odds. */
export function roi(rows) {
  const ok = rows.filter((r) => r.odds > 1);
  if (!ok.length) return { value: null, n: 0, note: "no_market_odds" };
  const profit = ok.reduce((s, r) => s + (r.won ? r.odds - 1 : -1), 0);
  return { value: profit / ok.length, n: ok.length, profit };
}
export const medianOdds = (rows) => median(rows.map((r) => r.odds));

/**
 * Value-bet performance from REAL market odds only (flat 1-unit stake). rows: [{kickoff, market, level, odds, won}].
 * Yield == ROI under flat staking (profit / staked), reported once as `roi`. Max drawdown is in stake units on the
 * chronological cumulative profit curve. Returns nulls (never invented numbers) when there are no qualifying rows.
 */
export function valueBetStats(rows, { minReliable = 100 } = {}) {
  const ok = rows.filter((r) => r.odds > 1 && typeof r.won === "boolean").sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
  const pack = (xs) => {
    if (!xs.length) return { bets: 0, wins: 0, hitRate: null, profit: null, roi: null };
    const wins = xs.filter((x) => x.won).length, profit = xs.reduce((s, x) => s + (x.won ? x.odds - 1 : -1), 0);
    return { bets: xs.length, wins, hitRate: wins / xs.length, profit, roi: profit / xs.length };
  };
  let cum = 0, peak = 0, dd = 0;
  for (const r of ok) { cum += r.won ? r.odds - 1 : -1; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  const group = (key) => Object.fromEntries([...new Set(ok.map((r) => r[key]).filter((v) => v != null))].map((k) => [k, pack(ok.filter((r) => r[key] === k))]));
  return { ...pack(ok), staked: ok.length, yieldDefinition: "profit / total staked, flat 1-unit stake on SETTLED bets only (equals ROI under flat staking); void, cancelled and unsettled bets are excluded", yield: ok.length ? pack(ok).profit / ok.length : null, maxDrawdown: ok.length ? dd : null, byMarket: group("market"), byLevel: group("level"), reliable: ok.length >= minReliable, note: ok.length >= minReliable ? null : "sample_too_small", clv: { value: null, note: "closing_odds_not_collected" } };
}
