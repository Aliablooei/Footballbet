// Minimal Cloudflare-D1-compatible shim over node:sqlite, used ONLY by local tests.
// It is real SQLite (so SQL syntax/semantics are genuinely exercised) but it is not Cloudflare's D1 runtime.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { additiveMigrationSql } from "../../schema/expected-schema.js";

// The test database uses the VERBATIM live D1 schema (CHECK constraints + immutability triggers) for the
// existing tables, plus the additive migration for the new ones.
export const LIVE_SCHEMA_SQL = readFileSync(new URL("../../schema/live-schema.sql", import.meta.url), "utf8");
export const testSchemaSql = ({ includeAdditive = true } = {}) => LIVE_SCHEMA_SQL + (includeAdditive ? "\n" + additiveMigrationSql() : "");

export function createD1({ schema = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const db = { queryCount: 0, sqlite };
  class Stmt {
    constructor(sql) { this.sql = sql; this.values = []; }
    bind(...v) { this.values = v.map((x) => (x === undefined ? null : x)); return this; }
    _exec(kind) {
      db.queryCount++;
      const st = sqlite.prepare(this.sql);
      if (kind === "run") { const r = st.run(...this.values); return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
      if (kind === "all") return { success: true, results: st.all(...this.values).map((r) => ({ ...r })), meta: {} };
      const row = st.get(...this.values);
      return row ? { ...row } : null;
    }
    async run() { return this._exec("run"); }
    async all() { return this._exec("all"); }
    async first(col) { const r = this._exec("first"); return r && col ? r[col] : r; }
  }
  db.prepare = (sql) => new Stmt(sql);
  db.exec = (sql) => sqlite.exec(sql);
  db.batch = async (stmts) => {
    sqlite.exec("BEGIN");
    try {
      const out = stmts.map((s) => (/^\s*(SELECT|WITH)/i.test(s.sql) ? s._exec("all") : s._exec("run")));
      sqlite.exec("COMMIT");
      return out;
    } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  };
  if (schema) sqlite.exec(testSchemaSql());
  return db;
}
