import { dayUtc, nowIso } from "./util.js";

export const LIMITS = { auto: 80, total: 90 };
/** Soft per-task daily budgets for AUTOMATIC calls (sum = 80). Hard caps above are always enforced atomically. */
export const TASK_BUDGET = { sync: 12, lineups: 30, analysis: 22, results: 10, stats: 6 };

/**
 * Atomically reserves one API request. A single `UPDATE ... WHERE used < limit` statement is the
 * only thing that can grant quota, so concurrent invocations cannot jointly exceed the caps.
 * kind: 'auto' (counts against auto 80 and total 90) | 'manual' (total 90 only).
 */
export async function reserveQuota(db, { kind = "auto", day = dayUtc(), task = null, limits = LIMITS } = {}) {
  const t = nowIso();
  await db.prepare("INSERT OR IGNORE INTO api_quota_daily(day,auto_used,manual_used,total_used,updated_at) VALUES(?,0,0,0,?)").bind(day, t).run();
  const res = kind === "auto"
    ? await db.prepare("UPDATE api_quota_daily SET auto_used=auto_used+1,total_used=total_used+1,updated_at=? WHERE day=? AND auto_used<? AND total_used<?").bind(t, day, limits.auto, limits.total).run()
    : await db.prepare("UPDATE api_quota_daily SET manual_used=manual_used+1,total_used=total_used+1,updated_at=? WHERE day=? AND total_used<?").bind(t, day, limits.total).run();
  const granted = (res.meta?.changes ?? 0) === 1;
  if (granted && task) {
    await db.prepare("INSERT INTO api_quota_task_daily(day,task,used) VALUES(?,?,1) ON CONFLICT(day,task) DO UPDATE SET used=used+1").bind(day, task).run();
  }
  return granted;
}

export async function quotaStatus(db, day = dayUtc()) {
  const row = await db.prepare("SELECT auto_used,manual_used,total_used,updated_at FROM api_quota_daily WHERE day=?").bind(day).first();
  const tasks = await db.prepare("SELECT task,used FROM api_quota_task_daily WHERE day=?").bind(day).all();
  const used = row || { auto_used: 0, manual_used: 0, total_used: 0, updated_at: null };
  return {
    day,
    auto_used: used.auto_used, manual_used: used.manual_used, total_used: used.total_used,
    auto_limit: LIMITS.auto, total_limit: LIMITS.total,
    auto_remaining: Math.max(0, Math.min(LIMITS.auto - used.auto_used, LIMITS.total - used.total_used)),
    total_remaining: Math.max(0, LIMITS.total - used.total_used),
    by_task: Object.fromEntries((tasks.results || []).map((r) => [r.task, r.used])),
    task_budget: TASK_BUDGET,
    updated_at: used.updated_at,
  };
}

/** True if the soft per-task budget still has room (automatic jobs only). */
export async function taskHasBudget(db, task, day = dayUtc()) {
  const cap = TASK_BUDGET[task];
  if (cap == null) return true;
  const r = await db.prepare("SELECT used FROM api_quota_task_daily WHERE day=? AND task=?").bind(day, task).first();
  return (r?.used ?? 0) < cap;
}
