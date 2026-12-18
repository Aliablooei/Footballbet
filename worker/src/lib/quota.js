import { dayUtc, nowIso } from "./util.js";

export const LIMITS = { auto: 80, total: 90 };
/**
 * Soft per-task daily budgets for AUTOMATIC calls (sum = 80 = LIMITS.auto). Hard caps above are always enforced atomically.
 * sync 16 = 8 competitions x (24 h / SYNC_INTERVAL_HOURS 12). The 4 units come from `stats` (6 -> 2): that task only
 * collects corner statistics, the corners market is blocked in production (corner_market_not_validated), and it is
 * documented as the lowest-priority consumer. lineups/analysis/results are unchanged (they carry the core pipeline).
 */
export const TASK_BUDGET = { sync: 16, lineups: 30, analysis: 22, results: 10, stats: 2 };

/**
 * Atomically reserves one API request and says why it was refused. Order matters (D1 has no interactive transactions,
 * so every step is ONE conditional statement and the only compensation is a decrement of the soft counter):
 *   1. AUTOMATIC calls with a task first take one unit of that task's soft budget with a single conditional UPSERT
 *      (`ON CONFLICT DO UPDATE ... WHERE used < cap`): two concurrent callers can never both take the last unit.
 *   2. then the hard caps are taken with a single `UPDATE ... WHERE auto_used < 80 AND total_used < 90`.
 *   3. if (2) refuses, the unit taken in (1) is given back, so a refused request leaves no phantom task usage.
 * MANUAL calls never touch the task counters: TASK_BUDGET belongs to the automatic jobs; a manual call counts only in
 * manual_used and total_used. If the process dies between (1) and (3) the task counter stays one too high for the day,
 * which can only make the system more conservative, never exceed any cap.
 * kind: 'auto' (auto 80 and total 90) | 'manual' (total 90 only).
 * @returns {{granted: boolean, reason: null|"task_budget"|"quota"}}
 */
export async function reserveQuotaDetailed(db, { kind = "auto", day = dayUtc(), task = null, limits = LIMITS, taskBudget = TASK_BUDGET } = {}) {
  const t = nowIso();
  await db.prepare("INSERT OR IGNORE INTO api_quota_daily(day,auto_used,manual_used,total_used,updated_at) VALUES(?,0,0,0,?)").bind(day, t).run();
  const tracked = kind === "auto" && !!task;
  if (tracked) {
    const cap = taskBudget?.[task];
    if (cap != null && !(cap > 0)) return { granted: false, reason: "task_budget" };
    const r = cap == null
      ? await db.prepare("INSERT INTO api_quota_task_daily(day,task,used) VALUES(?,?,1) ON CONFLICT(day,task) DO UPDATE SET used=used+1").bind(day, task).run()
      : await db.prepare("INSERT INTO api_quota_task_daily(day,task,used) VALUES(?,?,1) ON CONFLICT(day,task) DO UPDATE SET used=used+1 WHERE used<?").bind(day, task, cap).run();
    if ((r.meta?.changes ?? 0) !== 1) return { granted: false, reason: "task_budget" };
  }
  const res = kind === "auto"
    ? await db.prepare("UPDATE api_quota_daily SET auto_used=auto_used+1,total_used=total_used+1,updated_at=? WHERE day=? AND auto_used<? AND total_used<?").bind(t, day, limits.auto, limits.total).run()
    : await db.prepare("UPDATE api_quota_daily SET manual_used=manual_used+1,total_used=total_used+1,updated_at=? WHERE day=? AND total_used<?").bind(t, day, limits.total).run();
  if ((res.meta?.changes ?? 0) === 1) return { granted: true, reason: null };
  if (tracked) await db.prepare("UPDATE api_quota_task_daily SET used=used-1 WHERE day=? AND task=? AND used>0").bind(day, task).run();
  return { granted: false, reason: "quota" };
}

/** Boolean form of reserveQuotaDetailed (kept for existing callers and tests). */
export async function reserveQuota(db, opts = {}) {
  return (await reserveQuotaDetailed(db, opts)).granted;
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
