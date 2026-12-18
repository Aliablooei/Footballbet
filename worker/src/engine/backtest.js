// Walk-forward (expanding window, strictly past-only) backtest of the goals markets.
// Pure function of its input: no I/O, no clock. Used by the admin endpoint and scripts/backtest-cli.js.
import { estimateRates, leagueBaseline, teamStrength, RATING_CFG } from "./ratings.js";
import { goalProbabilities, analyzeMatch, MODEL_CONFIG } from "./model.js";
import { fitTemperature, applyBinary, applyMulti, MIN_CALIBRATION_SAMPLES } from "./calibration.js";
import * as M from "./metrics.js";
import { settle } from "./outcome.js";
import { round } from "../lib/util.js";

// settleMinutes: a match result becomes usable as a feature only this long after ITS kickoff (regulation + stoppage +
// margin). Without it a match kicking off 60 minutes after another would "see" a result that did not exist yet.
export const BACKTEST_DEFAULTS = { trainFrac: 0.5, valFrac: 0.2, minHistory: 5, minTestForReliable: 300, histCap: 20, baseCap: 400, settleMinutes: 150, opponentAdjust: false, perMatch: false };
const LINES = [0.5, 1.5, 2.5, 3.5];
const idx1x2 = (hg, ag) => (hg > ag ? 0 : hg === ag ? 1 : 2);

const tms = (m) => new Date(m.kickoff_at).getTime();

/**
 * Chronological feature pass. For every match, features use ONLY matches that had already finished
 * (kickoff + settleMinutes <= this match's kickoff). Matches sharing a kickoff instant form one group: all of them are
 * predicted before any of them (or anything newer) updates the state.
 */
export function buildRecords(matches, o = {}) {
  const opt = { ...BACKTEST_DEFAULTS, ...o };
  const delay = opt.settleMinutes * 60000;
  const sorted = [...matches].sort((a, b) => tms(a) - tms(b));
  const teamHist = new Map(), compBase = new Map();
  const recs = [];
  const cfg = { ...RATING_CFG, opponentAdjust: opt.opponentAdjust === true };
  const OPP = [0.5, 2]; // clamp of the opponent factor so a thin-history opponent cannot explode an observation
  const clampOpp = (v) => Math.min(OPP[1], Math.max(OPP[0], v));
  const apply = (m) => {
    let adjH = {}, adjA = {};
    if (cfg.opponentAdjust) {
      // opponent strength as known BEFORE this match is added (only past information at the moment of application)
      const hh0 = teamHist.get(m.home) || [], ah0 = teamHist.get(m.away) || [];
      const base = leagueBaseline(compBase.get(m.competitionId) || []);
      const H = teamStrength(hh0, base, true, cfg), A = teamStrength(ah0, base, false, cfg);
      adjH = { adjAtt: m.hg / base.home / clampOpp(A.defAll), adjDef: m.ag / base.away / clampOpp(A.attAll) };
      adjA = { adjAtt: m.ag / base.away / clampOpp(H.defAll), adjDef: m.hg / base.home / clampOpp(H.attAll) };
    }
    const push = (t, row) => { const a = teamHist.get(t) || []; a.unshift(row); a.length = Math.min(a.length, opt.histCap); teamHist.set(t, a); };
    push(m.home, { gf: m.hg, ga: m.ag, isHome: true, ...adjH });
    push(m.away, { gf: m.ag, ga: m.hg, isHome: false, ...adjA });
    const b = compBase.get(m.competitionId) || []; b.unshift({ homeGoals: m.hg, awayGoals: m.ag }); b.length = Math.min(b.length, opt.baseCap); compBase.set(m.competitionId, b);
  };
  let applied = 0; // sorted[0..applied) have been applied (kickoff order == order of becoming known, since the delay is constant)
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && tms(sorted[j]) === tms(sorted[i])) j++;
    const group = sorted.slice(i, j), T = tms(sorted[i]);
    while (applied < i && tms(sorted[applied]) + delay <= T) apply(sorted[applied++]);
    for (const m of group) {
      const hh = teamHist.get(m.home) || [], ah = teamHist.get(m.away) || [];
      if (Math.min(hh.length, ah.length) >= opt.minHistory) {
        const base = leagueBaseline(compBase.get(m.competitionId) || []);
        const r = estimateRates(hh, ah, base, cfg);
        recs.push({ m, hh: hh.slice(), ah: ah.slice(), base, xg: [r.home, r.away], raw: goalProbabilities(r.home, r.away) });
      }
    }
    i = j;
  }
  return recs;
}

