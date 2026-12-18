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

import { splitByKickoffGroups, BACKTEST_DEFAULTS } from "../src/engine/backtest.js";

/** Same league but several matches per kickoff instant (simultaneous kickoffs), to exercise group boundaries. */
function groupedLeague(perSlot = 6, slots = 400, seed = 3) {
  const base = league({ teams: 12, rounds: 8, seed });
  const out = []; const t0 = Date.parse("2024-08-01T15:00:00Z");
  base.forEach((m, i) => out.push({ ...m, kickoff_at: new Date(t0 + Math.floor(i / perSlot) * 4 * 3600e3).toISOString() }));
  return out.slice(0, perSlot * slots);
}

test("split: train/validation/test are cut at whole kickoff groups; no kickoff instant is shared between blocks", () => {
  for (const perSlot of [1, 2, 5, 6, 9]) {
    const data = groupedLeague(perSlot);
    const recs = buildRecords(data);
    for (const [tf, vf] of [[0.5, 0.2], [0.33, 0.33], [0.1, 0.1]]) {
      const { train, val, test: te } = splitByKickoffGroups(recs, tf, vf);
      assert.equal(train.length + val.length + te.length, recs.length, "nothing lost or duplicated");
      const inst = (xs) => new Set(xs.map((r) => Date.parse(r.m.kickoff_at)));
      const [a, b, c] = [inst(train), inst(val), inst(te)];
      for (const t of a) assert.ok(!b.has(t) && !c.has(t), `perSlot ${perSlot}: ${t} split across blocks`);
      for (const t of b) assert.ok(!c.has(t));
      assert.ok([...a].every((t) => [...b, ...c].every((u) => t < u)) || !b.size, "blocks ordered in time");
    }
  }
  // explicit boundary: 10 records, 2 per instant, target cut at 3 (inside the 2nd group) moves to 4
  const mk = (i) => ({ m: { kickoff_at: new Date(Date.UTC(2025, 0, 1, Math.floor(i / 2))).toISOString() } });
  const recs = Array.from({ length: 10 }, (_, i) => mk(i));
  const s = splitByKickoffGroups(recs, 0.3, 0.2);
  assert.deepEqual([s.train.length, s.val.length, s.test.length], [4, 2, 4]);
  // one single giant group: everything stays together (never split)
  const one = Array.from({ length: 7 }, () => ({ m: { kickoff_at: "2025-01-01T00:00:00.000Z" } }));
  const s1 = splitByKickoffGroups(one, 0.5, 0.2);
  assert.deepEqual([s1.train.length, s1.val.length, s1.test.length], [7, 0, 0]);
  const res = runBacktest(groupedLeague(6));
  assert.equal(res.split.groupsIntact, true); assert.equal(res.split.chronological, true);
  assert.match(res.roles.train, /NOT used to fit/); assert.match(res.roles.validation, /ONLY to fit the calibration/); assert.match(res.roles.test, /never used for fitting/);
});

test("calibration depends on the VALIDATION block only; the TEST block never influences any fit", () => {
  const data = groupedLeague(2, 800, 5);
  const base = runBacktest(data);
  const { validation, test: te } = base.split;
  assert.ok(validation.n >= 200 && te.n > 0);
  const inBlock = (blk) => (m) => Date.parse(m.kickoff_at) >= Date.parse(blk.from) && Date.parse(m.kickoff_at) <= Date.parse(blk.to);
  // tamper with TEST results only: calibration identical
  const t1 = runBacktest(data.map((m) => (inBlock(te)(m) ? { ...m, hg: 7, ag: 0 } : m)));
  assert.deepEqual(t1.calibration, base.calibration, "test results must not change calibration");
  assert.equal(t1.split.validation.n, validation.n);
  // tamper with VALIDATION results: calibration changes (it really is fitted there)
  const t2 = runBacktest(data.map((m) => (inBlock(validation)(m) ? { ...m, hg: 5, ag: 4 } : m)));
  assert.notEqual(t2.calibration["1X2"].temperature, base.calibration["1X2"].temperature);
  assert.equal(base.calibration["1X2"].n, validation.n);
});

