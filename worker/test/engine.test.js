import test from "node:test";
import assert from "node:assert/strict";
import { poissonPmf, scoreGrid, marketsFromGrid, negBinPmf, pmfArray } from "../src/engine/poisson.js";
import { fitTemperature, applyBinary, applyMulti, ece } from "../src/engine/calibration.js";
import { corners } from "../src/engine/corners.js";
import * as S from "../src/engine/scoring.js";
import { teamStrength, estimateRates, leagueBaseline } from "../src/engine/ratings.js";
import { analyzeMatch, goalProbabilities } from "../src/engine/model.js";
import { settle, marketHistory } from "../src/engine/outcome.js";
import { brier, logLoss, accuracy, clv, roi } from "../src/engine/metrics.js";
import { rng } from "../src/lib/util.js";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("poisson pmf matches closed form and sums to 1", () => {
  close(poissonPmf(0, 1), Math.exp(-1));
  close(poissonPmf(3, 2), Math.exp(-2) * 8 / 6);
  close(Array.from({ length: 40 }, (_, k) => poissonPmf(k, 3.3)).reduce((a, b) => a + b), 1, 1e-9);
});

test("score grid: 1X2 sums to 1; BTTS equals independent closed form; Over/Under complementary", () => {
  const g = scoreGrid(1.7, 1.1);
  const m = marketsFromGrid(g);
  close(m.home + m.draw + m.away, 1);
  close(m.btts, (1 - Math.exp(-1.7)) * (1 - Math.exp(-1.1)), 1e-6);
  // total goals ~ Poisson(2.8): P(total<=2)
  const p2 = [0, 1, 2].reduce((s, k) => s + poissonPmf(k, 2.8), 0);
  close(m.over[2.5], 1 - p2, 1e-6);
  assert.ok(m.over[0.5] > m.over[1.5] && m.over[1.5] > m.over[2.5] && m.over[2.5] > m.over[3.5]);
});

test("1X2: symmetric teams -> symmetric home/away; stronger home -> higher home win", () => {
  const s = marketsFromGrid(scoreGrid(1.3, 1.3));
  close(s.home, s.away, 1e-9);
  const a = marketsFromGrid(scoreGrid(2.2, 0.8));
  assert.ok(a.home > 0.6 && a.away < 0.15);
});

test("negative binomial pmf sums to 1 and has variance > mean", () => {
  const arr = pmfArray((k) => negBinPmf(k, 10, 8), 80);
  close(arr.reduce((a, b) => a + b), 1);
  const mean = arr.reduce((s, p, k) => s + p * k, 0), v = arr.reduce((s, p, k) => s + p * (k - mean) ** 2, 0);
  close(mean, 10, 0.05);
  assert.ok(v > mean * 1.5);
});

test("team strengths: recency weighting and shrinkage behave", () => {
  const base = { home: 1.4, away: 1.1 };
  const strong = Array.from({ length: 12 }, (_, i) => ({ gf: 3, ga: 0, isHome: i % 2 === 0 }));
  const weak = Array.from({ length: 12 }, (_, i) => ({ gf: 0, ga: 3, isHome: i % 2 === 0 }));
  assert.ok(teamStrength(strong, base, true).att > 1.5);
  assert.ok(teamStrength(weak, base, true).att < 0.6);
  const two = teamStrength(strong.slice(0, 2), base, true);
  assert.ok(two.att < teamStrength(strong, base, true).att, "few matches are shrunk toward 1");
  const recentBoost = [{ gf: 4, ga: 0, isHome: true }, ...Array.from({ length: 11 }, () => ({ gf: 0, ga: 0, isHome: true }))];
  const oldBoost = [...Array.from({ length: 11 }, () => ({ gf: 0, ga: 0, isHome: true })), { gf: 4, ga: 0, isHome: true }];
  assert.ok(teamStrength(recentBoost, base, true).att > teamStrength(oldBoost, base, true).att);
});

test("league baseline shrinks toward defaults with few matches", () => {
  const few = leagueBaseline([{ homeGoals: 5, awayGoals: 5 }]);
  assert.ok(few.home < 1.8 && few.home > 1.4);
  const many = leagueBaseline(Array.from({ length: 400 }, () => ({ homeGoals: 2, awayGoals: 1 })));
  assert.ok(many.home > 1.9 && many.away < 1.1);
});

test("temperature scaling: identity at T=1, softens at T>1, preserves ordering", () => {
  close(applyBinary(0.7, 1), 0.7, 1e-9);
  assert.ok(applyBinary(0.7, 2) < 0.7 && applyBinary(0.7, 2) > 0.5);
  const m = applyMulti([0.6, 0.3, 0.1], 2);
  close(m.reduce((a, b) => a + b), 1);
  assert.ok(m[0] > m[1] && m[1] > m[2] && m[0] < 0.6);
});

