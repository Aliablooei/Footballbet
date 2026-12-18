import test from "node:test";
import assert from "node:assert/strict";
import { evaluateValueBet, marketOverround, VALUE_CFG } from "../src/engine/value.js";
import { analyzeMatch } from "../src/engine/model.js";
import { valueBetStats } from "../src/engine/metrics.js";
import { valueConfig } from "../src/jobs/analysis.js";
import { rng } from "../src/lib/util.js";

const NOW = "2026-12-20T12:00:00.000Z";
const ago = (min) => new Date(Date.parse(NOW) - min * 60000).toISOString();
const book = (bookmaker, market, entries, updatedAt = ago(10)) => entries.map(([selection, odds, u]) => ({ bookmaker, market, selection, odds, updatedAt: u ?? updatedAt }));
const odds1x2 = (h, d, a, bookmaker = "A", updatedAt) => book(bookmaker, "1X2", [["HOME", h], ["DRAW", d], ["AWAY", a]], updatedAt);
const ev = (p, rows, market = "1X2", sel = "HOME", cfg = VALUE_CFG, asOf = NOW) => evaluateValueBet(p, rows, market, sel, cfg, asOf);

test("1) odds from ONE valid bookmaker: value bet with EV = p x odds - 1 and per-bookmaker margin", () => {
  const rows = odds1x2(2.2, 3.4, 3.6); // overround 1.0264
  const v = ev(0.5, rows);
  assert.equal(v.ev, 0.1); assert.equal(v.isValue, true); assert.deepEqual(v.blockedBy, []);
  assert.equal(v.bookmakers, 1); assert.equal(v.marketOdds, 2.2); assert.ok(Math.abs(v.overround - (1 / 2.2 + 1 / 3.4 + 1 / 3.6)) < 1e-4);
  assert.ok(v.noVigProb < v.impliedProb); assert.equal(v.oddsUpdatedAt, ago(10));
});

test("2) odds MIXED from several bookmakers are never combined into one margin: complete sets only", () => {
  // Home from A, draw from B, away from C: each bookmaker is incomplete -> no value bet, even though the mix would look fine
  const mixed = [...book("A", "1X2", [["HOME", 2.2]]), ...book("B", "1X2", [["DRAW", 3.4]]), ...book("C", "1X2", [["AWAY", 3.6]])];
  const m = ev(0.6, mixed);
  assert.equal(m.isValue, false); assert.deepEqual(m.blockedBy, ["no_complete_bookmaker_set"]); assert.equal(m.overround, null); assert.equal(marketOverround(mixed, "1X2", "HOME"), null);
  // a mix that would look like overround < 1 (arbitrage-like) but where each real bookmaker has a normal margin
  const A = odds1x2(2.0, 3.0, 3.2, "A"), B = odds1x2(1.8, 3.6, 4.2, "B");
  const franken = [A[0], B[1], B[2]]; // best prices cherry-picked from different books: 1/2+1/3.6+1/4.2 = 1.016 (fine) -> irrelevant
  assert.equal(ev(0.6, franken).isValue, false);
  // with two COMPLETE sets the margin is the median of the real per-bookmaker margins and the price is the median price
  const two = [...A, ...B];
  const t = ev(0.6, two);
  assert.equal(t.bookmakers, 2); assert.equal(t.marketOdds, 1.9);
  const oA = 1 / 2 + 1 / 3 + 1 / 3.2, oB = 1 / 1.8 + 1 / 3.6 + 1 / 4.2;
  assert.ok(Math.abs(t.overround - (oA + oB) / 2) < 1e-4);
  assert.equal(marketOverround(two, "1X2", "HOME") > 1, true);
  // different markets never mix: a BTTS "Yes" price cannot complete a 1X2 set
  const cross = [...book("A", "1X2", [["HOME", 2.2], ["DRAW", 3.4]]), ...book("A", "BTTS", [["YES", 3.6]])];
  assert.equal(ev(0.6, cross).isValue, false);
});

