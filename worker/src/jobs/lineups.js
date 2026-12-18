import * as repo from "../db/repo.js";
import { createProvider } from "../lib/provider.js";
import { addMinutes, nowIso } from "../lib/util.js";

export const LINEUP_OFFSETS_MIN = [60, 40, 25]; // minutes before kickoff for checks 1..3
export const PLAN_HORIZON_HOURS = 6;
const MAX_ATTEMPTS = LINEUP_OFFSETS_MIN.length;

/** Next check time after `attempts` checks, or null when exhausted (no analysis will happen for this match). */
export function nextLineupCheck(kickoffIso, attempts, now = nowIso()) {
  if (attempts >= MAX_ATTEMPTS) return null;
  const t = addMinutes(kickoffIso, -LINEUP_OFFSETS_MIN[attempts]);
  const earliest = addMinutes(now, 5);
  const when = t > earliest ? t : earliest;
  return when >= addMinutes(kickoffIso, -5) ? null : when;
}

/**
 * One lineup request for one match. Analysis is NEVER triggered from here; it only records confirmation.
 * `manual` bypasses the job schedule (admin tool) but not the "kickoff not passed" rule.
 */
export async function scanLineups(env, db, job, { kind = "auto", fetchImpl, now = nowIso(), breaker = null } = {}) {
  const provider = createProvider(env, db, { kind, fetchImpl, breaker });
  const lineup = await provider.lineups(job.provider_fixture_id);
  if (lineup.confirmed) {
    const changed = await repo.confirmLineups(db, job.match_id, job.job_id ?? null, { teams: lineup.teams });
    return { confirmed: true, changed };
  }
  if (job.job_id) {
    const attempts = (job.attempts ?? 0) + 1;
    const next = nextLineupCheck(job.kickoff_at, attempts, now);
    await repo.updateJob(db, job.job_id, next ? { attempts, scheduledAt: next } : { attempts, status: "cancelled", error: "lineups_not_published_in_window" });
    return { confirmed: false, attempts, next, exhausted: !next };
  }
  return { confirmed: false };
}