test("no future information: a result is usable only after kickoff + settleMinutes (matches in progress are not known)", () => {
  const T = Date.parse("2025-03-01T15:00:00Z");
  const warm = Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, kickoff_at: new Date(T - (40 - i) * 864e5).toISOString(), competitionId: "C", home: 1, away: 2, hg: 1, ag: 1 }))
    .concat(Array.from({ length: 12 }, (_, i) => ({ id: `v${i}`, kickoff_at: new Date(T - (40 - i) * 864e5 + 3600e3).toISOString(), competitionId: "C", home: 2, away: 1, hg: 1, ag: 1 })));
  const A = { id: "A", kickoff_at: new Date(T).toISOString(), competitionId: "C", home: 1, away: 3, hg: 9, ag: 0 }; // huge result, teams 1 & 3
  const dummy = (id) => ({ id, kickoff_at: new Date(T - 200 * 864e5).toISOString(), competitionId: "C", home: 3, away: 4, hg: 1, ag: 1 });
  const hist3 = Array.from({ length: 12 }, (_, i) => ({ ...dummy("h" + i), kickoff_at: new Date(T - (60 - i) * 864e5).toISOString(), home: i % 2 ? 3 : 4, away: i % 2 ? 4 : 3 }));
  const mkB = (minutesAfter, id) => ({ id, kickoff_at: new Date(T + minutesAfter * 60000).toISOString(), competitionId: "C", home: 1, away: 4, hg: 0, ag: 0 });
  const feat = (B) => buildRecords([...warm, ...hist3, A, B]).find((r) => r.m.id === B.id);
  const early = feat(mkB(60, "B60"));      // A (9-0) still in progress at B's kickoff
  const edge = feat(mkB(149, "B149"));
  const late = feat(mkB(150, "B150"));     // exactly at the settle time: usable
  const tampered = (B) => buildRecords([...warm, ...hist3, { ...A, hg: 0, ag: 0 }, B]).find((r) => r.m.id === B.id);
  assert.deepEqual(early.xg, tampered(mkB(60, "B60")).xg, "in-progress result must not leak");
  assert.deepEqual(edge.xg, tampered(mkB(149, "B149")).xg);
  assert.notDeepEqual(late.xg, tampered(mkB(150, "B150")).xg, "once settled, the result is used");
  assert.notEqual(early.hh[0].gf, 9, "A (9-0) is missing from the early history"); assert.equal(late.hh[0].gf, 9, "...and present once settled");
  // with settleMinutes = 0 the old behaviour (strictly earlier kickoff) is available explicitly
  assert.equal(buildRecords([...warm, ...hist3, A, mkB(60, "B60")], { settleMinutes: 0 }).find((r) => r.m.id === "B60").hh[0].gf, 9);
  assert.equal(BACKTEST_DEFAULTS.settleMinutes, 150);
});

test("simultaneous matches: a match never learns from another match with the same kickoff, even when the group straddles a cut target", () => {
  const data = groupedLeague(6);
  const recs = buildRecords(data);
  const byInstant = new Map();
  for (const r of recs) { const t = Date.parse(r.m.kickoff_at); (byInstant.get(t) || byInstant.set(t, []).get(t)).push(r); }
  const tampered = buildRecords(data.map((m) => ({ ...m, hg: m.hg + 3 })).map((m, i) => (i % 6 === 0 ? m : data[i]))); // alter one match per slot
  // features of every match in a slot are identical whether or not its slot-mates' results are altered
  const a = new Map(recs.map((r) => [r.m.id, r.xg.join()])), b = new Map(tampered.map((r) => [r.m.id, r.xg.join()]));
  const firstSlot = Date.parse(data[0].kickoff_at);
  for (const r of recs) if (Date.parse(r.m.kickoff_at) <= firstSlot + 4 * 3600e3 * 2) assert.equal(a.get(r.m.id), b.get(r.m.id));
  assert.ok([...byInstant.values()].some((g) => g.length >= 2), "sanity: groups with simultaneous matches exist");
});