test("3) incomplete odds (a side missing, invalid price) => no value bet", () => {
  assert.deepEqual(ev(0.7, book("A", "1X2", [["HOME", 2.0], ["DRAW", 3.4]])).blockedBy, ["no_complete_bookmaker_set"]);
  assert.deepEqual(ev(0.7, [...book("A", "1X2", [["HOME", 2.0], ["DRAW", 3.4]]), { bookmaker: "A", market: "1X2", selection: "AWAY", odds: 0.9, updatedAt: ago(5) }]).blockedBy, ["no_complete_bookmaker_set"]);
  assert.deepEqual(ev(0.7, book("A", "1X2", [["HOME", "abc"], ["DRAW", 3.4], ["AWAY", 3.6]])).blockedBy, ["no_market_odds"]);
  // one complete + one incomplete bookmaker: only the complete set counts
  const r = ev(0.5, [...odds1x2(2.2, 3.4, 3.6, "A"), ...book("B", "1X2", [["HOME", 9.0]])]);
  assert.equal(r.bookmakers, 1); assert.equal(r.marketOdds, 2.2);
});

test("4) expired odds (older than maxOddsAgeMinutes at analysis time) are rejected; future-dated and undated too", () => {
  assert.deepEqual(ev(0.6, odds1x2(2.2, 3.4, 3.6, "A", ago(361))).blockedBy, ["odds_stale"]);
  assert.equal(ev(0.6, odds1x2(2.2, 3.4, 3.6, "A", ago(359))).isValue, true);
  assert.deepEqual(ev(0.6, odds1x2(2.2, 3.4, 3.6, "A", ago(-30))).blockedBy, ["odds_time_in_future"]);
  assert.deepEqual(ev(0.6, odds1x2(2.2, 3.4, 3.6, "A", null)).blockedBy, ["odds_time_unknown"]);
  assert.deepEqual(ev(0.6, odds1x2(2.2, 3.4, 3.6), "1X2", "HOME", VALUE_CFG, null).blockedBy, ["odds_time_unknown"], "no analysis time => cannot verify");
  // capture time is used when the provider gave no update time
  const cap = odds1x2(2.2, 3.4, 3.6, "A", null).map((r) => ({ ...r, capturedAt: ago(20) }));
  assert.equal(ev(0.6, cap).isValue, true);
});

test("5) odds of one bookmaker with different timestamps: skew above the limit rejects the set, a fresh complete set is used", () => {
  const skewed = book("A", "1X2", [["HOME", 2.2, ago(5)], ["DRAW", 3.4, ago(120)], ["AWAY", 3.6, ago(5)]]);
  assert.deepEqual(ev(0.6, skewed).blockedBy, ["odds_time_skew"]);
  const near = book("A", "1X2", [["HOME", 2.2, ago(5)], ["DRAW", 3.4, ago(30)], ["AWAY", 3.6, ago(5)]]);
  assert.equal(ev(0.6, near).isValue, true, "25 minutes of skew is within the limit");
  assert.equal(ev(0.6, skewed, "1X2", "HOME", { ...VALUE_CFG, maxSetSkewMinutes: 200 }).isValue, true);
  // duplicates of one bookmaker/selection: the LATEST price wins
  const dup = [...book("A", "1X2", [["HOME", 1.9, ago(60)], ["HOME", 2.2, ago(10)], ["DRAW", 3.4, ago(15)], ["AWAY", 3.6, ago(15)]])];
  assert.equal(ev(0.5, dup).marketOdds, 2.2);
  // the same instant with different prices is ambiguous
  const amb = [...odds1x2(2.2, 3.4, 3.6, "A", ago(10)), { bookmaker: "A", market: "1X2", selection: "HOME", odds: 2.5, updatedAt: ago(10) }];
  assert.deepEqual(ev(0.6, amb).blockedBy, ["odds_conflicting_duplicates"]);
});

