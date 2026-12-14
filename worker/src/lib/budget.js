/**
 * Wraps a D1 binding and counts executed statements. Workers on the free plan allow only ~50 D1 queries per
 * invocation, so scheduled work checks `remaining()` before expensive steps and defers the rest to the next tick.
 */
export function withQueryBudget(db, limit) {
  let used = 0;
  const wrap = (stmt) => new Proxy(stmt, {
    get(t, prop) {
      if (prop === "__raw") return t;
      if (prop === "bind") return (...a) => wrap(t.bind(...a));
      if (prop === "run" || prop === "all" || prop === "first" || prop === "raw") return (...a) => { used++; return t[prop](...a); };
      return typeof t[prop] === "function" ? t[prop].bind(t) : t[prop];
    },
  });
  return {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: (stmts) => { used += stmts.length; return db.batch(stmts.map((s) => s.__raw ?? s)); },
    used: () => used,
    remaining: () => limit - used,
    limit,
  };
}
