// EPICORE expected D1 schema.
//
// VERIFIED against the live D1 sqlite_master dump supplied by the owner on 2026-12-14 (see schema/live-schema.sql,
// a verbatim copy used by the tests). The live DB also has CHECK constraints and BEFORE UPDATE/DELETE immutability
// triggers on predictions, signals, signal_evaluations, odds_snapshots, data_snapshots, match_results, api_usage_logs, audit_logs.
// Physical column names used by SQL live ONLY in src/db/repo.js, so any divergence
// is fixed in two places: this file and repo.js.
//
// Tables in EXISTING are assumed to already exist in the live DB (text primary keys).
// Tables in ADDITIVE are created by migrations/0100_*.sql (CREATE TABLE IF NOT EXISTS only).

export const EXISTING = {
  matches: ["id TEXT PRIMARY KEY", "provider TEXT", "provider_fixture_id TEXT", "competition_id TEXT", "home_team_id TEXT", "away_team_id TEXT", "season INTEGER", "round TEXT", "kickoff_at TEXT", "status TEXT", "home_score INTEGER", "away_score INTEGER", "venue TEXT", "created_at TEXT", "updated_at TEXT", "lineups_confirmed INTEGER NOT NULL DEFAULT 0", "analysis_status TEXT NOT NULL DEFAULT 'waiting_lineups'", "analyzed_at TEXT"],
  teams: ["id TEXT PRIMARY KEY", "provider TEXT", "provider_id TEXT", "name TEXT", "country TEXT", "logo_url TEXT", "created_at TEXT", "updated_at TEXT"],
  competitions: ["id TEXT PRIMARY KEY", "provider TEXT", "provider_id TEXT", "name TEXT", "country TEXT", "competition_type TEXT", "tier INTEGER", "coverage_status TEXT", "is_active INTEGER", "created_at TEXT", "updated_at TEXT"],
  scheduled_analysis_jobs: ["id TEXT PRIMARY KEY", "match_id TEXT", "analysis_type TEXT", "scheduled_at TEXT", "status TEXT", "idempotency_key TEXT", "attempts INTEGER DEFAULT 0", "last_error TEXT", "analysis_run_id TEXT", "created_at TEXT", "updated_at TEXT"],
  analysis_runs: ["id TEXT PRIMARY KEY", "match_id TEXT", "model_version_id TEXT", "analysis_type TEXT", "status TEXT", "started_at TEXT", "completed_at TEXT", "input_snapshot_json TEXT", "output_json TEXT", "error_message TEXT", "created_at TEXT"],
  predictions: ["id TEXT PRIMARY KEY", "analysis_run_id TEXT", "market TEXT", "selection TEXT", "probability REAL", "confidence REAL", "fair_odds REAL", "created_at TEXT"],
  signals: ["id TEXT PRIMARY KEY", "prediction_id TEXT", "match_id TEXT", "signal_level TEXT", "score REAL", "issued_at TEXT", "created_at TEXT"],
  match_results: ["id TEXT PRIMARY KEY", "match_id TEXT", "home_score INTEGER", "away_score INTEGER", "result_status TEXT", "source TEXT", "recorded_at TEXT", "created_at TEXT"],
  signal_evaluations: ["id TEXT PRIMARY KEY", "signal_id TEXT", "status TEXT", "actual_outcome TEXT", "source TEXT", "evaluated_at TEXT", "created_at TEXT"],
  model_versions: ["id TEXT PRIMARY KEY", "version TEXT", "description TEXT", "configuration_json TEXT", "status TEXT", "created_at TEXT"],
  system_settings: ["setting_key TEXT PRIMARY KEY", "setting_value TEXT", "description TEXT", "updated_at TEXT"],
  audit_logs: ["id TEXT PRIMARY KEY", "entity_type TEXT", "entity_id TEXT", "action TEXT", "old_value_json TEXT", "new_value_json TEXT", "source TEXT", "created_at TEXT"],
  api_usage_logs: ["id TEXT PRIMARY KEY", "provider TEXT", "endpoint TEXT", "request_hash TEXT", "response_status INTEGER", "cache_status TEXT", "response_count INTEGER", "requested_at TEXT", "created_at TEXT"],
  data_snapshots: ["id TEXT PRIMARY KEY", "match_id TEXT", "data_type TEXT", "provider TEXT", "payload_json TEXT", "captured_at TEXT", "created_at TEXT"],
  odds_snapshots: ["id TEXT PRIMARY KEY", "match_id TEXT", "provider TEXT", "bookmaker TEXT", "market TEXT", "selection TEXT", "odds REAL", "captured_at TEXT", "created_at TEXT"],
};

