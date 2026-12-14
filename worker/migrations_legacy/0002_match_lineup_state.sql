ALTER TABLE matches ADD COLUMN lineups_confirmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN analysis_status TEXT NOT NULL DEFAULT 'waiting_lineups';
ALTER TABLE matches ADD COLUMN analyzed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_matches_lineup_scan ON matches(lineups_confirmed,analyzed_at,kickoff_at);