/**
 * Splits chronologically ordered records into train / validation / test at WHOLE kickoff-group boundaries: matches that
 * share a kickoff instant always land in the same block. Targets are fractions of the record count; each cut moves
 * forward to the next group boundary.
 */
export function splitByKickoffGroups(recs, trainFrac, valFrac) {
  const n = recs.length;
  const boundary = (target) => { let k = Math.max(0, Math.min(n, target)); while (k > 0 && k < n && tms(recs[k - 1].m) === tms(recs[k].m)) k++; return k; };
  const c1 = boundary(Math.floor(n * trainFrac));
  const c2 = Math.max(c1, boundary(c1 + Math.floor(n * valFrac)));
  return { train: recs.slice(0, c1), val: recs.slice(c1, c2), test: recs.slice(c2) };
}

/** matches: [{id, kickoff_at, competitionId, home, away, hg, ag}] (finished, regulation-time scores). */
/**
 * Drops rows that cannot be a valid finished match: missing ids/teams/time, same team on both sides, non-integer or negative
 * scores (cancelled / abandoned / in-play rows arrive with null scores), duplicates (first occurrence wins).
 */
export function sanitizeMatches(matches) {
  const seen = new Set(), keep = [], dropped = { invalid: 0, duplicate: 0 };
  for (const m of matches || []) {
    const okScore = (v) => Number.isInteger(v) && v >= 0 && v <= 30;
    const valid = m && m.id != null && m.home != null && m.away != null && m.home !== m.away && Number.isFinite(Date.parse(m.kickoff_at)) && okScore(m.hg) && okScore(m.ag);
    if (!valid) { dropped.invalid++; continue; }
    if (seen.has(m.id)) { dropped.duplicate++; continue; }
    seen.add(m.id); keep.push(m);
  }
  return { matches: keep, dropped };
}