export const ADDITIVE = {
  api_quota_daily: ["day TEXT PRIMARY KEY", "auto_used INTEGER NOT NULL DEFAULT 0", "manual_used INTEGER NOT NULL DEFAULT 0", "total_used INTEGER NOT NULL DEFAULT 0", "updated_at TEXT"],
  api_quota_task_daily: ["day TEXT NOT NULL", "task TEXT NOT NULL", "used INTEGER NOT NULL DEFAULT 0", "PRIMARY KEY(day,task)"],
  api_cache: ["cache_key TEXT PRIMARY KEY", "endpoint TEXT", "params_json TEXT", "response_json TEXT", "status_code INTEGER", "fetched_at TEXT", "expires_at TEXT"],
  competition_seasons: ["id TEXT PRIMARY KEY", "competition_id TEXT NOT NULL", "season INTEGER NOT NULL", "is_current INTEGER NOT NULL DEFAULT 0", "coverage_json TEXT", "updated_at TEXT", "UNIQUE(competition_id,season)"],
  model_calibrations: ["id TEXT PRIMARY KEY", "model_version_id TEXT NOT NULL", "market_group TEXT NOT NULL", "temperature REAL NOT NULL", "n_samples INTEGER", "ece_before REAL", "ece_after REAL", "logloss_before REAL", "logloss_after REAL", "train_from TEXT", "train_to TEXT", "val_from TEXT", "val_to TEXT", "source TEXT", "is_active INTEGER NOT NULL DEFAULT 0", "fitted_at TEXT"],
  signal_details: ["signal_id TEXT PRIMARY KEY", "prediction_id TEXT", "match_id TEXT", "market TEXT", "selection TEXT", "probability REAL", "fair_odds REAL", "market_odds REAL", "bookmaker TEXT", "odds_captured_at TEXT", "edge REAL", "confidence REAL", "score_components_json TEXT", "flags_json TEXT", "model_version_id TEXT", "created_at TEXT"],
  backtest_runs: ["id TEXT PRIMARY KEY", "model_version_id TEXT", "created_at TEXT", "config_json TEXT", "metrics_json TEXT", "reliable INTEGER NOT NULL DEFAULT 0", "notes TEXT"],
  match_team_stats: ["id TEXT PRIMARY KEY", "match_id TEXT NOT NULL", "team_id TEXT NOT NULL", "corners INTEGER", "source TEXT", "captured_at TEXT", "UNIQUE(match_id,team_id)"],
  cron_runs: ["id TEXT PRIMARY KEY", "task TEXT", "started_at TEXT", "finished_at TEXT", "status TEXT", "details_json TEXT"],
  job_locks: ["name TEXT PRIMARY KEY", "owner TEXT", "locked_until TEXT"],
  rate_limits: ["key TEXT PRIMARY KEY", "window_start TEXT", "count INTEGER NOT NULL DEFAULT 0"],
};