test("6) market margin out of range: below 1 (inconsistent) or too high; each set judged on its own", () => {
  assert.deepEqual(ev(0.6, odds1x2(2.5, 4, 4.5)).blockedBy, ["overround_below_1"]);
  assert.deepEqual(ev(0.6, odds1x2(1.8, 2.6, 3.0)).blockedBy, ["market_margin_too_high"]);
  // one bad bookmaker set does not poison a good one
  const r = ev(0.5, [...odds1x2(1.8, 2.6, 3.0, "BAD"), ...odds1x2(2.2, 3.4, 3.6, "GOOD")]);
  assert.equal(r.isValue, true); assert.equal(r.bookmakers, 1); assert.equal(r.marketOdds, 2.2);
  assert.equal(valueConfig({ VALUE_MAX_OVERROUND: "1.08" }).valueBet.maxOverround, 1.08);
  assert.equal(valueConfig({ VALUE_MAX_OVERROUND: "9" }).valueBet.maxOverround, VALUE_CFG.maxOverround);
});

test("7) odds out of range (too short / too long / invalid) are never value bets", () => {
  assert.ok(ev(0.95, odds1x2(1.1, 8, 15)).blockedBy.includes("odds_out_of_range"));
  assert.ok(ev(0.5, odds1x2(40, 1.5, 3.5)).blockedBy.some((x) => ["odds_out_of_range", "market_margin_too_high", "overround_below_1"].includes(x)));
  assert.ok(ev(0.5, odds1x2(16, 1.1, 20), "1X2", "HOME").isValue === false);
  assert.deepEqual(ev(0.5, [{ bookmaker: "A", market: "1X2", selection: "HOME", odds: 0.9, updatedAt: ago(1) }]).blockedBy, ["no_market_odds"]);
});

test("8) negative EV, 9) positive EV below the minimum edge, boundary and configurable minEdge", () => {
  const rows = odds1x2(2.2, 3.4, 3.6);
  const neg = ev(0.4, rows); assert.equal(neg.ev, -0.12); assert.equal(neg.isValue, false); assert.deepEqual(neg.blockedBy, ["ev_not_positive"]);
  assert.deepEqual(ev(1 / 2.2, rows).blockedBy, ["ev_not_positive"], "EV exactly 0 is not value");
  const tiny = ev(0.46, rows); assert.equal(tiny.ev, 0.012); assert.deepEqual(tiny.blockedBy, ["edge_below_minimum"]);
  const r2 = odds1x2(2, 3.5, 4); // margin 1.0357
  assert.equal(ev(0.52, r2, "1X2", "HOME", { ...VALUE_CFG, minEdge: 0.04 }).isValue, true, "ev 0.04 == minEdge is accepted");
  assert.equal(ev(0.52, r2, "1X2", "HOME", { ...VALUE_CFG, minEdge: 0.05 }).isValue, false);
  assert.equal(valueConfig({ VALUE_MIN_EDGE: "0.07" }).valueBet.minEdge, 0.07);
  assert.equal(valueConfig({ VALUE_MIN_EDGE: "abc" }).valueBet.minEdge, VALUE_CFG.minEdge);
  assert.equal(valueConfig({ VALUE_MIN_EDGE: "5" }).valueBet.minEdge, VALUE_CFG.minEdge, "absurd values ignored");
  // invalid model probabilities never produce a value bet
  for (const p of [0, 1, -0.2, 1.4, NaN, undefined, null]) assert.ok(ev(p, rows).blockedBy.includes("probability_invalid"), String(p));
});

test("10) no odds at all => never a value bet (fair odds are not market odds)", () => {
  const v = ev(0.8, [], "1X2", "HOME");
  assert.equal(v.isValue, false); assert.deepEqual(v.blockedBy, ["no_market_odds"]); assert.equal(v.ev, null); assert.equal(v.marketOdds, null);
  assert.deepEqual(ev(0.8, undefined).blockedBy, ["no_market_odds"]);
});

