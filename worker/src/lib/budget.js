/**
 * Per-invocation D1 query budget. Workers on the free plan allow only ~50 D1 queries per invocation, so scheduled work
 * checks `remaining()` before expensive steps and defers the rest to the next tick.
 *
 *  - EVERY statement is counted (run/all/first/raw; a batch counts one per statement), including the Cron lock,
 *    cron_runs start/finish and the lock release, as long as they go through this wrapper.
 *  - It is a HARD stop, not just a report: a statement that would exceed the usable limit throws
 *    `D1BudgetError` (code `d1_query_budget_exhausted`) and is NOT sent to D1.
 *  - `reserve` statements are held back for the closing bookkeeping (finishCronRun + releaseLock). `remaining()` never
 *    includes them; call `openReserve()` in the `finally` block to let those last statements through.
 */
export class D1BudgetError extends Error {
  constructor(used, limit) { super(`D1 query budget exhausted (${used}/${limit})`); this.name = "D1BudgetError"; this.code = "d1_query_budget_exhausted"; this.status = 503; }
}
export const isD1Budget = (e) => e instanceof D1BudgetError || e?.code === "d1_query_budget_exhausted";

export function withQueryBudget(db, limit, { reserve = 0 } = {}) {
  let used = 0;
  let open = false;
  const cap = () => (open ? limit : limit - reserve);
  const take = (n) => { if (used + n > cap()) throw new D1BudgetError(used, cap()); used += n; };
  const wrap = (stmt) => new Proxy(stmt, {
    get(t, prop) {
      if (prop === "__raw") return t;
      if (prop === "bind") return (...a) => wrap(t.bind(...a));
      if (prop === "run" || prop === "all" || prop === "first" || prop === "raw") return (...a) => { try { take(1); } catch (e) { return Promise.reject(e); } return t[prop](...a); };
      return typeof t[prop] === "function" ? t[prop].bind(t) : t[prop];
    },
  });
  return {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: async (stmts) => { take(stmts.length); return db.batch(stmts.map((s) => s.__raw ?? s)); },
    used: () => used,
    remaining: () => Math.max(0, limit - reserve - used),
    openReserve: () => { open = true; },
    limit,
    reserve,
  };
}