test("calibration recovers a known temperature from synthetic over-confident predictions and improves log loss", () => {
  const r = rng(42);
  const samples = [];
  for (let i = 0; i < 4000; i++) {
    const truth = 0.15 + r() * 0.7;                       // true probability
    const y = r() < truth ? 1 : 0;
    const overconf = applyBinary(truth, 1 / 1.6);          // model is too sharp by factor 1.6 => ideal T = 1.6
    samples.push({ p: overconf, y });
  }
  const fit = fitTemperature(samples, "binary");
  assert.ok(fit.fitted);
  assert.ok(Math.abs(fit.temperature - 1.6) < 0.2, `T=${fit.temperature}`);
  assert.ok(fit.loglossAfter < fit.loglossBefore);
  assert.ok(fit.eceAfter <= fit.eceBefore + 1e-9);
});

test("multi-class calibration fit works and small samples refuse to fit (stay uncalibrated)", () => {
  const r = rng(9), s = [];
  for (let i = 0; i < 2000; i++) {
    const t = [0.5, 0.3, 0.2].map((v) => v * (0.6 + r() * 0.8)); const z = t.reduce((a, b) => a + b); const probs = t.map((v) => v / z);
    let u = r(), y = 0; while (y < 2 && u > probs[y]) { u -= probs[y]; y++; }
    s.push({ probs: applyMulti(probs, 1 / 1.5), y });
  }
  const f = fitTemperature(s, "multi");
  assert.ok(f.fitted && Math.abs(f.temperature - 1.5) < 0.25, `T=${f.temperature}`);
  const small = fitTemperature(s.slice(0, 50), "multi");
  assert.equal(small.fitted, false);
  assert.equal(small.temperature, 1);
});

test("ECE is zero for perfectly calibrated and large for badly calibrated", () => {
  const perfect = [...Array(100).fill(0).map(() => ({ p: 0.5, y: 0 })), ...Array(100).fill(0).map(() => ({ p: 0.5, y: 1 }))];
  close(ece(perfect), 0, 1e-9);
  assert.ok(ece(Array(100).fill(0).map(() => ({ p: 0.9, y: 0 }))) > 0.85);
});

test("corners model: refuses without data, produces NB distribution with data, never reuses goals", () => {
  const few = corners([{ cf: 5, ca: 4, isHome: true }], [{ cf: 5, ca: 4, isHome: false }]);
  assert.equal(few.available, false);
  assert.equal(few.reason, "insufficient_corner_data");
  const r = rng(3);
  const mk = (mean, home) => Array.from({ length: 12 }, () => ({ cf: Math.round(mean + (r() - 0.5) * 6), ca: Math.round(4.5 + (r() - 0.5) * 6), isHome: home }));
  const c = corners(mk(6.5, true), mk(4, false));
  assert.ok(c.available);
  assert.ok(c.expected.home > c.expected.away);
  close(c.dist.reduce((a, b) => a + b), 1);
  assert.ok(c.over(8.5) > c.over(11.5));
  assert.ok(c.over(9.5) > 0 && c.over(9.5) < 1);
});

test("scoring: thresholds 70 / 85, below 70 no signal, NaN safe", () => {
  assert.equal(S.signalLevel(69.99), null);
  assert.equal(S.signalLevel(70), "B");
  assert.equal(S.signalLevel(84.99), "B");
  assert.equal(S.signalLevel(85), "A");
  assert.equal(S.signalLevel(100), "A");
  assert.equal(S.signalLevel(NaN), null);
  close(Object.values(S.WEIGHTS).reduce((a, b) => a + b), 1, 1e-12);
  const perfect = { probability: 1, data: 1, lineup: 1, stability: 1, uncertainty: 1, calibration: 1, history: 1, conditions: 1 };
  assert.equal(S.computeScore(perfect).score, 100);
  const zero = Object.fromEntries(Object.keys(perfect).map((k) => [k, 0]));
  assert.equal(S.computeScore(zero).score, 0);
});

test("probability, score and confidence are three different quantities", () => {
  const base = { probability: S.probabilityStrength(0.8, "BTTS"), data: 0.5, lineup: 1, stability: 0.9, uncertainty: 0.9, calibration: 0.35, history: 0.5, conditions: 1 };
  const worseData = { ...base, data: 0.1 };
  const a = S.computeScore(base).score, b = S.computeScore(worseData).score;
  assert.ok(a > b, "same probability, lower data quality => lower score");
  assert.ok(S.computeConfidence(base) > S.computeConfidence(worseData));
  // confidence must not depend on the probability
  assert.equal(S.computeConfidence({ ...base, probability: 0 }), S.computeConfidence({ ...base, probability: 1 }));
  assert.equal(S.lineupQuality({ confirmed: false }), 0);
  assert.equal(S.historyQuality({ n: 5, hitRate: 0.9, meanP: 0.5 }), 0.5);
  assert.ok(S.historyQuality({ n: 100, hitRate: 0.55, meanP: 0.56 }) > 0.9);
  assert.equal(S.calibrationQuality(null), 0.35);
});

