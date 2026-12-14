-- READ-ONLY export of finished matches for the offline backtest (run with Termux/Node, no Worker CPU limits):
--   npx wrangler d1 execute epicore-db --remote --file=scripts/export-matches.sql --json > matches.json
--   node --experimental-sqlite scripts/backtest-cli.js matches.json
SELECT id, kickoff_at, competition_id AS competitionId, home_team_id AS home, away_team_id AS away, home_score AS hg, away_score AS ag
FROM matches
WHERE status IN ('FT','AET','PEN') AND home_score IS NOT NULL AND away_score IS NOT NULL
ORDER BY julianday(kickoff_at) ASC;