// Migration 0101 (added after 0100 had already been applied to the live DB; 0100 must never be edited).
export const ADDITIVE_0101 = {
  // Separates "we tried to fetch statistics" from "we got valid data", so a missing/late corner feed is retried with back-off.
  match_stats_attempts: ["match_id TEXT PRIMARY KEY", "attempts INTEGER NOT NULL DEFAULT 0", "last_attempt_at TEXT", "last_status TEXT", "next_attempt_at TEXT"],
};
export const ADDITIVE_INDEXES_0101 = ["CREATE INDEX IF NOT EXISTS idx_epicore_stats_attempt_due ON match_stats_attempts(next_attempt_at)"];
export const ADDITIVE_ALL = { ...ADDITIVE, ...ADDITIVE_0101 };

export const ADDITIVE_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_epicore_cache_expiry ON api_cache(expires_at)",
  "CREATE INDEX IF NOT EXISTS idx_epicore_calib_active ON model_calibrations(model_version_id,market_group,is_active)",
  "CREATE INDEX IF NOT EXISTS idx_epicore_cron_started ON cron_runs(started_at)",
  "CREATE INDEX IF NOT EXISTS idx_epicore_stats_match ON match_team_stats(match_id)",
  "CREATE INDEX IF NOT EXISTS idx_epicore_details_match ON signal_details(match_id)",
];

// Optional indexes on EXISTING tables. NOT part of the automatic migration, because they
// reference columns whose presence must be confirmed first (see docs/D1-SCHEMA-RECONCILIATION.md).
export const OPTIONAL_INDEXES = [
  // The live DB already has indexes on matches(kickoff_at), matches(lineups_confirmed,analyzed_at,kickoff_at), teams/competitions UNIQUE(provider,provider_id),
  // scheduled_analysis_jobs(status,scheduled_at), predictions(analysis_run_id), signals(match_id,issued_at), odds_snapshots(match_id,market,captured_at), match_results(match_id,recorded_at).
  "CREATE INDEX IF NOT EXISTS idx_epicore_matches_analysis ON matches(analysis_status,kickoff_at)",
];

const createSql = (name, cols) => `CREATE TABLE IF NOT EXISTS ${name} (\n  ${cols.join(",\n  ")}\n);`;

export function additiveMigrationSql() {
  const parts = ["-- EPICORE V2 additive migration. Generated by scripts/gen-migration.js — do not edit by hand.",
    "-- Creates ONLY new tables/indexes with IF NOT EXISTS. It never alters, drops or rewrites existing tables or data.", ""];
  for (const [name, cols] of Object.entries(ADDITIVE)) parts.push(createSql(name, cols), "");
  parts.push(...ADDITIVE_INDEXES.map((s) => s + ";"), "");
  return parts.join("\n");
}

export function additiveMigrationSql0101() {
  const parts = ["-- EPICORE V2 additive migration 0101 (statistics attempt tracking). Generated by scripts/gen-migration.js — do not edit by hand.",
    "-- Creates ONLY a new table/index with IF NOT EXISTS. It never alters, drops or rewrites existing tables or data.", ""];
  for (const [name, cols] of Object.entries(ADDITIVE_0101)) parts.push(createSql(name, cols), "");
  parts.push(...ADDITIVE_INDEXES_0101.map((s) => s + ";"), "");
  return parts.join("\n");
}

/** Full reference schema (existing + additive) used ONLY for local/synthetic test databases. */
export function referenceSchemaSql({ includeAdditive = true } = {}) {
  const parts = [];
  for (const [name, cols] of Object.entries(EXISTING)) parts.push(createSql(name, cols));
  if (includeAdditive) {
    for (const [name, cols] of Object.entries(ADDITIVE_ALL)) parts.push(createSql(name, cols));
    parts.push(...ADDITIVE_INDEXES.map((s) => s + ";"), ...ADDITIVE_INDEXES_0101.map((s) => s + ";"));
  }
  return parts.join("\n");
}

const colName = (def) => def.split(/\s+/)[0];
export const expectedColumns = (name) => (EXISTING[name] || ADDITIVE_ALL[name] || []).filter((d) => !/^(PRIMARY|UNIQUE)\b/i.test(d)).map(colName);
export const allTableNames = () => [...Object.keys(EXISTING), ...Object.keys(ADDITIVE_ALL)];