const mk = (rows) => rows.map(([gf, ga], i) => ({ gf, ga, isHome: i % 2 === 0 }));
const strongHome = mk(Array.from({ length: 14 }, (_, i) => [i % 3 === 0 ? 4 : 3, i % 4 === 0 ? 1 : 0]));
const weakAway = mk(Array.from({ length: 14 }, (_, i) => [i % 5 === 0 ? 1 : 0, i % 2 === 0 ? 2 : 3]));
const baseInput = (over = {}) => ({ homeHist: strongHome, awayHist: weakAway, baseline: { home: 1.45, away: 1.15, n: 300 }, tier: 1, lineup: { confirmed: true, absences: 0 }, calibration: {}, history: {}, odds: [], cornerHist: null, ...over });

test("model: probabilities coherent, strong vs weak yields home favourite, results deterministic", () => {
  const r1 = analyzeMatch(baseInput()), r2 = analyzeMatch(baseInput());
  assert.deepEqual(r1, r2, "pure & deterministic");
  const p = (m, s) => r1.predictions.find((x) => x.market === m && x.selection === s);
  close(p("1X2", "HOME").probability + p("1X2", "DRAW").probability + p("1X2", "AWAY").probability, 1, 1e-5);
  assert.ok(p("1X2", "HOME").probability > 0.6);
  close(p("TOTAL_GOALS", "OVER_2.5").probability + p("TOTAL_GOALS", "UNDER_2.5").probability, 1, 1e-5);
  close(p("BTTS", "YES").probability + p("BTTS", "NO").probability, 1, 1e-5);
  close(p("1X2", "HOME").fairOdds, 1 / p("1X2", "HOME").probability, 1e-3);
  assert.ok(r1.xg.home > r1.xg.away);
  assert.equal(r1.predictions.filter((x) => x.market === "TOTAL_CORNERS").length, 0, "no corner probabilities without corner data");
  assert.ok(r1.flags.some((f) => f.startsWith("corners_unavailable")));
});

test("model: no signal below threshold, no signal without confirmed lineups, limited sample blocks signals", () => {
  const r = analyzeMatch(baseInput());
  for (const p of r.predictions) { if (p.score < 70) { assert.equal(p.level, null); assert.equal(p.signal, false); } }
  const noLineup = analyzeMatch(baseInput({ lineup: { confirmed: false, absences: 0 } }));
  assert.ok(noLineup.predictions.every((p) => !p.signal));
  const short = analyzeMatch(baseInput({ homeHist: strongHome.slice(0, 7), awayHist: weakAway.slice(0, 7) }));
  assert.ok(short.ok && short.sample.limited);
  assert.ok(short.predictions.every((p) => !p.signal), "history < 10 => no signals");
  const tooShort = analyzeMatch(baseInput({ homeHist: strongHome.slice(0, 3) }));
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.reason, "insufficient_history");
});

test("model: both signal levels are reachable and high fair-odds guard works", () => {
  const r = analyzeMatch(baseInput({ calibration: { "1X2": { fitted: true, temperature: 1.0, n: 3000, eceAfter: 0.01 }, TOTAL_GOALS: { fitted: true, temperature: 1.0, n: 9000, eceAfter: 0.01 }, BTTS: { fitted: true, temperature: 1.0, n: 3000, eceAfter: 0.01 } }, history: { "1X2": { n: 200, hitRate: 0.6, meanP: 0.6 }, TOTAL_GOALS: { n: 200, hitRate: 0.6, meanP: 0.6 }, BTTS: { n: 200, hitRate: 0.6, meanP: 0.6 } } }));
  const sig = r.predictions.filter((p) => p.signal);
  assert.ok(sig.length > 0, "a dominant, well-calibrated, confirmed-lineup match can produce signals");
  assert.ok(sig.every((p) => p.fairOdds >= 1.15));
  const trivial = r.predictions.find((p) => p.market === "TOTAL_GOALS" && p.selection === "OVER_0.5");
  assert.ok(trivial.probability > 0.9 && trivial.signal === false && trivial.signalBlockedBy.includes("fair_odds_too_low") || trivial.level === null);
});

