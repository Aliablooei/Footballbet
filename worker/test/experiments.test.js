import test from "node:test";
import assert from "node:assert/strict";
import { compareOpponentAdjustment } from "../src/engine/experiments.js";
import { buildRecords, runBacktest } from "../src/engine/backtest.js";
import { analyzeMatch, MODEL_CONFIG } from "../src/engine/model.js";
import { rng } from "../src/lib/util.js";

/** SYNTHETIC data. `pod` = share of fixtures played inside the own strength half (unbalanced schedule strength). */
function league({ teams = 20, n = 3000, seed = 1, pod = 0.8 } = {}) {
  const r = rng(seed);
  const pois = (l) => { let k = 0, p = 1; const L = Math.exp(-l); do { k++; p *= r(); } while (p > L); return k - 1; };
  const att = Array.from({ length: teams }, (_, i) => (i < teams / 2 ? 1.4 : 0.7) * (0.9 + r() * 0.2));
  const def = Array.from({ length: teams }, (_, i) => (i < teams / 2 ? 0.75 : 1.3) * (0.9 + r() * 0.2));
  const out = []; const t0 = Date.parse("2024-08-01T15:00:00Z");
  for (let k = 0; k < n; k++) {
    const a = Math.floor(r() * teams); let b;
    do { b = r() < pod ? (a < teams / 2 ? Math.floor(r() * teams / 2) : teams / 2 + Math.floor(r() * teams / 2)) : Math.floor(r() * teams); } while (b === a);
    out.push({ id: "m" + k, kickoff_at: new Date(t0 + k * 3 * 3600e3).toISOString(), competitionId: "L", home: a, away: b, hg: pois(1.45 * att[a] * def[b]), ag: pois(1.15 * att[b] * def[a]) });
  }
  return out;
}

test("opponent adjustment is OFF in the production model/backtest by default and does not change any production number", () => {
  const data = league({ n: 600 });
  const a = buildRecords(data), b = buildRecords(data, { opponentAdjust: false });
  assert.deepEqual(a.map((r) => r.xg), b.map((r) => r.xg));
  assert.ok(a.every((r) => r.hh.every((x) => x.adjAtt === undefined)), "no adjusted fields without the option");
  assert.equal(MODEL_CONFIG.ratings.opponentAdjust, undefined);
  assert.equal(runBacktest(data).perMatch, undefined);
});

test("opponent adjustment uses only past information: changing future results never changes earlier features", () => {
  const data = league({ n: 900, seed: 4 });
  const cut = data[600].kickoff_at;
  const a = buildRecords(data, { opponentAdjust: true });
  const b = buildRecords(data.map((m) => (m.kickoff_at > cut ? { ...m, hg: 8, ag: 0 } : m)), { opponentAdjust: true });
  const early = (rs) => rs.filter((r) => r.m.kickoff_at <= cut).map((r) => [r.m.id, r.xg, r.raw, r.hh]);
  assert.deepEqual(early(a), early(b));
  // and the adjustment really changes features relative to the unadjusted model (it is not a no-op)
  const u = buildRecords(data, { opponentAdjust: false });
  assert.notDeepEqual(a.slice(-50).map((r) => r.xg), u.slice(-50).map((r) => r.xg));
});

test("comparison protocol: paired temporal test with an explicit decision; accepts only a measurable, significant improvement", () => {
  const unbalanced = compareOpponentAdjustment(league({ n: 3000, seed: 1 }));
  assert.ok(unbalanced.testN >= 300);
  for (const k of ["1X2", "TOTAL_GOALS", "BTTS"]) { assert.ok(Number.isFinite(unbalanced.paired[k].z)); assert.ok(unbalanced.paired[k].n === unbalanced.testN); }
  // decision is consistent with the rule, whatever the data say
  const p = unbalanced.paired;
  const shouldAccept = unbalanced.testN >= 300 && p["1X2"].meanDiff < 0 && p["1X2"].z <= -2 && p.TOTAL_GOALS.z < 2 && p.BTTS.z < 2;
  assert.equal(unbalanced.accepted, shouldAccept);
  assert.equal(unbalanced.decision, shouldAccept ? "candidate_measurably_better_on_temporal_test" : "keep_current_model");
  // schedules with equal opposition strength (no pods): no measurable gain => keep the current model
  const balanced = compareOpponentAdjustment(league({ n: 3000, seed: 1, pod: 0 }));
  assert.equal(balanced.accepted, false); assert.equal(balanced.decision, "keep_current_model"); assert.ok(balanced.reasons.includes("no_significant_1X2_improvement"));
  // too little data: never accepted, limitation reported
  const small = compareOpponentAdjustment(league({ n: 300, seed: 2 }));
  assert.equal(small.accepted, false); assert.ok(small.reasons.some((r) => r.startsWith("test_set_too_small")));
});

test("corners: no corner signal and no corner value bet without a validated corner backtest; backtest says so explicitly", () => {
  const hist = (n, c) => Array.from({ length: n }, (_, i) => ({ corners: c + (i % 3), cornersAgainst: 4 + (i % 2), isHome: i % 2 === 0 }));
  const strong = Array.from({ length: 15 }, (_, i) => ({ gf: 3, ga: 0, isHome: i % 2 === 0 })), weak = Array.from({ length: 15 }, (_, i) => ({ gf: 0, ga: 2, isHome: i % 2 === 1 }));
  const input = { homeHist: strong, awayHist: weak, baseline: { home: 1.45, away: 1.15, n: 300 }, tier: 1, lineup: { confirmed: true, absences: 0 }, calibration: {}, history: {}, cornerHist: { home: hist(15, 7), away: hist(15, 4) },
    odds: [9.5].flatMap((l) => [["OVER", 1.9], ["UNDER", 1.95]].map(([s, o]) => ({ bookmaker: "A", market: "TOTAL_CORNERS", selection: `${s}_${l}`, odds: o }))) };
  const r = analyzeMatch(input);
  const cs = r.predictions.filter((p) => p.market === "TOTAL_CORNERS");
  assert.ok(cs.length > 0, "corner probabilities are still published (information only)");
  assert.ok(cs.every((p) => p.signal === false));
  assert.ok(cs.filter((p) => p.level != null).every((p) => p.signalBlockedBy.includes("corner_market_not_validated")), "a corner prediction that would reach signal level is blocked and says why");
  // the same strong corner prediction WOULD become a signal if the validation flag were (wrongly) enabled: proves the block is the cause
  const unlocked = analyzeMatch(input, { ...MODEL_CONFIG, cornerMarketValidated: true }).predictions.filter((p) => p.market === "TOTAL_CORNERS");
  assert.ok(unlocked.every((p) => !p.signalBlockedBy.includes("corner_market_not_validated")));
  assert.ok(cs.every((p) => p.valueBet.isValue === false && p.valueBet.blockedBy.includes("corner_market_not_validated")));
  assert.ok(r.flags.includes("corners_not_validated"));
  // only an explicit config flag (after a real corner backtest) could enable them
  assert.equal(MODEL_CONFIG.cornerMarketValidated, false);
  const bt = runBacktest(league({ n: 400 }));
  assert.equal(bt.corners.backtested, false); assert.equal(bt.corners.reason, "no_historical_corner_data");
});