test("two-way markets: both sides of the SAME line from the SAME bookmaker; other lines are separate markets", () => {
  const rows = [...book("A", "TOTAL_GOALS", [["OVER_2.5", 1.9], ["UNDER_2.5", 2.0], ["OVER_3.5", 3.0]]), ...book("B", "BTTS", [["YES", 1.8], ["NO", 2.0]])];
  assert.ok(Math.abs(marketOverround(rows, "TOTAL_GOALS", "OVER_2.5") - (1 / 1.9 + 1 / 2)) < 1e-12);
  assert.equal(marketOverround(rows, "TOTAL_GOALS", "OVER_3.5"), null);
  assert.equal(marketOverround(rows, "FOO", "BAR"), null);
  assert.equal(ev(0.6, rows, "TOTAL_GOALS", "OVER_2.5").isValue, true);
  assert.equal(ev(0.6, rows, "TOTAL_GOALS", "OVER_3.5").isValue, false);
  assert.equal(ev(0.6, rows, "BTTS", "YES").isValue, true);
});

const baseInput = () => ({ asOf: NOW,
  homeHist: Array.from({ length: 15 }, (_, i) => ({ gf: 3, ga: 0, isHome: i % 2 === 0 })),
  awayHist: Array.from({ length: 15 }, (_, i) => ({ gf: 0, ga: 2, isHome: i % 2 === 1 })),
  baseline: { home: 1.45, away: 1.15, n: 300 }, tier: 1, lineup: { confirmed: true, absences: 0 },
  calibration: {}, history: {}, odds: [], cornerHist: null,
});

test("signal and value bet are independent concepts", () => {
  const r0 = analyzeMatch(baseInput());
  assert.ok(r0.predictions.some((p) => p.signal), "strong mismatch gives statistical signals without any odds");
  assert.ok(r0.predictions.every((p) => p.valueBet.isValue === false && p.valueBet.blockedBy.includes("no_market_odds") && p.edge === null));
  // a signal whose real price is SHORTER than fair odds => signal, but no value bet
  const home = r0.predictions.find((p) => p.market === "1X2" && p.selection === "HOME");
  const hOdds = Math.max(1.25, 0.9 / home.probability);
  const short = [...odds1x2(hOdds, 4.2, 6.5, "A"), ...odds1x2(hOdds, 4.2, 6.5, "B")];
  const h1 = analyzeMatch({ ...baseInput(), odds: short }).predictions.find((p) => p.market === "1X2" && p.selection === "HOME");
  assert.equal(h1.probability, home.probability, "odds never change the probability");
  assert.equal(h1.signal, home.signal, "odds never change the signal");
  assert.equal(h1.valueBet.isValue, false);
  const sigPick = r0.predictions.find((p) => p.signal && p.market === "TOTAL_GOALS" && p.selection === "OVER_2.5");
  const priced = analyzeMatch({ ...baseInput(), odds: book("A", "TOTAL_GOALS", [["OVER_2.5", 1.25], ["UNDER_2.5", 4.0]]) }).predictions.find((p) => p.market === "TOTAL_GOALS" && p.selection === "OVER_2.5");
  assert.ok(sigPick.fairOdds > 1.25 || sigPick.probability * 1.25 - 1 < 0);
  assert.ok(sigPick.signal && priced.signal && priced.valueBet.isValue === false && priced.valueBet.ev < 0, "a strong signal is NOT a value bet");
  // generous price on the same side => value bet; edge (compat field) equals the validated EV
  const good = odds1x2(Math.min(14, (1 / home.probability) * 1.15 + 0.2), 4.5, 6.0, "A");
  const h2 = analyzeMatch({ ...baseInput(), odds: good }).predictions.find((p) => p.market === "1X2" && p.selection === "HOME");
  assert.equal(h2.edge, h2.valueBet.ev);
  assert.equal(h2.signal, home.signal);
  // value bet WITHOUT a signal is possible (draw: weak statistical quality, generous price)
  const d0 = r0.predictions.find((p) => p.market === "1X2" && p.selection === "DRAW");
  const dOdds = Math.min(14, (1 / d0.probability) * 1.3);
  const withDraw = analyzeMatch({ ...baseInput(), odds: odds1x2(1.5, dOdds, 4.0, "A") }).predictions.find((p) => p.market === "1X2" && p.selection === "DRAW");
  assert.equal(withDraw.signal, false);
  assert.equal(withDraw.valueBet.isValue, withDraw.valueBet.ev >= 0.03 && withDraw.valueBet.blockedBy.length === 0);
});

