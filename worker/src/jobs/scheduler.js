import * as repo from "../db/repo.js";
import { withQueryBudget } from "../lib/budget.js";
import { nowIso, newId, redact, HttpError } from "../lib/util.js";
import { syncCompetitionFixtures, SYNC_INTERVAL_HOURS } from "./sync.js";
import { dueLineupJobs } from "../db/repo.js";
import { scanLineups, PLAN_HORIZON_HOURS, LINEUP_OFFSETS_MIN } from "./lineups.js";
import { analyzeOne } from "./analysis.js";
import { updateResults, collectStats, evaluateSignals } from "./results.js";

const RESULTS_THROTTLE_MIN = 30;
const isQuota = (e) => e instanceof HttpError && (e.code === "quota_exhausted" || e.code === "task_budget_exhausted" || e.code === "provider_not_configured");

/**
 * One scheduler tick (Cron). Re-entrancy is prevented by a D1 lock; every API call goes through the atomic quota
 * choke point; D1 statements are counted against a per-invocation budget so the Worker never trips platform limits.
 * Order = time-critical work first (lineups -> analysis), then bookkeeping, then bulk sync.
 */
export async function runTick(env, rawDb, { fetchImpl, now = nowIso(), only = null } = {}) {
  const owner = newId("tick");
  if (!(await repo.acquireLock(rawDb, "cron", owner, 540))) return { skipped: "locked" };
  const db = withQueryBudget(rawDb, Number(env.D1_QUERY_LIMIT) || 45);
  const report = { at: now, steps: {}, errors: [] };
  const runId = await repo.startCronRun(db, only ? `tick:${only}` : "tick");
  const step = async (name, minQueries, fn) => {
    if (only && only !== name) return;
    if (db.remaining() < minQueries) { report.steps[name] = { deferred: "d1_query_budget" }; return; }
    try { report.steps[name] = await fn(); }
    catch (e) {
      report.steps[name] = { error: e.code || "error" };
      if (!isQuota(e)) report.errors.push({ step: name, code: e.code || "error", message: redact(e.message, env) });
      else report.steps[name].quota = true;
    }
  };

  try {
    await step("plan", 4, async () => ({
      planned: await repo.planLineupJobs(db, now, PLAN_HORIZON_HOURS, LINEUP_OFFSETS_MIN[0]),
      expired: await repo.expireStaleJobs(db, now),
    }));

    await step("lineups", 10, async () => {
      const due = await dueLineupJobs(db, now, 12);
      const out = { due: due.length, checked: 0, confirmed: 0, stoppedBy: null };
      for (const job of due) {
        if (db.remaining() < 10) { out.stoppedBy = "d1_query_budget"; break; }
        try {
          const r = await scanLineups(env, db, job, { kind: "auto", fetchImpl, now });
          out.checked++; if (r.confirmed) out.confirmed++;
        } catch (e) { if (isQuota(e)) { out.stoppedBy = e.code; break; } report.errors.push({ step: "lineups", match: job.match_id, code: e.code || "error", message: redact(e.message, env) }); }
      }
      return out;
    });

    await step("analysis", 32, async () => {
      const ready = await repo.readyForAnalysis(db, now, 10);
      const out = { ready: ready.length, analyzed: 0, failed: 0, skipped: 0, stoppedBy: null };
      for (const m of ready) {
        if (db.remaining() < 32) { out.stoppedBy = "d1_query_budget"; break; }
        try {
          const r = await analyzeOne(env, db, m.id, { kind: "auto", fetchImpl, now });
          if (r.analyzed) out.analyzed++; else if (r.failed) out.failed++; else out.skipped++;
        } catch (e) { report.errors.push({ step: "analysis", match: m.id, code: e.code || "error", message: redact(e.message, env) }); }
      }
      return out;
    });

    await step("results", 20, async () => {
      const last = await repo.getSetting(db, "throttle:results");
      if (last && (new Date(now) - new Date(last)) / 60000 < RESULTS_THROTTLE_MIN) return { throttled: true };
      const r = await updateResults(env, db, { kind: "auto", fetchImpl, now });
      await repo.setSetting(db, "throttle:results", now, "last automatic results check");
      return r;
    });

    await step("evaluate", 6, () => evaluateSignals(db, { now }));

    await step("sync", 24, async () => {
      const comps = await repo.competitionsForSync(db);
      const last = await repo.lastSyncs(db);
      const out = { due: 0, synced: [], skippedNoSeason: [], stoppedBy: null };
      for (const c of comps) {
        const stale = !last[c.id] || (new Date(now) - new Date(last[c.id])) / 3600e3 >= SYNC_INTERVAL_HOURS;
        if (!stale) continue;
        if (!c.season) { out.skippedNoSeason.push(c.id); continue; }
        out.due++;
        if (db.remaining() < 24) { out.stoppedBy = "d1_query_budget"; break; }
        try { await syncCompetitionFixtures(env, db, c, { kind: "auto", fetchImpl }); out.synced.push(c.id); }
        catch (e) { if (isQuota(e)) { out.stoppedBy = e.code; break; } report.errors.push({ step: "sync", competition: c.id, code: e.code || "error", message: redact(e.message, env) }); }
      }
      return out;
    });

    await step("stats", 14, async () => collectStats(env, db, { limit: 3, kind: "auto", fetchImpl, now, canContinue: () => db.remaining() >= 12 }));
    await repo.purgeExpiredCache(db).catch(() => {});
  } finally {
    report.d1_queries = db.used();
    await repo.finishCronRun(rawDb, runId, report.errors.length ? "partial" : "ok", report).catch(() => {});
    await repo.releaseLock(rawDb, "cron", owner).catch(() => {});
  }
  return report;
}
