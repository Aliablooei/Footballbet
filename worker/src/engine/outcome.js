/** Settles a market selection from a final score (and total corners where relevant). Returns true/false, or null if undecidable. */
export function settle(market, selection, hg, ag, cornersTotal = null) {
  if (hg == null || ag == null) return null;
  if (market === "1X2") return selection === "HOME" ? hg > ag : selection === "DRAW" ? hg === ag : selection === "AWAY" ? hg < ag : null;
  if (market === "BTTS") return selection === "YES" ? hg > 0 && ag > 0 : selection === "NO" ? !(hg > 0 && ag > 0) : null;
  const m = /^(OVER|UNDER)_(\d+(?:\.\d+)?)$/.exec(selection || "");
  if (!m) return null;
  const line = Number(m[2]);
  if (line % 1 === 0) return null; // integer lines can push; not supported
  let total;
  if (market === "TOTAL_GOALS") total = hg + ag;
  else if (market === "TOTAL_CORNERS") { if (cornersTotal == null) return null; total = cornersTotal; }
  else return null;
  return m[1] === "OVER" ? total > line : total < line;
}

/** Per-market hit-rate vs mean predicted probability, from real settled predictions (feeds the 'history' score component). */
export function marketHistory(rows) {
  const acc = {};
  for (const r of rows) {
    const won = settle(r.market, r.selection, r.home_score, r.away_score, r.corner_rows >= 2 ? r.corners_total : null);
    if (won == null) continue;
    const a = (acc[r.market] ||= { n: 0, hits: 0, sumP: 0 });
    a.n++; a.hits += won ? 1 : 0; a.sumP += r.probability;
  }
  return Object.fromEntries(Object.entries(acc).map(([m, a]) => [m, { n: a.n, hitRate: a.hits / a.n, meanP: a.sumP / a.n }]));
}
