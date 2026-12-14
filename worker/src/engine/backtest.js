// Walk-forward (expanding window, strictly past-only) backtest of the goals markets.
// Pure function of its input: no I/O, no clock. Used by the admin endpoint and scripts/backtest-cli.js.
import { estimateRates, leagueBaseline, RATING_CFG } from "./ratings.js";
import { goalProbabilities, analyzeMatch, MODEL_CONFIG } from "./model.js";
import { fitTemperature, applyBinary, applyMulti, MIN_CALIBRATION_SAMPLES } from "./calibration.js";
import * as M from "./metrics.js";
import { settle } from "./outcome.js";
import { round } from "../lib/util.js";

export const BACKTEST_DEFAULTS = { trainFrac: 0.5, valFrac: 0.2, minHistory: 5, minTestForReliable: 300, histCap: 20, baseCap: 400 };
const LINES = [0.5, 1.5, 2.5, 3.5];
const idx1x2 = (hg, ag) => (hg > ag ? 0 : hg === ag ? 1 : 2);

/**
 * Chronological feature pass. For every match, features use ONLY matches with a strictly earlier kickoff time
 * (matches sharing a kickoff time are predicted before any of them updates the state).
 */
export function buildRecords(matches, o = {}) {
  const opt = { ...BACKTEST_DEFAULTS, ...o };
  const sorted = [...matches].sort((a, b) => new Date(a.kickoff_at) - new Date(b.kickoff_at));
  const teamHist = new Map(), compBase = new Map();
  const recs = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && sorted[j].kickoff_at === sorted[i].kickoff_at) j++;
    const group = sorted.slice(i, j);
    for (const m of group) {
      const hh = teamHist.get(m.home) || [], ah = teamHist.get(m.away) || [];
      if (Math.min(hh.length, ah.length) >= opt.minHistory) {
        const base = leagueBaseline(compBase.get(m.competitionId) || []);
        const r = estimateRates(hh, ah, base, RATING_CFG);
        recs.push({ m, hh: hh.slice(), ah: ah.slice(), base, xg: [r.home, r.away], raw: goalProbabilities(r.home, r.away) });
      }
    }
    for (const m of group) {
      const push = (t, row) => { const a = teamHist.get(t) || []; a.unshift(row); a.length = Math.min(a.length, opt.histCap); teamHist.set(t, a); };
      push(m.home, { gf: m.hg, ga: m.ag, isHome: true });
      push(m.away, { gf: m.ag, ga: m.hg, isHome: false });
      const b = compBase.get(m.competitionId) || []; b.unshift({ homeGoals: m.hg, awayGoals: m.ag }); b.length = Math.min(b.length, opt.baseCap); compBase.set(m.competitionId, b);
    }
    i = j;
  }
  return recs;
}

/** matches: [{id, kickoff_at, competitionId, home, away, hg, ag}] (finished, regulation-time scores). */
export function runBacktest(matches, o = {}) {
  const opt = { ...BACKTEST_DEFAULTS, ...o };
  const recs = buildRecords(matches, opt);

  // ---- 2. temporal split
  const n = recs.length;
  const nTrain = Math.floor(n * opt.trainFrac), nVal = Math.floor(n * opt.valFrac);
  const split = (a, b) => recs.slice(a, b);
  const train = split(0, nTrain), val = split(nTrain, nTrain + nVal), test = split(nTrain + nVal, n);
  const range = (xs) => (xs.length ? { n: xs.length, from: xs[0].m.kickoff_at, to: xs[xs.length - 1].m.kickoff_at } : { n: 0, from: null, to: null });
  const ordered = [...train, ...val, ...test].every((r, k, arr) => k === 0 || new Date(arr[k - 1].m.kickoff_at) <= new Date(r.m.kickoff_at));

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
  return {
    modelVersion: MODEL_CONFIG.id,
    config: { ...opt, oddsFor: undefined },
    split: { eligible: n, train: range(train), validation: range(val), test: range(test), chronological: ordered },
    calibration: fits,
    metrics: { uncalibrated, calibrated, byLeague },
    signals: { A: rate(sig.A), B: rate(sig.B), byMarket: Object.fromEntries(Object.entries(byMarket).map(([m, v]) => [m, { A: rate(v.A), B: rate(v.B) }])) },
    clv: M.clv(clvRows), roi: M.roi(roiRows),
    reliable, reasons,
    message: reliable ? "evaluation_reliable" : "evaluation_not_reliable: " + reasons.join("; "),
    caveats: [
      "Goals markets only. Corners cannot be backtested without historical corner data.",
      "Hypothetical signals assume official lineups were confirmed; historical lineups are not part of this dataset.",
      "CLV and ROI are null unless real taken AND closing odds are supplied; fair odds are never used for ROI.",
      "Temperatures are fitted on the validation block only; metrics are reported on the later test block.",
      "No opponent-strength adjustment: team ratings use goals for/against against whoever the opposition was.",
    ],
  };
}
