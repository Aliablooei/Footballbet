// Minimal Cloudflare-D1-compatible shim over node:sqlite, used ONLY by local tests.
// It is real SQLite (so SQL syntax/semantics are genuinely exercised) but it is not Cloudflare's D1 runtime.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { additiveMigrationSql, additiveMigrationSql0101 } from "../../schema/expected-schema.js";

// The test database uses the VERBATIM live D1 schema (CHECK constraints + immutability triggers) for the
// existing tables, plus the additive migration for the new ones.
export const LIVE_SCHEMA_SQL = readFileSync(new URL("../../schema/live-schema.sql", import.meta.url), "utf8");
export const testSchemaSql = ({ includeAdditive = true } = {}) => LIVE_SCHEMA_SQL + (includeAdditive ? "\n" + additiveMigrationSql() + "\n" + additiveMigrationSql0101() : "");

/**
 * Normalises SQLite parameters so the shim behaves like D1 on every Node version: numbered (?1, ?2, repeated ?2) and
 * plain (?) placeholders are rewritten to plain "?" in order of appearance, with the bound values expanded accordingly.
 * Placeholders inside quoted strings/identifiers/comments are left alone. SQLite semantics: a plain "?" takes the
 * index (largest index used so far + 1); "?N" takes index N.
 */
export function expandParams(sql, values) {
  let out = "", i = 0, maxIdx = 0; const bound = [];
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`") { const q = c; let j = i + 1; while (j < n && !(sql[j] === q && sql[j + 1] !== q)) j += sql[j] === q ? 2 : 1; out += sql.slice(i, j + 1); i = j + 1; continue; }
    if (c === "-" && sql[i + 1] === "-") { const j = sql.indexOf("\n", i); const e = j < 0 ? n : j; out += sql.slice(i, e); i = e; continue; }
    if (c === "/" && sql[i + 1] === "*") { const j = sql.indexOf("*/", i + 2); const e = j < 0 ? n : j + 2; out += sql.slice(i, e); i = e; continue; }
    if (c === "?") {
      let j = i + 1; while (j < n && sql[j] >= "0" && sql[j] <= "9") j++;
      const idx = j > i + 1 ? Number(sql.slice(i + 1, j)) : maxIdx + 1;
      if (idx > maxIdx) maxIdx = idx;
      if (idx > values.length) throw new RangeError(`parameter ?${idx} has no bound value (${values.length} bound)`);
      bound.push(values[idx - 1]); out += "?"; i = j; continue;
    }
    out += c; i++;
  }
  return { sql: out, values: bound };
}

export function createD1({ schema = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const db = { queryCount: 0, sqlite };
  class Stmt {
    constructor(sql) { this.sql = sql; this.values = []; }
    bind(...v) { this.values = v.map((x) => (x === undefined ? null : x)); return this; }
    _exec(kind) {
      db.queryCount++;
      const ex = expandParams(this.sql, this.values);
      const st = sqlite.prepare(ex.sql);
      if (kind === "run") { const r = st.run(...ex.values); return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
      if (kind === "all") return { success: true, results: st.all(...ex.values).map((r) => ({ ...r })), meta: {} };
      const row = st.get(...ex.values);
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