test("13/14) model probabilities: 1X2 sums to 1, all finite in [0,1]; thin or degenerate team data never yields NaN or a strong signal", () => {
  const rnd = rng(77);
  for (let k = 0; k < 150; k++) {
    const mk = (n) => Array.from({ length: n }, (_, i) => ({ gf: Math.floor(rnd() * 5), ga: Math.floor(rnd() * 5), isHome: rnd() < 0.5 }));
    const nH = 5 + Math.floor(rnd() * 16), nA = 5 + Math.floor(rnd() * 16);
    const r = analyzeMatch({ ...baseInput(), homeHist: mk(nH), awayHist: mk(nA), baseline: { home: 0.5 + rnd() * 2, away: 0.5 + rnd() * 2, n: Math.floor(rnd() * 400) } });
    assert.equal(r.ok, true);
    const s = ["HOME", "DRAW", "AWAY"].reduce((a, sel) => a + r.predictions.find((p) => p.market === "1X2" && p.selection === sel).probability, 0);
    assert.ok(Math.abs(s - 1) < 1e-4, `1X2 sum ${s}`);
    for (const p of r.predictions) {
      for (const v of [p.probability, p.probabilityRaw, p.fairOdds, p.confidence, p.score]) assert.ok(Number.isFinite(v), `${p.market} ${p.selection} ${v}`);
      assert.ok(p.probability > 0 && p.probability < 1);
    }
    for (const g of [["OVER", "UNDER"]]) for (const l of [0.5, 1.5, 2.5, 3.5]) {
      const o = r.predictions.find((p) => p.selection === `OVER_${l}` && p.market === "TOTAL_GOALS"), u = r.predictions.find((p) => p.selection === `UNDER_${l}` && p.market === "TOTAL_GOALS");
      assert.ok(Math.abs(o.probability + u.probability - 1) < 1e-4);
    }
  }
});

test("14) incomplete team data: too little history or all-zero history => no predictions or no signal; stays conservative", () => {
  const zeros = Array.from({ length: 15 }, (_, i) => ({ gf: 0, ga: 0, isHome: i % 2 === 0 }));
  const z = analyzeMatch({ ...baseInput(), homeHist: zeros, awayHist: zeros });
  assert.equal(z.ok, true); assert.ok(z.predictions.every((p) => Number.isFinite(p.probability) && p.probability > 0 && p.probability < 1));
  const thin = Array.from({ length: 6 }, (_, i) => ({ gf: 4, ga: 0, isHome: i % 2 === 0 })), thinA = Array.from({ length: 6 }, (_, i) => ({ gf: 0, ga: 4, isHome: i % 2 === 1 }));
  const t = analyzeMatch({ ...baseInput(), homeHist: thin, awayHist: thinA, baseline: { home: 1.45, away: 1.15, n: 0 } });
  assert.ok(t.predictions.every((p) => p.signal === false), "history below the signal minimum never yields a signal");
  assert.ok(t.predictions.some((p) => p.signalBlockedBy.includes("history_below_minimum")) || t.predictions.every((p) => p.level == null));
  assert.ok(t.flags.some((f) => f.startsWith("limited_sample")));
  // KNOWN LIMITATION (documented): the multiplicative att x def composition can still reach the rate cap with thin data;
  // that is why thin samples are blocked from signals and carry a lower confidence, rather than being reshaped here.
  assert.ok(Number.isFinite(t.xg.home) && t.xg.home <= 4 && t.xg.away >= 0.15);
  const rich = analyzeMatch({ ...baseInput(), homeHist: Array.from({ length: 20 }, (_, i) => ({ gf: 4, ga: 0, isHome: i % 2 === 0 })), awayHist: Array.from({ length: 20 }, (_, i) => ({ gf: 0, ga: 4, isHome: i % 2 === 1 })) });
  const conf = (r) => Math.max(...r.predictions.map((p) => p.confidence));
  assert.ok(conf(t) < conf(rich), "less data => lower confidence");
  // missing history => explicit refusal
  assert.equal(analyzeMatch({ ...baseInput(), homeHist: thin.slice(0, 3) }).ok, false);
  assert.equal(analyzeMatch({ ...baseInput(), awayHist: [] }).reason, "insufficient_history");
});

