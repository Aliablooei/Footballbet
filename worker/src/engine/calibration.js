import { clamp } from "../lib/util.js";

export const MIN_CALIBRATION_SAMPLES = 200;
const EPS = 1e-9;
const logit = (p) => Math.log(clamp(p, 1e-6, 1 - 1e-6) / (1 - clamp(p, 1e-6, 1 - 1e-6)));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/** Temperature scaling for a binary probability. T>1 softens, T<1 sharpens, T=1 is identity. */
export function applyBinary(p, T = 1) { return sigmoid(logit(p) / T); }

/** Temperature scaling for a multi-class distribution (softmax over log-probs / T). */
export function applyMulti(probs, T = 1) {
  const z = probs.map((p) => Math.log(Math.max(p, EPS)) / T);
  const m = Math.max(...z);
  const e = z.map((v) => Math.exp(v - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}

export function logLossBinary(samples, T) {
  let s = 0;
  for (const { p, y } of samples) { const q = clamp(applyBinary(p, T), EPS, 1 - EPS); s += -(y ? Math.log(q) : Math.log(1 - q)); }
  return s / samples.length;
}
export function logLossMulti(samples, T) {
  let s = 0;
  for (const { probs, y } of samples) s += -Math.log(Math.max(applyMulti(probs, T)[y], EPS));
  return s / samples.length;
}

export function ece(pairs, bins = 10) {
  if (!pairs.length) return null;
  const b = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
  for (const { p, y } of pairs) { const i = Math.min(bins - 1, Math.floor(p * bins)); b[i].n++; b[i].p += p; b[i].y += y; }
  return b.reduce((s, x) => s + (x.n ? (x.n / pairs.length) * Math.abs(x.p / x.n - x.y / x.n) : 0), 0);
}

function golden(f, lo, hi, iters = 60) {
  const phi = (Math.sqrt(5) - 1) / 2;
  let a = lo, b = hi, c = b - phi * (b - a), d = a + phi * (b - a);
  let fc = f(c), fd = f(d);
  for (let i = 0; i < iters; i++) {
    if (fc < fd) { b = d; d = c; fd = fc; c = b - phi * (b - a); fc = f(c); }
    else { a = c; c = d; fc = fd; d = a + phi * (b - a); fd = f(d); }
  }
  return (a + b) / 2;
}

/**
 * Fits the temperature on a VALIDATION sample (caller must keep it temporally separate from the test set).
 * kind 'binary': samples [{p, y:0|1}]   kind 'multi': samples [{probs:[...], y:classIndex}]
 */
export function fitTemperature(samples, kind = "binary", { minSamples = MIN_CALIBRATION_SAMPLES, lo = 0.4, hi = 4 } = {}) {
  const n = samples.length;
  if (n < minSamples) return { fitted: false, temperature: 1, n, reason: "insufficient_samples", minSamples };
  const f = kind === "binary" ? (T) => logLossBinary(samples, T) : (T) => logLossMulti(samples, T);
  const T = golden(f, lo, hi);
  const pairsFor = (t) => kind === "binary"
    ? samples.map((s) => ({ p: applyBinary(s.p, t), y: s.y }))
    : samples.map((s) => { const q = applyMulti(s.probs, t); let k = 0; q.forEach((v, i) => { if (v > q[k]) k = i; }); return { p: q[k], y: k === s.y ? 1 : 0 }; });
  return { fitted: true, temperature: T, n, loglossBefore: f(1), loglossAfter: f(T), eceBefore: ece(pairsFor(1)), eceAfter: ece(pairsFor(T)) };
}