test("model: market odds are used only for comparison (edge), never change the probability", () => {
  const without = analyzeMatch(baseInput());
  const odds = [{ bookmaker: "A", market: "1X2", selection: "HOME", odds: 1.4 }, { bookmaker: "B", market: "1X2", selection: "HOME", odds: 1.6 }];
  const withOdds = analyzeMatch(baseInput({ odds }));
  const h0 = without.predictions.find((p) => p.market === "1X2" && p.selection === "HOME"), h1 = withOdds.predictions.find((p) => p.market === "1X2" && p.selection === "HOME");
  assert.equal(h0.probability, h1.probability);
  assert.equal(h1.marketOdds, 1.5);
  assert.equal(h1.edge, null, "edge/EV only exists when a complete, fresh bookmaker market validates it");
  assert.equal(h0.marketOdds, null);
  assert.ok(without.flags.includes("no_market_odds") && !withOdds.flags.includes("no_market_odds"));
});

test("model: corners produced only with real corner history; provider lines used when present, default lines flagged and not signal-eligible", () => {
  const r = rng(5);
  const ch = (m, home) => Array.from({ length: 12 }, () => ({ cf: Math.round(m + (r() - 0.5) * 5), ca: Math.round(4.5 + (r() - 0.5) * 5), isHome: home }));
  const cornerHist = { home: ch(6, true), away: ch(4, false) };
  const noOdds = analyzeMatch(baseInput({ cornerHist }));
  const cp = noOdds.predictions.filter((p) => p.market === "TOTAL_CORNERS");
  assert.ok(cp.length >= 8);
  assert.ok(cp.every((p) => p.lineSource === "default" && !p.signal));
  assert.ok(noOdds.flags.includes("corner_lines_default_no_provider_lines"));
  const prov = analyzeMatch(baseInput({ cornerHist, odds: [{ bookmaker: "A", market: "TOTAL_CORNERS", selection: "OVER_9.5", odds: 1.9 }, { bookmaker: "A", market: "TOTAL_CORNERS", selection: "UNDER_9.5", odds: 1.9 }] }));
  const pl = prov.predictions.filter((p) => p.market === "TOTAL_CORNERS");
  assert.deepEqual([...new Set(pl.map((p) => p.line))], [9.5]);
  assert.ok(pl.every((p) => p.lineSource === "provider"));
});

test("goalProbabilities are consistent with a direct grid", () => {
  const p = goalProbabilities(1.5, 1.0);
  const m = marketsFromGrid(scoreGrid(1.5, 1.0));
  close(p["1X2|HOME"], m.home); close(p["BTTS|YES"], m.btts); close(p["TOTAL_GOALS|OVER_2.5"], m.over[2.5]);
});

test("settle() resolves every market and refuses undecidable cases", () => {
  assert.equal(settle("1X2", "HOME", 2, 1), true); assert.equal(settle("1X2", "DRAW", 1, 1), true); assert.equal(settle("1X2", "AWAY", 2, 1), false);
  assert.equal(settle("TOTAL_GOALS", "OVER_2.5", 2, 1), true); assert.equal(settle("TOTAL_GOALS", "UNDER_2.5", 2, 1), false);
  assert.equal(settle("BTTS", "YES", 1, 0), false); assert.equal(settle("BTTS", "NO", 1, 0), true);
  assert.equal(settle("TOTAL_CORNERS", "OVER_9.5", 0, 0, 10), true);
  assert.equal(settle("TOTAL_CORNERS", "OVER_9.5", 0, 0, null), null);
  assert.equal(settle("TOTAL_GOALS", "OVER_2", 2, 1), null);
  assert.equal(settle("1X2", "HOME", null, 1), null);
});

test("metrics: brier/logloss/accuracy/CLV/ROI on hand-computed values", () => {
  const items = [{ p: 0.8, y: 1 }, { p: 0.3, y: 0 }];
  close(brier(items), (0.04 + 0.09) / 2);
  close(logLoss(items), (-Math.log(0.8) - Math.log(0.7)) / 2);
  assert.equal(accuracy(items), 1);
  close(brier([{ probs: [0.5, 0.3, 0.2], y: 0 }], true), 0.25 + 0.09 + 0.04);
  assert.equal(clv([]).value, null);
  close(clv([{ taken: 2.0, closing: 1.8 }]).value, 2.0 / 1.8 - 1);
  assert.equal(roi([]).value, null);
  close(roi([{ odds: 2, won: true }, { odds: 2, won: false }]).value, 0);
  const h = marketHistory([{ market: "BTTS", selection: "YES", probability: 0.6, home_score: 1, away_score: 1 }, { market: "BTTS", selection: "YES", probability: 0.6, home_score: 0, away_score: 1 }]);
  assert.equal(h.BTTS.n, 2); close(h.BTTS.hitRate, 0.5); close(h.BTTS.meanP, 0.6);
});