test("value bet statistics: only real odds; ROI, drawdown, per market and per level; no odds => nulls", () => {
  assert.equal(valueBetStats([]).roi, null); assert.equal(valueBetStats([]).maxDrawdown, null); assert.equal(valueBetStats([]).bets, 0);
  assert.equal(valueBetStats([{ kickoff: "2026-01-01", market: "1X2", level: "A", odds: null, won: true }]).bets, 0, "rows without a real price are ignored");
  const rows = [
    { kickoff: "2026-01-01T10:00:00Z", market: "1X2", level: "A", odds: 2.0, won: true },   // +1  cum 1
    { kickoff: "2026-01-02T10:00:00Z", market: "1X2", level: "B", odds: 2.5, won: false },  // -1  cum 0
    { kickoff: "2026-01-03T10:00:00Z", market: "BTTS", level: null, odds: 1.9, won: false }, // -1  cum -1  (dd 2)
    { kickoff: "2026-01-04T10:00:00Z", market: "BTTS", level: "A", odds: 3.0, won: true },  // +2  cum 1
  ];
  const s = valueBetStats(rows);
  assert.equal(s.bets, 4); assert.equal(s.profit, 1); assert.equal(s.roi, 0.25); assert.equal(s.maxDrawdown, 2);
  assert.equal(s.byMarket.BTTS.bets, 2); assert.equal(s.byLevel.A.bets, 2); assert.equal(s.byLevel.B.roi, -1);
  assert.equal(s.reliable, false); assert.equal(s.note, "sample_too_small"); assert.equal(s.clv.value, null);
});

test("odds hygiene: anonymous bookmakers and null/undefined/empty/whitespace/boolean prices are never accepted", () => {
  const good = odds1x2(2.2, 3.4, 3.6, "A");
  for (const bad of [null, "", "   ", "\t", NaN, {}, [], true, false]) {
    const anon = odds1x2(2.2, 3.4, 3.6, bad);
    const r = ev(0.6, anon);
    assert.equal(r.isValue, false, `bookmaker ${JSON.stringify(bad)}`); assert.deepEqual(r.blockedBy, ["no_market_odds"]);
  }
  assert.equal(ev(0.6, odds1x2(2.2, 3.4, 3.6).map(({ bookmaker, ...r }) => r)).isValue, false, "rows with no bookmaker field at all");
  // blank-priced sides make the set incomplete
  for (const bad of [null, undefined, "", "  ", false, true, "abc", 0, 1, -2, Infinity]) {
    const rows = [...odds1x2(2.2, 3.4, 3.6, "A")]; rows[1] = { ...rows[1], odds: bad };
    assert.equal(ev(0.6, rows).isValue, false, `price ${String(bad)}`);
  }
  // an anonymous row cannot complete or poison a real bookmaker's set; numeric strings are accepted when valid
  const mix = [...good, { bookmaker: "", market: "1X2", selection: "HOME", odds: 9, updatedAt: ago(1) }, { bookmaker: "  ", market: "1X2", selection: "DRAW", odds: 1.5, updatedAt: ago(1) }];
  const m = ev(0.5, mix); assert.equal(m.isValue, true); assert.equal(m.bookmakers, 1); assert.equal(m.marketOdds, 2.2);
  const strs = odds1x2("2.2", " 3.4 ", "3.6", "A"); assert.equal(ev(0.5, strs).isValue, true);
  // bookmaker names are trimmed: "A" and " A " are the same bookmaker
  const split = [...odds1x2(2.2, 3.4, 3.6, "A").slice(0, 1), ...odds1x2(2.2, 3.4, 3.6, " A ").slice(1)];
  assert.equal(ev(0.5, split).bookmakers, 1);
});
