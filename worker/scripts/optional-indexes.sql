-- Run ONLY after confirming the columns exist (GET /admin/schema-check).
CREATE INDEX IF NOT EXISTS idx_epicore_matches_analysis ON matches(analysis_status,kickoff_at);
