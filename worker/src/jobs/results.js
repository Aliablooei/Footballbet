import * as repo from "../db/repo.js";
import { createProvider } from "../lib/provider.js";
import { settle } from "../engine/outcome.js";
import { isCancelled } from "../lib/parsers.js";
import { nowIso } from "../lib/util.js";

export async function updateResults(env, db, { kind = "auto", fetchImpl, now = nowIso() } = {}) {
  const pending = await repo.matchesAwaitingResult(db, now, 20);
  if (!pending.length) return { checked: 0 };
  const provider = createProvider(env, db, { kind, fetchImpl });
  const fixtures = await provider.fixturesByIds(pending.map((p) => p.provider_fixture_id));
  const r = await repo.upsertFixtures(db, fixtures);
  return { checked: pending.length, returned: fixtures.length, ...r };
}

/** Corner statistics for finished matches of teams playing soon (feeds the corners model; lowest priority). */
export async function collectStats(env, db, { limit = 3, kind = "auto", fetchImpl, now = nowIso(), canContinue = () => true } = {}) {
  const todo = await repo.matchesNeedingStats(db, now, limit);
  const provider = createProvider(env, db, { kind, fetchImpl });
  let saved = 0, withCorners = 0;
  for (const m of todo) {
    if (!canContinue()) break;
    const stats = await provider.statistics(m.provider_fixture_id);
    saved++;
    if (await repo.saveTeamStats(db, m, stats)) withCorners++;
  }
  return { attempted: saved, withCorners };
}

export async function evaluateSignals(db, { now = nowIso() } = {}) {
  const rows = await repo.unevaluatedSignals(db, 300);
  const evals = [];
  for (const r of rows) {
    if (isCancelled(r.status)) { evals.push({ sid: r.signal_id, status: "cancelled", outcome: r.status }); continue; }
    const corners = r.corner_rows >= 2 ? r.corners_total : null;
    const won = settle(r.market, r.selection, r.home_score, r.away_score, corners);
    if (won == null) {
      const old = new Date(now) - new Date(r.kickoff_at) > 48 * 3600e3;
      if (r.market === "TOTAL_CORNERS" && !old) continue; // wait for corner statistics
      evals.push({ sid: r.signal_id, status: "void", outcome: r.market === "TOTAL_CORNERS" ? "corner_data_missing" : "no_result" });
      continue;
    }
    evals.push({ sid: r.signal_id, status: won ? "won" : "lost", outcome: r.market === "TOTAL_CORNERS" ? `corners:${corners}` : `${r.home_score}-${r.away_score}` });
  }
  await repo.saveEvaluations(db, evals);
  return { evaluated: evals.length };
}