export function runBacktest(matches, o = {}) {
  const opt = { ...BACKTEST_DEFAULTS, ...o };
  const clean = sanitizeMatches(matches);
  const recs = buildRecords(clean.matches, opt);

  // ---- 2. temporal split
  const n = recs.length;
  const { train, val, test } = splitByKickoffGroups(recs, opt.trainFrac, opt.valFrac);
  const instants = (xs) => new Set(xs.map((r) => tms(r.m)));
  const groupsIntact = ![[train, val], [train, test], [val, test]].some(([x, y]) => { const b = instants(y); return [...instants(x)].some((t) => b.has(t)); });
  const range = (xs) => (xs.length ? { n: xs.length, from: xs[0].m.kickoff_at, to: xs[xs.length - 1].m.kickoff_at } : { n: 0, from: null, to: null });
  const ordered = [...train, ...val, ...test].every((r, k, arr) => k === 0 || tms(arr[k - 1].m) <= tms(r.m));

  // ---- 3. calibration fitted on VALIDATION only
  const samples = (set) => ({
    "1X2": set.map((r) => ({ probs: [r.raw["1X2|HOME"], r.raw["1X2|DRAW"], r.raw["1X2|AWAY"]], y: idx1x2(r.m.hg, r.m.ag) })),
    TOTAL_GOALS: set.flatMap((r) => LINES.map((l) => ({ p: r.raw[`TOTAL_GOALS|OVER_${l}`], y: r.m.hg + r.m.ag > l ? 1 : 0 }))),
    BTTS: set.map((r) => ({ p: r.raw["BTTS|YES"], y: r.m.hg > 0 && r.m.ag > 0 ? 1 : 0 })),
  });
  const vs = samples(val);
  const fits = { "1X2": fitTemperature(vs["1X2"], "multi"), TOTAL_GOALS: fitTemperature(vs.TOTAL_GOALS, "binary"), BTTS: fitTemperature(vs.BTTS, "binary") };
  const T = (g) => (fits[g].fitted ? fits[g].temperature : 1);

  // ---- 4. out-of-sample metrics on TEST
  const evalSet = (set, tOf) => {
    const x12 = set.map((r) => ({ probs: applyMulti([r.raw["1X2|HOME"], r.raw["1X2|DRAW"], r.raw["1X2|AWAY"]], tOf("1X2")), y: idx1x2(r.m.hg, r.m.ag) }));
    const tot = set.flatMap((r) => LINES.map((l) => ({ p: applyBinary(r.raw[`TOTAL_GOALS|OVER_${l}`], tOf("TOTAL_GOALS")), y: r.m.hg + r.m.ag > l ? 1 : 0, line: l })));
    const bt = set.map((r) => ({ p: applyBinary(r.raw["BTTS|YES"], tOf("BTTS")), y: r.m.hg > 0 && r.m.ag > 0 ? 1 : 0 }));
    const pack = (items, multi) => ({ n: items.length, brier: round(M.brier(items, multi)), logLoss: round(M.logLoss(items, multi)), accuracy: round(M.accuracy(items, multi)) });
    const top = x12.map((it) => ({ p: Math.max(...it.probs), y: it.probs.indexOf(Math.max(...it.probs)) === it.y ? 1 : 0 }));
    return {
      "1X2": { ...pack(x12, true), calibrationBins: M.calibrationBins(top) },
      TOTAL_GOALS: { ...pack(tot, false), byLine: Object.fromEntries(LINES.map((l) => [l, pack(tot.filter((t) => t.line === l), false)])), calibrationBins: M.calibrationBins(tot) },
      BTTS: { ...pack(bt, false), calibrationBins: M.calibrationBins(bt) },
    };
  };
  const uncalibrated = evalSet(test, () => 1);
  const calibrated = evalSet(test, T);
  const byLeague = {};
  for (const cid of [...new Set(test.map((r) => r.m.competitionId))]) {
    const sub = test.filter((r) => r.m.competitionId === cid);
    const e = evalSet(sub, T);
    byLeague[cid] = { n: sub.length, "1X2": { brier: e["1X2"].brier, logLoss: e["1X2"].logLoss, accuracy: e["1X2"].accuracy }, TOTAL_GOALS: { brier: e.TOTAL_GOALS.brier, logLoss: e.TOTAL_GOALS.logLoss }, BTTS: { brier: e.BTTS.brier, logLoss: e.BTTS.logLoss } };
  }

  // ---- 5. hypothetical signals on TEST (lineups assumed confirmed; no odds)
  const calMap = Object.fromEntries(Object.entries(fits).map(([g, f]) => [g, f.fitted ? { fitted: true, temperature: f.temperature, n: f.n, eceAfter: f.eceAfter } : { fitted: false }]));
  const sig = { A: { n: 0, hits: 0 }, B: { n: 0, hits: 0 } }, byMarket = {};
  const roiRows = [], clvRows = [];
  for (const r of test) {
    const res = analyzeMatch({ homeHist: r.hh, awayHist: r.ah, baseline: r.base, tier: 1, lineup: { confirmed: true, absences: 0 }, calibration: calMap, history: {}, odds: [], cornerHist: null });
    if (!res.ok) continue;
    for (const p of res.predictions.filter((x) => x.signal)) {
      const won = settle(p.market, p.selection, r.m.hg, r.m.ag);
      if (won == null) continue;
      sig[p.level].n++; sig[p.level].hits += won ? 1 : 0;
      const bm = (byMarket[p.market] ||= { A: { n: 0, hits: 0 }, B: { n: 0, hits: 0 } });
      bm[p.level].n++; bm[p.level].hits += won ? 1 : 0;
      const od = opt.oddsFor?.(r.m.id, p.market, p.selection);
      if (od?.taken) { roiRows.push({ odds: od.taken, won }); clvRows.push({ taken: od.taken, closing: od.closing }); }
    }
  }
  const rate = (x) => ({ n: x.n, hitRate: x.n ? round(x.hits / x.n) : null });
  const reasons = [];
  if (test.length < opt.minTestForReliable) reasons.push(`test_set_too_small:${test.length}<${opt.minTestForReliable}`);
  for (const g of Object.keys(fits)) if (!fits[g].fitted) reasons.push(`calibration_not_fitted:${g}:${fits[g].reason}(${fits[g].n}/${MIN_CALIBRATION_SAMPLES})`);
  const reliable = reasons.length === 0;
  const perMatch = opt.perMatch ? test.map((r) => {
    const x = applyMulti([r.raw["1X2|HOME"], r.raw["1X2|DRAW"], r.raw["1X2|AWAY"]], T("1X2"));
    const ll = (p, y) => -Math.log(Math.max(y ? p : 1 - p, 1e-9));
    const goals = LINES.map((l) => ll(applyBinary(r.raw[`TOTAL_GOALS|OVER_${l}`], T("TOTAL_GOALS")), r.m.hg + r.m.ag > l ? 1 : 0));
    return { id: r.m.id, ll1x2: -Math.log(Math.max(x[idx1x2(r.m.hg, r.m.ag)], 1e-9)), llGoals: goals.reduce((a, b) => a + b, 0) / goals.length, llBtts: ll(applyBinary(r.raw["BTTS|YES"], T("BTTS")), r.m.hg > 0 && r.m.ag > 0 ? 1 : 0) };
  }) : undefined;
  return {
    modelVersion: MODEL_CONFIG.id,
    dataQuality: { input: (matches || []).length, used: clean.matches.length, droppedInvalid: clean.dropped.invalid, droppedDuplicate: clean.dropped.duplicate },
    perMatch,
    config: { ...opt, oddsFor: undefined },
    split: { eligible: n, train: range(train), validation: range(val), test: range(test), chronological: ordered, groupsIntact, unit: "whole kickoff groups" },
    roles: {
      train: "NOT used to fit any parameter in this version: model parameters (decay, shrinkage, baselines priors) are fixed constants. Train records only warm up the walk-forward state and are reported for transparency.",
      validation: "Used ONLY to fit the calibration temperatures.",
      test: "Used ONLY for the final out-of-sample evaluation and hypothetical signals; never used for fitting.",
    },
    calibration: fits,
    metrics: { uncalibrated, calibrated, byLeague },
    signals: { A: rate(sig.A), B: rate(sig.B), byMarket: Object.fromEntries(Object.entries(byMarket).map(([m, v]) => [m, { A: rate(v.A), B: rate(v.B) }])) },
    clv: M.clv(clvRows), roi: M.roi(roiRows),
    corners: { backtested: false, reliable: false, reason: "no_historical_corner_data", note: "Corner signals and corner value bets are disabled until a corner backtest on real historical corner data exists." },
    reliable, reasons,
    message: reliable ? "evaluation_reliable" : "evaluation_not_reliable: " + reasons.join("; "),
    caveats: [
      "Goals markets only. Corners cannot be backtested without historical corner data.",
      "Hypothetical signals assume official lineups were confirmed; historical lineups are not part of this dataset.",
      "CLV and ROI are null unless real taken AND closing odds are supplied; fair odds are never used for ROI.",
      "Temperatures are fitted on the validation block only; metrics are reported on the later test block.",
      opt.opponentAdjust ? "EXPERIMENTAL opponent-adjusted ratings were used in this run (not the production model)." : "No opponent-strength adjustment in the production model: team ratings use goals for/against against whoever the opposition was (see engine/experiments.js for the tested alternative).",
    ],
  };
}
