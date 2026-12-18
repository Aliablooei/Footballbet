import * as repo from "../db/repo.js";
import { withQueryBudget, isD1Budget } from "../lib/budget.js";
import { nowIso, newId, redact, HttpError, providerDiag, sanitizeDiag } from "../lib/util.js";
import { isProviderRateLimited } from "../lib/provider.js";
import { nextBackoff, inBackoff } from "../lib/backoff.js";
import { syncCompetitionFixtures, SYNC_INTERVAL_HOURS } from "./sync.js";
import { dueLineupJobs } from "../db/repo.js";
import { scanLineups, PLAN_HORIZON_HOURS, LINEUP_OFFSETS_MIN } from "./lineups.js";
import { analyzeOne } from "./analysis.js";
import { updateResults, collectStats, evaluateSignals } from "./results.js";

const RESULTS_THROTTLE_MIN = 30;
export const CLOSING_RESERVE = 2; // finishCronRun + releaseLock
export const MAX_REPORT_ERRORS = 25; // bounds the Cron report stored in D1
const isQuota = (e) => e instanceof HttpError && (e.code === "quota_exhausted" || e.code === "task_budget_exhausted" || e.code === "provider_not_configured");

/**
 * One scheduler tick (Cron). Re-entrancy is prevented by a D1 lock; every API call goes through the atomic quota
 * choke point; D1 statements are counted against a per-invocation budget so the Worker never trips platform limits.
 * Order = time-critical work first (lineups -> analysis), then bookkeeping, then bulk sync.
 */
