// Offline walk-forward backtest. Input: JSON file produced by `wrangler d1 execute ... --json` (see export-matches.sql)
// or {"matches":[...]}. Output: JSON report on stdout (and --out FILE). Never touches any database or network.
import { readFileSync, writeFileSync } from "node:fs";
import { runBacktest } from "../src/engine/backtest.js";
import { compareOpponentAdjustment } from "../src/engine/experiments.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const outIdx = args.indexOf("--out");
if (!file) { console.error("usage: node scripts/backtest-cli.js matches.json [--out report.json]"); process.exit(2); }
const raw = JSON.parse(readFileSync(file, "utf8"));
const matches = Array.isArray(raw) ? raw.flatMap((r) => r.results || []) : raw.matches || raw.results || [];
if (!matches.length) { console.error("no matches in input"); process.exit(1); }
if (args.includes("--compare-opponent")) {
  // Experiment only (never changes the model): paired temporal comparison of opponent-adjusted ratings vs the current model.
  const cmp = compareOpponentAdjustment(matches);
  console.log(JSON.stringify(cmp, null, 2));
  console.error(`\ndecision: ${cmp.decision} ${cmp.reasons.join("; ")}`);
  process.exit(0);
}
const result = runBacktest(matches);
const text = JSON.stringify(result, null, 2);
if (outIdx >= 0 && args[outIdx + 1]) writeFileSync(args[outIdx + 1], text);
console.log(text);
console.error(`\n${result.message} | eligible=${result.split.eligible} test=${result.split.test.n}`);
