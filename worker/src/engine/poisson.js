// Pure probability math: Poisson score grid, market derivation, negative binomial.

const LG_CACHE = [0, 0];
export function logFactorial(n) {
  for (let i = LG_CACHE.length; i <= n; i++) LG_CACHE[i] = LG_CACHE[i - 1] + Math.log(i);
  return LG_CACHE[n];
}
export function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  return Math.exp(k * Math.log(lambda) - lambda - logFactorial(k));
}

/** Lanczos log-gamma (for the negative binomial with real-valued dispersion). */
export function logGamma(z) {
  const g = 7, c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  z -= 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) x += c[i] / (z + i);
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Negative binomial pmf with mean m and dispersion r (variance = m + m^2/r). */
export function negBinPmf(k, m, r) {
  if (m <= 0) return k === 0 ? 1 : 0;
  const p = r / (r + m);
  return Math.exp(logGamma(k + r) - logGamma(r) - logFactorial(k) + r * Math.log(p) + k * Math.log(1 - p));
}

export function pmfArray(pmf, max) {
  const a = [];
  let s = 0;
  for (let k = 0; k <= max; k++) { const v = pmf(k); a.push(v); s += v; }
  return a.map((v) => v / s);
}

/** Independent-Poisson scoreline grid, normalised to sum to 1 over 0..max goals. */
export function scoreGrid(lambdaHome, lambdaAway, max = 12) {
  const h = pmfArray((k) => poissonPmf(k, lambdaHome), max);
  const a = pmfArray((k) => poissonPmf(k, lambdaAway), max);
  return h.map((ph) => a.map((pa) => ph * pa));
}

export const GOAL_LINES = [0.5, 1.5, 2.5, 3.5];

export function marketsFromGrid(grid, lines = GOAL_LINES) {
  let home = 0, draw = 0, away = 0, btts = 0;
  const totalDist = new Array(grid.length * 2 - 1).fill(0);
  for (let i = 0; i < grid.length; i++) {
    for (let j = 0; j < grid[i].length; j++) {
      const p = grid[i][j];
      if (i > j) home += p; else if (i === j) draw += p; else away += p;
      if (i > 0 && j > 0) btts += p;
      totalDist[i + j] += p;
    }
  }
  const over = {};
  for (const line of lines) {
    let u = 0;
    for (let g = 0; g <= Math.floor(line); g++) u += totalDist[g];
    over[line] = 1 - u;
  }
  return { home, draw, away, btts, over, totalDist };
}

export function overProbFromDist(dist, line) {
  let u = 0;
  for (let k = 0; k <= Math.floor(line) && k < dist.length; k++) u += dist[k];
  return 1 - u;
}