export async function runTick(env, rawDb, { fetchImpl, now = nowIso(), only = null } = {}) {
  const owner = newId("tick");
  // The budget wraps EVERYTHING of this invocation: lock, cron_runs start/finish, lock release included.
  // CLOSING_RESERVE statements (finishCronRun + releaseLock) are held back so the lock can always be released.
  const db = withQueryBudget(rawDb, Number(env.D1_QUERY_LIMIT) || 45, { reserve: CLOSING_RESERVE });
  if (!(await repo.acquireLock(db, "cron", owner, 540))) return { skipped: "locked" };
  const report = { at: now, steps: {}, errors: [] };
  // One circuit breaker per Cron run, shared by EVERY provider call of EVERY step (it lives in the provider choke point).
  // After the first rate limit no further API-Football request is sent in this run; local work (analysis from stored
  // history, evaluation) continues. Nothing is persisted across runs: the next Cron run simply tries again.
  const breaker = { tripped: null };
  // Every error entry keeps code + redacted message; provider failures additionally carry allow-listed, bounded diagnostics.
  report.errors_dropped = 0;
  const addError = (entry, e) => {
    if (report.errors.length >= MAX_REPORT_ERRORS) { report.errors_dropped++; return; }
    const out = { ...entry, code: e.code || entry.code || "error", message: redact(e.message ?? entry.message, env) };
    const d = e ? providerDiag(e, env) : null;
    if (d) out.provider = d;
    report.errors.push(out);
  };
  const noteTrip = (name) => {
    if (!breaker.tripped || report.providerRateLimit) return;
    const t = breaker.tripped;
    const d = sanitizeDiag(t.diag, env);
    report.providerRateLimit = { step: name, endpoint: t.endpoint, status: t.status, retry_after_sec: t.retryAfterSec, at: t.at, ...(d ? { provider: d } : {}) };
    addError({ step: name, code: "provider_rate_limited", message: `API-Football rate-limited ${t.endpoint}; no further provider requests in this run`, provider: d }, { code: "provider_rate_limited", message: `API-Football rate-limited ${t.endpoint}; no further provider requests in this run` });
  };
  const runId = await repo.startCronRun(db, only ? `tick:${only}` : "tick");
  const step = async (name, minQueries, fn, { provider = false } = {}) => {
    if (only && only !== name) return;
    if (provider && breaker.tripped) { report.steps[name] = { deferred: "provider_rate_limited" }; return; }
    if (db.remaining() < minQueries) { report.steps[name] = { deferred: "d1_query_budget" }; return; }
    try { report.steps[name] = await fn(); }
    catch (e) {
      if (isProviderRateLimited(e)) report.steps[name] = { stoppedBy: "provider_rate_limited" };
      else if (isD1Budget(e)) report.steps[name] = { stoppedBy: "d1_query_budget" };
      else {
        report.steps[name] = { error: e.code || "error" };
        if (!isQuota(e)) addError({ step: name }, e);
        else report.steps[name].quota = true;
      }
    }
    noteTrip(name);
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
        if (breaker.tripped) { out.stoppedBy = "provider_rate_limited"; break; }
        try {
          const r = await scanLineups(env, db, job, { kind: "auto", fetchImpl, now, breaker });
          out.checked++; if (r.confirmed) out.confirmed++;
        } catch (e) { if (isD1Budget(e)) { out.stoppedBy = "d1_query_budget"; break; } if (isProviderRateLimited(e)) { out.stoppedBy = "provider_rate_limited"; break; } if (isQuota(e)) { out.stoppedBy = e.code; break; } addError({ step: "lineups", match: job.match_id }, e); }
      }
      return out;
    }, { provider: true });

    await step("analysis", 32, async () => {
      const ready = await repo.readyForAnalysis(db, now, 10);
      const out = { ready: ready.length, analyzed: 0, failed: 0, skipped: 0, stoppedBy: null };
      for (const m of ready) {
        if (db.remaining() < 32) { out.stoppedBy = "d1_query_budget"; break; }
        try {
          const r = await analyzeOne(env, db, m.id, { kind: "auto", fetchImpl, now, breaker });
          if (r.analyzed) out.analyzed++; else if (r.failed) out.failed++; else out.skipped++;
        } catch (e) { if (isD1Budget(e)) { out.stoppedBy = "d1_query_budget"; break; } addError({ step: "analysis", match: m.id }, e); }
      }
      return out;
    });

    await step("results", 20, async () => {
      const last = await repo.getSetting(db, "throttle:results");
      if (last && (new Date(now) - new Date(last)) / 60000 < RESULTS_THROTTLE_MIN) return { throttled: true };
      const r = await updateResults(env, db, { kind: "auto", fetchImpl, now, breaker });
      await repo.setSetting(db, "throttle:results", now, "last automatic results check");
      return r;
    }, { provider: true });

    await step("evaluate", 6, () => evaluateSignals(db, { now }));

    await step("sync", 24, async () => {
      const comps = await repo.competitionsForSync(db);
      const last = await repo.lastSyncs(db);
      const backoffs = await repo.syncBackoffs(db);
      const out = { due: 0, synced: [], skippedNoSeason: [], backedOff: [], recovered: [], stoppedBy: null };
      // A failed competition is parked (per-competition backoff in system_settings) and the loop simply moves on to the
      // next one; nothing is parked for good because every backoff has a capped `next_at` (see lib/backoff.js).
      const park = async (c, e) => {
        const st = nextBackoff(backoffs[c.id], e, now, env);
        backoffs[c.id] = st;
        await repo.setSyncBackoff(db, c.id, st);
        out.backedOff.push({ competition: c.id, class: st.class, state: st.state, fails: st.fails, until: st.next_at, new: true });
      };
      for (const c of comps) {
        const stale = !last[c.id] || (new Date(now) - new Date(last[c.id])) / 3600e3 >= SYNC_INTERVAL_HOURS;
        if (!stale) continue;
        if (!c.season) { out.skippedNoSeason.push(c.id); continue; }
        const bo = backoffs[c.id];
        if (inBackoff(bo, now)) { out.backedOff.push({ competition: c.id, class: bo.class, state: bo.state, fails: bo.fails, until: bo.next_at }); continue; }
        out.due++;
        if (db.remaining() < 24) { out.stoppedBy = "d1_query_budget"; break; }
        if (breaker.tripped) { out.stoppedBy = "provider_rate_limited"; break; }
        try {
          await syncCompetitionFixtures(env, db, c, { kind: "auto", fetchImpl, breaker, hadBackoff: !!bo });
          out.synced.push(c.id);
          if (bo) { delete backoffs[c.id]; out.recovered.push(c.id); }
        } catch (e) {
          if (isD1Budget(e)) { out.stoppedBy = "d1_query_budget"; break; }
          if (isQuota(e)) { out.stoppedBy = e.code; break; }
          const rl = isProviderRateLimited(e);
          try { await park(c, e); } catch (pe) { if (isD1Budget(pe)) { out.stoppedBy = "d1_query_budget"; break; } }
          if (rl) { out.stoppedBy = "provider_rate_limited"; break; }
          addError({ step: "sync", competition: c.id }, e);
        }
      }
      return out;
    }, { provider: true });

    await step("stats", 14, async () => collectStats(env, db, { limit: 3, kind: "auto", fetchImpl, now, breaker, canContinue: () => db.remaining() >= 12 }), { provider: true });
    if (db.remaining() >= 1) { try { await repo.purgeExpiredCache(db); } catch { /* housekeeping only */ } }
  } finally {
    db.openReserve();
    // finishCronRun and releaseLock are exactly 2 more statements, so the reported figure is the real total.
    report.d1_queries = db.used() + CLOSING_RESERVE;
    try { await repo.finishCronRun(db, runId, report.errors.length ? "partial" : "ok", report); } catch { /* reported via return value */ }
    try { await repo.releaseLock(db, "cron", owner); } catch { /* lock expires by TTL */ }
  }
  return report;
}
