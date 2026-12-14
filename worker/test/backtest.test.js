import test from "node:test";
import assert from "node:assert/strict";
import { runBacktest, buildRecords } from "../src/engine/backtest.js";
import { rng } from "../src/lib/util.js";

/** Synthetic league with KNOWN true strengths (so a working model must beat naive baselines). */
function league({ teams = 12, rounds = 8, seed = 11, comp = "L1", t0 = Date.parse("2024-08-01T15:00:00Z") } = {}) {
  const r = rng(seed);
  const pois = (l) => { let k = 0, p = 1; const L = Math.exp(-l); do { k++; p *= r(); } while (p > L); return k - 1; };
  const att = Array.from({ length: teams }, () => 0.6 + r() * 1.0), def = Array.from({ length: teams }, () => 0.6 + r() * 0.8);
  const out = []; let day = 0, id = 1;
  for (let k = 0; k < rounds; k++) for (let a = 0; a < teams; a++) for (let b = 0; b < teams; b++) {
    if (a === b) continue;
    out.push({ id: `m${id++}`, kickoff_at: new Date(t0 + (day++) * 3.3e6 * 4).toISOString(), competitionId: comp, home: a, away: b, hg: pois(1.45 * att[a] * def[b]), ag: pois(1.15 * att[b] * def[a]) });
  }
  return out;
}

test("walk-forward backtest on a large synthetic league: temporal split, calibration fitted on validation only, reliable, beats naive baselines", () => {
  const data = league();
  const res = runBacktest(data);
  assert.equal(res.split.chronological, true);
  const { train, validation, test: te } = res.split;
  assert.ok(train.n > 0 && validation.n > 0 && te.n > 0);
  assert.ok(new Date(train.to) <= new Date(validation.from) && new Date(validation.to) <= new Date(te.from), "train < validation < test in time");
  assert.equal(res.calibration["1X2"].n, validation.n, "temperature fitted on the validation block only");
  assert.ok(te.n >= 300);
  assert.equal(res.reliable, true, res.message);
  const c = res.metrics.calibrated;
  // naive baselines on the same test window
  const sorted = [...data].sort((a, b) => new Date(a.kickoff_at) - new Date(b.kickoff_at));
  const testMatches = sorted.filter((m) => new Date(m.kickoff_at) >= new Date(te.from));
  const freq = [0, 0, 0]; testMatches.forEach((m) => freq[m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2]++);
  const climatologyLL = -testMatches.reduce((s, m) => s + Math.log(freq[m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2] / testMatches.length), 0) / testMatches.length;
  assert.ok(c["1X2"].logLoss < climatologyLL, `model ${c["1X2"].logLoss} vs climatology ${climatologyLL}`);
  assert.ok(c["1X2"].accuracy > 0.4);
  assert.ok(c.TOTAL_GOALS.brier < 0.25 && c.BTTS.brier < 0.26);
  assert.ok(res.metrics.byLeague.L1.n === te.n);
  assert.equal(res.clv.value, null); assert.equal(res.roi.value, null, "no real odds => no ROI/CLV");
  assert.ok(res.caveats.length >= 4);
  assert.ok(JSON.stringify(res).length > 1000 && !JSON.stringify(res).includes("undefined"));
});

test("no look-ahead: changing FUTURE results never changes features/probabilities of earlier matches", () => {
  const data = league({ teams: 8, rounds: 4 });
  const a = buildRecords(data);
  const cut = data[Math.floor(data.length * 0.6)].kickoff_at;
  const tampered = data.map((m) => (m.kickoff_at > cut ? { ...m, hg: 9, ag: 0 } : m));
  const b = buildRecords(tampered);
  const early = (rs) => rs.filter((r) => r.m.kickoff_at <= cut).map((r) => [r.m.id, r.xg, r.raw]);
  assert.deepEqual(early(a), early(b));
  assert.ok(a.some((r) => r.m.kickoff_at > cut), "sanity: there are later matches");
  const later = (rs) => rs.filter((r) => r.m.kickoff_at > cut).map((r) => r.xg.join());
  assert.notDeepEqual(later(a), later(b), "later matches do see the (tampered) earlier-than-them results");
});

test("matches sharing one kickoff time do not leak into each other", () => {
  const base = league({ teams: 6, rounds: 3 });
  const t = "2030-01-01T15:00:00.000Z";
  const warm = base.map((m, i) => ({ ...m, kickoff_at: new Date(Date.parse("2029-01-01") + i * 864e5).toISOString() }));
  const x = { id: "x1", kickoff_at: t, competitionId: "L1", home: 0, away: 1, hg: 1, ag: 1 }, y = { id: "x2", kickoff_at: t, competitionId: "L1", home: 1, away: 2, hg: 7, ag: 0 };
  const a = buildRecords([...warm, x, y]).find((r) => r.m.id === "x1");
  const b = buildRecords([...warm, x, { ...y, hg: 0, ag: 5 }]).find((r) => r.m.id === "x1");
  assert.deepEqual(a.xg, b.xg);
});

test("too little data => explicitly NOT reliable, calibration left at identity, reasons listed", () => {
  const res = runBacktest(league({ teams: 6, rounds: 2 }));
  assert.equal(res.reliable, false);
  assert.match(res.message, /evaluation_not_reliable/);
  assert.ok(res.reasons.some((r) => r.startsWith("test_set_too_small")));
  assert.ok(res.reasons.some((r) => r.startsWith("calibration_not_fitted")));
  assert.equal(res.calibration["1X2"].fitted, false); assert.equal(res.calibration["1X2"].temperature, 1);
  const empty = runBacktest([]);
  assert.equal(empty.reliable, false); assert.equal(empty.split.eligible, 0);
});

test("hypothetical signals are counted on the test block only; ROI/CLV appear only when real odds are supplied", () => {
  const data = league();
  const withOdds = runBacktest(data, { oddsFor: (id, market, sel) => (market === "1X2" ? { taken: 2.0, closing: 1.8 } : null) });
  const total = withOdds.signals.A.n + withOdds.signals.B.n;
  const noOdds = runBacktest(data);
  assert.equal(noOdds.signals.A.n + noOdds.signals.B.n, total, "odds never change which signals exist");
  if (withOdds.roi.n > 0) { assert.ok(withOdds.clv.value > 0); assert.ok(withOdds.roi.value != null); }
  for (const lvl of ["A", "B"]) if (noOdds.signals[lvl].n) assert.ok(noOdds.signals[lvl].hitRate >= 0 && noOdds.signals[lvl].hitRate <= 1);
});
