// ALL SQL that touches D1 lives in this file. Physical table/column names are *assumptions* taken from the
// project specification (see schema/expected-schema.js). After running PRAGMA table_info on the live DB, any
// mismatch is fixed here and in expected-schema.js only.
//
// Design notes
// - Text primary keys with deterministic ids (apifb:comp:39 ...). If a row for the same (provider, provider_id) already
//   exists under a different id, that row is reused: lookups are always by (provider, provider_*id), never by our id.
// - Bulk writes use `json_each(?)` so one statement carries many rows with ONE bound parameter (D1 limits bound
//   parameters per statement and queries per invocation).
// - Time columns are compared with julianday() so legacy rows with different ISO formats still compare correctly.

import { newId, nowIso, chunk } from "../lib/util.js";
import { parseBackoff, backoffKey } from "../lib/backoff.js";
import { settle } from "../engine/outcome.js";

export const PROVIDER = "api-football";
export const ST = {
  RECEIVED: "received", WAITING: "waiting_lineups", LINEUPS: "lineups_confirmed", READY: "ready_for_analysis",
  ANALYZING: "analyzing", OK: "analysis_succeeded", FAILED: "analysis_failed", FINISHED: "finished",
  RESULT: "result_recorded", EVALUATED: "evaluated", NOT_ANALYZED: "not_analyzed", CANCELLED: "cancelled",
};
const FIN = "('FT','AET','PEN')";
const CANC = "('PST','CANC','ABD','AWD','WO')";
const NS = "('NS','TBD')";

const all = async (db, sql, ...b) => (await db.prepare(sql).bind(...b).all()).results || [];
const first = (db, sql, ...b) => db.prepare(sql).bind(...b).first();
const run = (db, sql, ...b) => db.prepare(sql).bind(...b).run();

// ------------------------------------------------------------------ settings / audit / locks / cron
export async function getSetting(db, key) {
  return (await first(db, "SELECT setting_value FROM system_settings WHERE setting_key=?", key))?.setting_value ?? null;
}
export async function setSetting(db, key, value, description = null) {
  await run(db, "INSERT INTO system_settings(setting_key,setting_value,description,updated_at) VALUES(?,?,?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at", key, String(value), description, nowIso());
}
export async function audit(db, { entityType, entityId = null, action, oldValue = null, newValue = null, source = "system" }) {
  try {
    await run(db, "INSERT INTO audit_logs(id,entity_type,entity_id,action,old_value_json,new_value_json,source,created_at) VALUES(?,?,?,?,?,?,?,?)",
      newId("aud"), entityType, entityId, action, oldValue == null ? null : JSON.stringify(oldValue), newValue == null ? null : JSON.stringify(newValue), source, nowIso());
  } catch { /* auditing must not break the operation it describes */ }
}
export async function acquireLock(db, name, owner, ttlSec) {
  const t = nowIso();
  const r = await run(db, "INSERT INTO job_locks(name,owner,locked_until) VALUES(?1,?2,?3) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,locked_until=excluded.locked_until WHERE job_locks.locked_until<?4",
    name, owner, new Date(Date.now() + ttlSec * 1000).toISOString(), t);
  return (r.meta?.changes ?? 0) === 1;
}
export const releaseLock = (db, name, owner) => run(db, "UPDATE job_locks SET locked_until=? WHERE name=? AND owner=?", "1970-01-01T00:00:00.000Z", name, owner);
export async function startCronRun(db, task) {
  const id = newId("cron");
  await run(db, "INSERT INTO cron_runs(id,task,started_at,status) VALUES(?,?,?,'running')", id, task, nowIso());
  return id;
}
export const finishCronRun = (db, id, status, details) => run(db, "UPDATE cron_runs SET finished_at=?,status=?,details_json=? WHERE id=?", nowIso(), status, JSON.stringify(details ?? {}), id);
export const purgeExpiredCache = (db) => run(db, "DELETE FROM api_cache WHERE expires_at<?", nowIso());

// ------------------------------------------------------------------ competitions / teams / matches (bulk upserts)
export async function upsertCompetitions(db, comps) {
  if (!comps.length) return 0;
  const t = nowIso();
  for (const part of chunk(comps, 150)) {
    const j = JSON.stringify(part.map((c) => ({ pid: c.providerId, name: c.name, country: c.country, type: c.type ?? null })));
    await db.batch([
      db.prepare(`INSERT INTO competitions(id,provider,provider_id,name,country,competition_type,tier,coverage_status,is_active,created_at,updated_at)
        SELECT 'apifb:comp:'||json_extract(value,'$.pid'),'${PROVIDER}',json_extract(value,'$.pid'),json_extract(value,'$.name'),json_extract(value,'$.country'),json_extract(value,'$.type'),3,'limited',0,?2,?2
        FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM competitions c WHERE c.provider='${PROVIDER}' AND c.provider_id=json_extract(value,'$.pid'))`).bind(j, t),
      db.prepare(`UPDATE competitions SET name=j.name,country=COALESCE(j.country,competitions.country),competition_type=COALESCE(j.type,competitions.competition_type),updated_at=?2
        FROM (SELECT json_extract(value,'$.pid') pid,json_extract(value,'$.name') name,json_extract(value,'$.country') country,json_extract(value,'$.type') type FROM json_each(?1)) j
        WHERE competitions.provider='${PROVIDER}' AND competitions.provider_id=j.pid`).bind(j, t),
    ]);
  }
  return comps.length;
}

export async function upsertCompetitionSeasons(db, leagues) {
  const rows = [];
  for (const l of leagues) for (const s of l.seasons || []) if (s.year) rows.push({ pid: l.providerId, year: s.year, current: s.current ? 1 : 0, cov: s.coverage ? JSON.stringify(s.coverage) : null });
  const t = nowIso();
  for (const part of chunk(rows, 150)) {
    await run(db, `INSERT INTO competition_seasons(id,competition_id,season,is_current,coverage_json,updated_at)
      SELECT 'cs:'||json_extract(value,'$.pid')||':'||json_extract(value,'$.year'),(SELECT id FROM competitions WHERE provider='${PROVIDER}' AND provider_id=json_extract(value,'$.pid')),json_extract(value,'$.year'),json_extract(value,'$.current'),json_extract(value,'$.cov'),?2
      FROM json_each(?1) WHERE (SELECT id FROM competitions WHERE provider='${PROVIDER}' AND provider_id=json_extract(value,'$.pid')) IS NOT NULL
      ON CONFLICT(competition_id,season) DO UPDATE SET is_current=excluded.is_current,coverage_json=excluded.coverage_json,updated_at=excluded.updated_at`, JSON.stringify(part), t);
  }
  return rows.length;
}

export async function upsertTeams(db, teams) {
  if (!teams.length) return 0;
  const t = nowIso();
  const j = JSON.stringify(teams.map((x) => ({ pid: x.providerId, name: x.name, logo: x.logo ?? null })));
  await db.batch([
    db.prepare(`INSERT INTO teams(id,provider,provider_id,name,country,logo_url,created_at,updated_at)
      SELECT 'apifb:team:'||json_extract(value,'$.pid'),'${PROVIDER}',json_extract(value,'$.pid'),json_extract(value,'$.name'),NULL,json_extract(value,'$.logo'),?2,?2
      FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM teams x WHERE x.provider='${PROVIDER}' AND x.provider_id=json_extract(value,'$.pid'))`).bind(j, t),
    db.prepare(`UPDATE teams SET name=j.name,logo_url=COALESCE(j.logo,teams.logo_url),updated_at=?2
      FROM (SELECT json_extract(value,'$.pid') pid,json_extract(value,'$.name') name,json_extract(value,'$.logo') logo FROM json_each(?1)) j
      WHERE teams.provider='${PROVIDER}' AND teams.provider_id=j.pid`).bind(j, t),
  ]);
  return teams.length;
}

/** Upserts fixtures. Analysis-owned columns (analyzed_at, lineups_confirmed) are never overwritten here. */
export async function upsertFixtures(db, fixtures) {
  if (!fixtures.length) return { fixtures: 0 };
  const t = nowIso();
  const comps = new Map(), teams = new Map();
  for (const f of fixtures) {
    comps.set(f.competition.providerId, f.competition);
    teams.set(f.home.providerId, f.home); teams.set(f.away.providerId, f.away);
  }
  await upsertCompetitions(db, [...comps.values()].map((c) => ({ providerId: c.providerId, name: c.name, country: c.country })));
  await upsertTeams(db, [...teams.values()]);
  for (const part of chunk(fixtures, 100)) {
    const j = JSON.stringify(part.map((f) => ({ pid: f.providerId, cpid: f.competition.providerId, hid: f.home.providerId, aid: f.away.providerId, season: f.season, round: f.round, date: f.date, st: f.status, hg: f.homeGoals, ag: f.awayGoals, venue: f.venue })));
    await db.batch([
      db.prepare(`INSERT INTO matches(id,provider,provider_fixture_id,competition_id,home_team_id,away_team_id,season,round,kickoff_at,status,home_score,away_score,venue,created_at,updated_at,lineups_confirmed,analysis_status,analyzed_at)
        SELECT 'apifb:fx:'||pid,'${PROVIDER}',pid,
          (SELECT id FROM competitions WHERE provider='${PROVIDER}' AND provider_id=cpid),(SELECT id FROM teams WHERE provider='${PROVIDER}' AND provider_id=hid),(SELECT id FROM teams WHERE provider='${PROVIDER}' AND provider_id=aid),
          season,round,date,st,hg,ag,venue,?2,?2,0,
          CASE WHEN st IN ${FIN} THEN '${ST.NOT_ANALYZED}' WHEN st IN ${CANC} THEN '${ST.CANCELLED}' WHEN st IN ${NS} THEN '${ST.RECEIVED}' ELSE '${ST.NOT_ANALYZED}' END,NULL
        FROM (SELECT json_extract(value,'$.pid') pid,json_extract(value,'$.cpid') cpid,json_extract(value,'$.hid') hid,json_extract(value,'$.aid') aid,json_extract(value,'$.season') season,json_extract(value,'$.round') round,json_extract(value,'$.date') date,json_extract(value,'$.st') st,json_extract(value,'$.hg') hg,json_extract(value,'$.ag') ag,json_extract(value,'$.venue') venue FROM json_each(?1)) j
        WHERE NOT EXISTS (SELECT 1 FROM matches m WHERE m.provider='${PROVIDER}' AND m.provider_fixture_id=j.pid)`).bind(j, t),
      db.prepare(`UPDATE matches SET kickoff_at=j.date,status=j.st,home_score=j.hg,away_score=j.ag,venue=COALESCE(j.venue,matches.venue),round=COALESCE(j.round,matches.round),season=COALESCE(j.season,matches.season),updated_at=?2,
          analysis_status=CASE
            WHEN j.st IN ${FIN} AND matches.analysis_status='${ST.OK}' THEN '${ST.FINISHED}'
            WHEN j.st IN ${FIN} AND matches.analysis_status IN ('${ST.RECEIVED}','${ST.WAITING}','${ST.LINEUPS}','${ST.READY}') THEN '${ST.NOT_ANALYZED}'
            WHEN j.st IN ${CANC} AND matches.analyzed_at IS NULL THEN '${ST.CANCELLED}'
            WHEN j.st IN ${NS} AND matches.analysis_status IN ('${ST.CANCELLED}') AND matches.analyzed_at IS NULL THEN '${ST.RECEIVED}'
            WHEN j.st NOT IN ${NS} AND j.st NOT IN ${FIN} AND j.st NOT IN ${CANC} AND matches.analysis_status IN ('${ST.RECEIVED}','${ST.WAITING}','${ST.LINEUPS}','${ST.READY}') THEN '${ST.NOT_ANALYZED}'
            ELSE matches.analysis_status END
        FROM (SELECT json_extract(value,'$.pid') pid,json_extract(value,'$.date') date,json_extract(value,'$.st') st,json_extract(value,'$.hg') hg,json_extract(value,'$.ag') ag,json_extract(value,'$.venue') venue,json_extract(value,'$.round') round,json_extract(value,'$.season') season FROM json_each(?1)) j
        WHERE matches.provider='${PROVIDER}' AND matches.provider_fixture_id=j.pid`).bind(j, t),
    ]);
  }
  await recordResults(db, t);
  return { fixtures: fixtures.length, competitions: comps.size, teams: teams.size };
}

/** Writes match_results for finished matches touched at `ts`; promotes analyzed matches to result_recorded. */
export async function recordResults(db, ts) {
  await db.batch([
    db.prepare(`INSERT INTO match_results(id,match_id,home_score,away_score,result_status,source,recorded_at,created_at)
      SELECT 'res:'||m.id,m.id,m.home_score,m.away_score,m.status,'${PROVIDER}',?1,?1 FROM matches m
      WHERE m.updated_at=?1 AND m.status IN ${FIN} AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL AND NOT EXISTS (SELECT 1 FROM match_results r WHERE r.match_id=m.id)`).bind(ts),
    db.prepare(`UPDATE matches SET analysis_status='${ST.RESULT}' WHERE analysis_status='${ST.FINISHED}' AND EXISTS (SELECT 1 FROM match_results r WHERE r.match_id=matches.id)`),
  ]);
}

// ------------------------------------------------------------------ competitions admin / planning
export const listCompetitions = (db, { activeOnly = false } = {}) => all(db,
  `SELECT c.id,c.provider_id,c.name,c.country,c.competition_type,c.tier,c.coverage_status,c.is_active,
    (SELECT season FROM competition_seasons s WHERE s.competition_id=c.id AND s.is_current=1 ORDER BY season DESC LIMIT 1) AS current_season,
    (SELECT COUNT(*) FROM matches m WHERE m.competition_id=c.id) AS match_count
   FROM competitions c ${activeOnly ? "WHERE c.is_active=1" : ""} ORDER BY c.is_active DESC,c.tier,c.country,c.name LIMIT 1000`);

export const listCompetitionsForResolution = (db) => all(db,
  "SELECT id,provider_id,name,country FROM competitions ORDER BY is_active DESC,tier,country,name");
export const findCompetition = (db, ref) => first(db, "SELECT id,provider_id,name,country,tier,coverage_status,is_active FROM competitions WHERE id=?1 OR (provider='" + PROVIDER + "' AND provider_id=?1)", String(ref));

export async function setCompetitionState(db, id, { isActive, tier, coverageStatus }) {
  const before = await first(db, "SELECT tier,coverage_status,is_active FROM competitions WHERE id=?", id);
  await run(db, "UPDATE competitions SET is_active=COALESCE(?2,is_active),tier=COALESCE(?3,tier),coverage_status=COALESCE(?4,coverage_status),updated_at=?5 WHERE id=?1", id, isActive == null ? null : (isActive ? 1 : 0), tier ?? null, coverageStatus ?? null, nowIso());
  return before;
}

export const competitionsForSync = (db) => all(db,
  `SELECT c.id,c.provider_id,c.name,c.tier,
    (SELECT season FROM competition_seasons s WHERE s.competition_id=c.id AND s.is_current=1 ORDER BY season DESC LIMIT 1) AS season
   FROM competitions c WHERE c.is_active=1 ORDER BY c.tier,c.name`);

export async function planLineupJobs(db, now, horizonHours, firstCheckMinutes) {
  const t = now;
  const r = await run(db, `INSERT INTO scheduled_analysis_jobs(id,match_id,analysis_type,scheduled_at,status,idempotency_key,attempts,last_error,analysis_run_id,created_at,updated_at)
    SELECT 'job:lineup:'||m.id,m.id,'initial',strftime('%Y-%m-%dT%H:%M:%fZ',m.kickoff_at,'-'||?3||' minutes'),'pending','lineup:'||m.id,0,NULL,NULL,?1,?1
    FROM matches m JOIN competitions c ON c.id=m.competition_id
    WHERE c.is_active=1 AND m.status IN ${NS} AND m.analyzed_at IS NULL AND m.lineups_confirmed=0 AND julianday(m.kickoff_at)>julianday(?1) AND julianday(m.kickoff_at)<=julianday(?1,'+'||?2||' hours')
      AND NOT EXISTS (SELECT 1 FROM scheduled_analysis_jobs j WHERE j.idempotency_key='lineup:'||m.id)`, t, horizonHours, firstCheckMinutes);
  await run(db, `UPDATE matches SET analysis_status='${ST.WAITING}',updated_at=?1 WHERE analysis_status='${ST.RECEIVED}' AND EXISTS (SELECT 1 FROM scheduled_analysis_jobs j WHERE j.idempotency_key='lineup:'||matches.id)`, t);
  return r.meta?.changes ?? 0;
}

export async function expireStaleJobs(db, now) {
  const a = await run(db, `UPDATE scheduled_analysis_jobs SET status='cancelled',last_error=COALESCE(last_error,'kickoff_passed_without_confirmed_lineups'),updated_at=?1
    WHERE status='pending' AND EXISTS (SELECT 1 FROM matches m WHERE m.id=scheduled_analysis_jobs.match_id AND (julianday(m.kickoff_at)<=julianday(?1) OR m.status NOT IN ${NS}))`, now);
  const b = await run(db, `UPDATE matches SET analysis_status='${ST.NOT_ANALYZED}',updated_at=?1 WHERE analyzed_at IS NULL AND analysis_status IN ('${ST.RECEIVED}','${ST.WAITING}','${ST.LINEUPS}','${ST.READY}') AND julianday(kickoff_at)<=julianday(?1)`, now);
  // jobs of matches whose official lineups were confirmed meanwhile (e.g. manual admin scan) need no further polling
  const c = await run(db, `UPDATE scheduled_analysis_jobs SET status='completed',updated_at=?1 WHERE status='pending' AND analysis_type='initial' AND EXISTS (SELECT 1 FROM matches m WHERE m.id=scheduled_analysis_jobs.match_id AND m.lineups_confirmed=1)`, now);
  return { jobs: a.meta?.changes ?? 0, matches: b.meta?.changes ?? 0, completed: c.meta?.changes ?? 0 };
}

export const dueLineupJobs = (db, now, limit) => all(db,
  `SELECT j.id job_id,j.attempts,j.match_id,m.provider_fixture_id,m.kickoff_at,c.tier FROM scheduled_analysis_jobs j
   JOIN matches m ON m.id=j.match_id JOIN competitions c ON c.id=m.competition_id
   WHERE j.analysis_type='initial' AND j.status='pending' AND julianday(j.scheduled_at)<=julianday(?1) AND julianday(m.kickoff_at)>julianday(?1)
     AND m.status IN ${NS} AND m.analyzed_at IS NULL AND m.lineups_confirmed=0 ORDER BY c.tier,m.kickoff_at LIMIT ?2`, now, limit);

export const updateJob = (db, id, { status, scheduledAt, attempts, error }) => run(db,
  "UPDATE scheduled_analysis_jobs SET status=COALESCE(?2,status),scheduled_at=COALESCE(?3,scheduled_at),attempts=COALESCE(?4,attempts),last_error=?5,updated_at=?6 WHERE id=?1", id, status ?? null, scheduledAt ?? null, attempts ?? null, error ?? null, nowIso());

export async function saveSnapshot(db, matchId, dataType, payload) {
  const t = nowIso();
  await run(db, "INSERT INTO data_snapshots(id,match_id,data_type,provider,payload_json,captured_at,created_at) VALUES(?,?,?,?,?,?,?)", newId("snap"), matchId, dataType, PROVIDER, JSON.stringify(payload), t, t);
}

export async function confirmLineups(db, matchId, jobId, snapshot) {
  const t = nowIso();
  const res = await db.batch([
    db.prepare(`UPDATE matches SET lineups_confirmed=1,analysis_status='${ST.LINEUPS}',updated_at=?2 WHERE id=?1 AND analyzed_at IS NULL AND status IN ${NS} AND analysis_status IN ('${ST.RECEIVED}','${ST.WAITING}')`).bind(matchId, t),
    db.prepare("INSERT INTO data_snapshots(id,match_id,data_type,provider,payload_json,captured_at,created_at) VALUES(?,?,?,?,?,?,?)").bind(newId("snap"), matchId, "lineups", PROVIDER, JSON.stringify(snapshot), t, t),
    ...(jobId ? [db.prepare("UPDATE scheduled_analysis_jobs SET status='completed',updated_at=?2 WHERE id=?1").bind(jobId, t)] : []),
  ]);
  return (res[0].meta?.changes ?? 0) === 1;
}

// ------------------------------------------------------------------ analysis inputs
export const getMatch = (db, id) => first(db,
  `SELECT m.id,m.provider_fixture_id,m.competition_id,m.home_team_id,m.away_team_id,m.season,m.kickoff_at,m.status,m.lineups_confirmed,m.analysis_status,m.analyzed_at,
     c.tier,c.name competition_name,h.name home_name,a.name away_name,h.provider_id home_pid,a.provider_id away_pid
   FROM matches m LEFT JOIN competitions c ON c.id=m.competition_id LEFT JOIN teams h ON h.id=m.home_team_id LEFT JOIN teams a ON a.id=m.away_team_id WHERE m.id=?1 OR (m.provider='${PROVIDER}' AND m.provider_fixture_id=?1)`, String(id));

export const readyForAnalysis = (db, now, limit) => all(db,
  `SELECT m.id FROM matches m WHERE m.analyzed_at IS NULL AND m.lineups_confirmed=1 AND m.analysis_status IN ('${ST.LINEUPS}','${ST.READY}')
   AND m.status IN ${NS} AND julianday(m.kickoff_at)>julianday(?1) ORDER BY m.kickoff_at LIMIT ?2`, now, limit);

/** Atomic claim: exactly one caller can move a match to 'analyzing'. */
export async function claimForAnalysis(db, matchId) {
  const r = await run(db, `UPDATE matches SET analysis_status='${ST.ANALYZING}',updated_at=?2 WHERE id=?1 AND analyzed_at IS NULL AND lineups_confirmed=1 AND status IN ${NS} AND analysis_status IN ('${ST.LINEUPS}','${ST.READY}')`, matchId, nowIso());
  return (r.meta?.changes ?? 0) === 1;
}
export const markNotAnalyzed = (db, matchId) => run(db, `UPDATE matches SET analysis_status='${ST.NOT_ANALYZED}',updated_at=?2 WHERE id=?1 AND analyzed_at IS NULL AND analysis_status IN ('${ST.RECEIVED}','${ST.WAITING}','${ST.LINEUPS}','${ST.READY}')`, matchId, nowIso());
export const releaseClaim = (db, matchId, status) => run(db, `UPDATE matches SET analysis_status=?2,updated_at=?3 WHERE id=?1 AND analysis_status='${ST.ANALYZING}' AND analyzed_at IS NULL`, matchId, status, nowIso());

export async function teamHistory(db, teamId, beforeKickoff, limit = 20) {
  const rows = await all(db, `SELECT home_team_id,home_score,away_score FROM matches WHERE (home_team_id=?1 OR away_team_id=?1) AND status IN ${FIN} AND home_score IS NOT NULL AND away_score IS NOT NULL AND julianday(kickoff_at)<julianday(?2) ORDER BY julianday(kickoff_at) DESC LIMIT ?3`, teamId, beforeKickoff, limit);
  return rows.map((r) => (r.home_team_id === teamId ? { gf: r.home_score, ga: r.away_score, isHome: true } : { gf: r.away_score, ga: r.home_score, isHome: false }));
}
export const baselineMatches = (db, competitionId, beforeKickoff, limit = 400) => all(db,
  `SELECT home_score homeGoals,away_score awayGoals FROM matches WHERE competition_id=?1 AND status IN ${FIN} AND home_score IS NOT NULL AND away_score IS NOT NULL AND julianday(kickoff_at)<julianday(?2) ORDER BY julianday(kickoff_at) DESC LIMIT ?3`, competitionId, beforeKickoff, limit);

export async function cornerHistory(db, teamId, beforeKickoff, limit = 20) {
  const rows = await all(db, `SELECT m.home_team_id,s.corners cf,o.corners ca FROM matches m
    JOIN match_team_stats s ON s.match_id=m.id AND s.team_id=?1 JOIN match_team_stats o ON o.match_id=m.id AND o.team_id<>?1
    WHERE s.corners IS NOT NULL AND o.corners IS NOT NULL AND julianday(m.kickoff_at)<julianday(?2) ORDER BY julianday(m.kickoff_at) DESC LIMIT ?3`, teamId, beforeKickoff, limit);
  return rows.map((r) => ({ cf: r.cf, ca: r.ca, isHome: r.home_team_id === teamId }));
}

export async function activeCalibrations(db, modelVersionId) {
  const rows = await all(db, "SELECT market_group,temperature,n_samples,ece_after FROM model_calibrations WHERE model_version_id=? AND is_active=1", modelVersionId);
  return Object.fromEntries(rows.map((r) => [r.market_group, { fitted: true, temperature: r.temperature, n: r.n_samples, eceAfter: r.ece_after }]));
}

export async function ensureModelVersion(db, cfg) {
  await run(db, "INSERT OR IGNORE INTO model_versions(id,version,description,configuration_json,status,created_at) VALUES(?,?,?,?,?,?)", cfg.id, cfg.id, cfg.description, JSON.stringify(cfg), "active", nowIso());
}

export async function saveOdds(db, matchId, rows, capturedAt) {
  if (!rows.length) return 0;
  const j = JSON.stringify(rows.map((r) => ({ b: r.bookmaker, m: r.market, s: r.selection, o: r.odds })));
  await run(db, `INSERT INTO odds_snapshots(id,match_id,provider,bookmaker,market,selection,odds,captured_at)
    SELECT 'odds_'||?2||'_'||?3||'_'||key,?2,'${PROVIDER}',json_extract(value,'$.b'),json_extract(value,'$.m'),json_extract(value,'$.s'),json_extract(value,'$.o'),?3 FROM json_each(?1)`, j, matchId, capturedAt);
  return rows.length;
}
export const latestOdds = async (db, matchId) => {
  const t = (await first(db, "SELECT MAX(captured_at) t FROM odds_snapshots WHERE match_id=?", matchId))?.t;
  if (!t) return { capturedAt: null, rows: [] };
  return { capturedAt: t, rows: await all(db, "SELECT bookmaker,market,selection,odds FROM odds_snapshots WHERE match_id=? AND captured_at=?", matchId, t) };
};

/** Real-outcome rows for every stored prediction whose match has a recorded result (live, out-of-sample). */
export const predictionOutcomes = (db, { limit = 5000, competitionId = null } = {}) => all(db,
  `SELECT p.id prediction_id,p.market,p.selection,p.probability,p.confidence/100.0 confidence,p.created_at,ar.model_version_id,m.id match_id,m.competition_id,r.home_score,r.away_score,
     (SELECT SUM(t.corners) FROM match_team_stats t WHERE t.match_id=m.id AND t.corners IS NOT NULL) corners_total,
     (SELECT COUNT(*) FROM match_team_stats t WHERE t.match_id=m.id AND t.corners IS NOT NULL) corner_rows,
     s.id signal_id,s.signal_level,s.score,d.market_odds
   FROM predictions p JOIN analysis_runs ar ON ar.id=p.analysis_run_id JOIN matches m ON m.id=ar.match_id JOIN match_results r ON r.match_id=m.id
   LEFT JOIN signals s ON s.prediction_id=p.id LEFT JOIN signal_details d ON d.signal_id=s.id
   WHERE ar.status='completed' AND (?2 IS NULL OR m.competition_id=?2) ORDER BY julianday(m.kickoff_at) DESC LIMIT ?1`, limit, competitionId);

export async function persistAnalysis(db, { match, modelVersion, result, input, odds, absences, startedAt }) {
  const t = nowIso();
  const runId = `run:${match.id}:${modelVersion}`;
  const preds = result.predictions.map((p) => ({ id: `pred:${runId}:${p.market}:${p.selection}`, market: p.market, selection: p.selection, prob: p.probability, conf: p.confidence == null ? null : Math.round(p.confidence * 10000) / 100, fair: p.fairOdds > 1 ? p.fairOdds : null })); // live schema: confidence is 0..100, fair_odds must be > 1
  const sigs = result.predictions.filter((p) => p.signal).map((p) => ({
    pid: `pred:${runId}:${p.market}:${p.selection}`, level: p.level, score: p.score, market: p.market, selection: p.selection, prob: p.probability, fair: p.fairOdds,
    mo: p.marketOdds, bk: p.marketOdds != null ? `median:${p.bookmakers}` : null, edge: p.edge, conf: p.confidence,
    comp: JSON.stringify(p.components), flags: JSON.stringify({ line: p.line, lineSource: p.lineSource, modelFlags: result.flags, valueBet: p.valueBet ?? null }),
  }));
  const output = { xg: result.xg, corners: result.corners, sample: result.sample, baseline: result.baseline, flags: result.flags, absences, predictions: result.predictions };
  const stmts = [
    db.prepare("INSERT INTO analysis_runs(id,match_id,model_version_id,analysis_type,status,started_at,completed_at,input_snapshot_json,output_json,error_message,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,?)")
      .bind(runId, match.id, modelVersion, "final", "completed", startedAt, t, JSON.stringify(input), JSON.stringify(output), t),
  ];
  for (const part of chunk(preds, 40)) {
    stmts.push(db.prepare("INSERT INTO predictions(id,analysis_run_id,market,selection,probability,confidence,fair_odds,created_at) SELECT json_extract(value,'$.id'),?2,json_extract(value,'$.market'),json_extract(value,'$.selection'),json_extract(value,'$.prob'),json_extract(value,'$.conf'),json_extract(value,'$.fair'),?3 FROM json_each(?1)").bind(JSON.stringify(part), runId, t));
  }
  if (sigs.length) {
    const js = JSON.stringify(sigs);
    stmts.push(
      db.prepare("INSERT INTO signals(id,prediction_id,match_id,signal_level,score,issued_at,created_at) SELECT 'sig:'||json_extract(value,'$.pid'),json_extract(value,'$.pid'),?2,json_extract(value,'$.level'),json_extract(value,'$.score'),?3,?3 FROM json_each(?1)").bind(js, match.id, t),
      db.prepare(`INSERT INTO signal_details(signal_id,prediction_id,match_id,market,selection,probability,fair_odds,market_odds,bookmaker,odds_captured_at,edge,confidence,score_components_json,flags_json,model_version_id,created_at)
        SELECT 'sig:'||json_extract(value,'$.pid'),json_extract(value,'$.pid'),?2,json_extract(value,'$.market'),json_extract(value,'$.selection'),json_extract(value,'$.prob'),json_extract(value,'$.fair'),json_extract(value,'$.mo'),json_extract(value,'$.bk'),?4,json_extract(value,'$.edge'),json_extract(value,'$.conf'),json_extract(value,'$.comp'),json_extract(value,'$.flags'),?5,?3 FROM json_each(?1)`).bind(js, match.id, t, odds.capturedAt, modelVersion),
    );
  }
  stmts.push(
    db.prepare(`UPDATE matches SET analysis_status='${ST.OK}',analyzed_at=?2,updated_at=?2 WHERE id=?1 AND analyzed_at IS NULL AND analysis_status='${ST.ANALYZING}'`).bind(match.id, t),
    db.prepare("UPDATE scheduled_analysis_jobs SET status='completed',analysis_run_id=?2,updated_at=?3 WHERE idempotency_key=?1").bind(`analysis:${match.id}`, runId, t),
  );
  const res = await db.batch(stmts); // one transaction: all-or-nothing
  const claimed = res[res.length - 2].meta?.changes ?? 0;
  if (claimed !== 1) throw new Error("analysis_claim_lost"); // transaction already applied; surfaced for ops (should be impossible)
  return { runId, predictions: preds.length, signals: sigs.length };
}

export async function recordAnalysisFailure(db, match, modelVersion, message, status) {
  const t = nowIso();
  await db.batch([
    db.prepare("INSERT INTO analysis_runs(id,match_id,model_version_id,analysis_type,status,started_at,completed_at,input_snapshot_json,output_json,error_message,created_at) VALUES(?,?,?,?,?,?,?,NULL,NULL,?,?)").bind(newId("runfail"), match.id, modelVersion, "final", "failed", t, t, String(message).slice(0, 500), t),
    db.prepare(`UPDATE matches SET analysis_status=?2,updated_at=?3 WHERE id=?1 AND analyzed_at IS NULL`).bind(match.id, status, t),
  ]);
}
export async function bumpAnalysisAttempts(db, matchId, error) {
  const t = nowIso();
  await run(db, `INSERT INTO scheduled_analysis_jobs(id,match_id,analysis_type,scheduled_at,status,idempotency_key,attempts,last_error,analysis_run_id,created_at,updated_at)
    VALUES(?1,?2,'final',?3,'pending',?4,1,?5,NULL,?3,?3) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1,last_error=excluded.last_error,updated_at=excluded.updated_at`, `job:analysis:${matchId}`, matchId, t, `analysis:${matchId}`, String(error).slice(0, 300));
  return (await first(db, "SELECT attempts FROM scheduled_analysis_jobs WHERE id=?", `job:analysis:${matchId}`)).attempts;
}

// ------------------------------------------------------------------ results / stats / evaluation
export const matchesAwaitingResult = (db, now, limit = 20) => all(db,
  `SELECT id,provider_fixture_id FROM matches WHERE provider_fixture_id IS NOT NULL AND status NOT IN ${FIN} AND status NOT IN ${CANC}
   AND julianday(kickoff_at)<=julianday(?1,'-115 minutes') AND julianday(kickoff_at)>=julianday(?1,'-3 days')
   ORDER BY kickoff_at LIMIT ?2`, now, limit);

// Statistics retry policy. A fetch ATTEMPT is tracked separately from valid DATA (match_stats_attempts vs match_team_stats):
// a missing/late corner feed is retried with back-off (6h, 24h, 72h) and then given up on after STATS_MAX_ATTEMPTS.
export const STATS_MAX_ATTEMPTS = 4;
export const matchesNeedingStats = (db, now, limit) => all(db,
  `SELECT m.id,m.provider_fixture_id,h.provider_id home_pid,a.provider_id away_pid,m.home_team_id,m.away_team_id FROM matches m
   JOIN competitions c ON c.id=m.competition_id JOIN teams h ON h.id=m.home_team_id JOIN teams a ON a.id=m.away_team_id
   WHERE c.is_active=1 AND m.status IN ${FIN} AND julianday(m.kickoff_at)>julianday(?1,'-120 days')
     AND NOT EXISTS (SELECT 1 FROM match_team_stats s WHERE s.match_id=m.id AND s.corners IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM match_stats_attempts t WHERE t.match_id=m.id AND (t.attempts>=?3 OR julianday(t.next_attempt_at)>julianday(?1)))
     AND (m.home_team_id IN (SELECT u.home_team_id FROM matches u WHERE u.status IN ${NS} AND julianday(u.kickoff_at) BETWEEN julianday(?1) AND julianday(?1,'+7 days') UNION SELECT u.away_team_id FROM matches u WHERE u.status IN ${NS} AND julianday(u.kickoff_at) BETWEEN julianday(?1) AND julianday(?1,'+7 days'))
       OR m.away_team_id IN (SELECT u.home_team_id FROM matches u WHERE u.status IN ${NS} AND julianday(u.kickoff_at) BETWEEN julianday(?1) AND julianday(?1,'+7 days') UNION SELECT u.away_team_id FROM matches u WHERE u.status IN ${NS} AND julianday(u.kickoff_at) BETWEEN julianday(?1) AND julianday(?1,'+7 days')))
   ORDER BY m.kickoff_at DESC LIMIT ?2`, now, limit, STATS_MAX_ATTEMPTS);

/** Records one fetch attempt (status: ok | no_corners | error). First failure -> retry in 6h, second -> 24h, later -> 72h. */
export const recordStatsAttempt = (db, matchId, status, now = nowIso()) => run(db,
  `INSERT INTO match_stats_attempts(match_id,attempts,last_attempt_at,last_status,next_attempt_at)
   VALUES(?1,1,?2,?3,CASE WHEN ?3='ok' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ',?2,'+6 hours') END)
   ON CONFLICT(match_id) DO UPDATE SET attempts=attempts+1,last_attempt_at=excluded.last_attempt_at,last_status=excluded.last_status,
     next_attempt_at=CASE WHEN excluded.last_status='ok' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ',excluded.last_attempt_at,'+'||(CASE match_stats_attempts.attempts WHEN 1 THEN 24 ELSE 72 END)||' hours') END`,
  matchId, now, status);

/**
 * Stores corner totals ONLY when both teams' values are valid; otherwise nothing is written to match_team_stats (no NULL
 * placeholder rows, no invented data) and the attempt is recorded for a later retry. Returns true when data was stored.
 */
export async function saveTeamStats(db, match, stats, now = nowIso()) {
  const byPid = Object.fromEntries(stats.map((s) => [s.teamProviderId, s.corners]));
  const rows = [{ team: match.home_team_id, c: byPid[match.home_pid] ?? null }, { team: match.away_team_id, c: byPid[match.away_pid] ?? null }];
  const valid = (c) => Number.isInteger(c) && c >= 0 && c <= 40;
  const bothKnown = rows.every((r) => valid(r.c));
  if (bothKnown) {
    await run(db, `INSERT INTO match_team_stats(id,match_id,team_id,corners,source,captured_at) SELECT 'mts:'||?2||':'||json_extract(value,'$.team'),?2,json_extract(value,'$.team'),json_extract(value,'$.c'),'${PROVIDER}',?3 FROM json_each(?1)
      WHERE true ON CONFLICT(match_id,team_id) DO UPDATE SET corners=excluded.corners,captured_at=excluded.captured_at WHERE match_team_stats.corners IS NULL`,
      JSON.stringify(rows.map((r) => ({ team: r.team, c: r.c }))), match.id, now);
  }
  await recordStatsAttempt(db, match.id, bothKnown ? "ok" : "no_corners", now);
  return bothKnown;
}

export const unevaluatedSignals = (db, limit = 300) => all(db,
  `SELECT s.id signal_id,s.match_id,p.market,p.selection,m.status,m.kickoff_at,r.home_score,r.away_score,
     (SELECT SUM(t.corners) FROM match_team_stats t WHERE t.match_id=m.id AND t.corners IS NOT NULL) corners_total,
     (SELECT COUNT(*) FROM match_team_stats t WHERE t.match_id=m.id AND t.corners IS NOT NULL) corner_rows
   FROM signals s JOIN predictions p ON p.id=s.prediction_id JOIN matches m ON m.id=s.match_id LEFT JOIN match_results r ON r.match_id=m.id
   WHERE NOT EXISTS (SELECT 1 FROM signal_evaluations e WHERE e.signal_id=s.id) AND (m.status IN ${FIN} OR m.status IN ${CANC}) LIMIT ?1`, limit);

export async function saveEvaluations(db, evals) {
  const t = nowIso();
  for (const part of chunk(evals, 100)) {
    await run(db, `INSERT OR IGNORE INTO signal_evaluations(id,signal_id,status,actual_outcome,source,evaluated_at,created_at)
      SELECT 'eval:'||json_extract(value,'$.sid'),json_extract(value,'$.sid'),json_extract(value,'$.status'),json_extract(value,'$.outcome'),'match_results',?2,?2 FROM json_each(?1)`, JSON.stringify(part), t);
  }
  await run(db, `UPDATE matches SET analysis_status='${ST.EVALUATED}',updated_at=?1 WHERE analysis_status='${ST.RESULT}' AND NOT EXISTS (SELECT 1 FROM signals s WHERE s.match_id=matches.id AND NOT EXISTS (SELECT 1 FROM signal_evaluations e WHERE e.signal_id=s.id))`, t);
  return evals.length;
}

// ------------------------------------------------------------------ read APIs
const like = (q) => `%${String(q).replace(/[\\%_]/g, (c) => "\\" + c)}%`;

export function listMatches(db, f = {}) {
  const w = [], b = [];
  if (f.from) { w.push("julianday(m.kickoff_at)>=julianday(?)"); b.push(f.from); }
  if (f.to) { w.push("julianday(m.kickoff_at)<=julianday(?)"); b.push(f.to); }
  if (f.competition) { w.push("(c.id=? OR c.provider_id=?)"); b.push(f.competition, f.competition); }
  if (f.country) { w.push("c.country=?"); b.push(f.country); }
  if (f.status) { w.push("m.analysis_status=?"); b.push(f.status); }
  if (f.activeOnly !== false) w.push("c.is_active=1");
  if (f.q) { w.push("(h.name LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')"); b.push(like(f.q), like(f.q), like(f.q)); }
  b.push(Math.min(Number(f.limit) || 100, 300));
  return all(db, `SELECT m.id,m.provider_fixture_id,m.kickoff_at,m.status,m.home_score,m.away_score,m.lineups_confirmed,m.analysis_status,m.analyzed_at,m.venue,m.round,
      h.name home_name,h.logo_url home_logo,a.name away_name,a.logo_url away_logo,c.id competition_id,c.name competition_name,c.country,c.tier,
      (SELECT COUNT(*) FROM signals s WHERE s.match_id=m.id) signal_count,(SELECT MAX(s.score) FROM signals s WHERE s.match_id=m.id) signal_score
    FROM matches m LEFT JOIN teams h ON h.id=m.home_team_id LEFT JOIN teams a ON a.id=m.away_team_id LEFT JOIN competitions c ON c.id=m.competition_id
    ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY m.kickoff_at ${f.order === "desc" ? "DESC" : "ASC"} LIMIT ?`, ...b);
}

export async function matchDetail(db, id) {
  const m = await getMatch(db, id);
  if (!m) return null;
  const preds = await all(db, `SELECT p.market,p.selection,p.probability,p.confidence/100.0 confidence,p.fair_odds,s.signal_level,s.score,d.market_odds,d.edge,d.score_components_json,d.flags_json
    FROM predictions p JOIN analysis_runs ar ON ar.id=p.analysis_run_id LEFT JOIN signals s ON s.prediction_id=p.id LEFT JOIN signal_details d ON d.signal_id=s.id
    WHERE ar.match_id=? AND ar.status='completed' ORDER BY p.market,p.selection`, m.id);
  const run_ = await first(db, "SELECT id,model_version_id,completed_at,output_json FROM analysis_runs WHERE match_id=? AND status='completed' ORDER BY completed_at DESC LIMIT 1", m.id);
  const lineup = await first(db, "SELECT payload_json,captured_at FROM data_snapshots WHERE match_id=? AND data_type='lineups' ORDER BY captured_at DESC LIMIT 1", m.id);
  const result = await first(db, "SELECT home_score,away_score,result_status FROM match_results WHERE match_id=?", m.id);
  const odds = await latestOdds(db, m.id);
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  const out = parse(run_?.output_json);
  const vbByKey = new Map((out?.predictions || []).map((x) => [`${x.market}|${x.selection}`, x.valueBet ?? null])); // Value Bet is separate from Signal
  return {
    match: { id: m.id, kickoff_at: m.kickoff_at, status: m.status, analysis_status: m.analysis_status, lineups_confirmed: !!m.lineups_confirmed, analyzed_at: m.analyzed_at, competition: m.competition_name, tier: m.tier, home: m.home_name, away: m.away_name },
    result, odds_captured_at: odds.capturedAt,
    lineups: parse(lineup?.payload_json) ? { captured_at: lineup.captured_at, teams: parse(lineup.payload_json).teams } : null,
    analysis: run_ ? { run_id: run_.id, model_version: run_.model_version_id, completed_at: run_.completed_at, xg: out?.xg, corners: out?.corners, sample: out?.sample, flags: out?.flags } : null,
    predictions: preds.map((p) => ({ ...p, score_components: parse(p.score_components_json), flags: parse(p.flags_json), score_components_json: undefined, flags_json: undefined, value_bet: vbByKey.get(`${p.market}|${p.selection}`) ?? null })),
  };
}

export async function listSignals(db, f = {}) {
  const rows = await listSignalsRaw(db, f);
  return rows.map((r) => { let vb = null; try { vb = r.flags_json ? JSON.parse(r.flags_json).valueBet ?? null : null; } catch { vb = null; } return { ...r, value_bet: vb }; });
}
function listSignalsRaw(db, f = {}) {
  const w = [], b = [];
  if (f.from) { w.push("julianday(m.kickoff_at)>=julianday(?)"); b.push(f.from); }
  if (f.to) { w.push("julianday(m.kickoff_at)<=julianday(?)"); b.push(f.to); }
  if (f.market) { w.push("p.market=?"); b.push(f.market); }
  if (f.level) { w.push("s.signal_level=?"); b.push(f.level); }
  if (f.competition) { w.push("(c.id=? OR c.provider_id=?)"); b.push(f.competition, f.competition); }
  if (f.country) { w.push("c.country=?"); b.push(f.country); }
  if (f.evaluated === true) w.push("e.id IS NOT NULL"); else if (f.evaluated === false) w.push("e.id IS NULL");
  if (f.q) { w.push("(h.name LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')"); b.push(like(f.q), like(f.q), like(f.q)); }
  const order = { time: "m.kickoff_at ASC", time_desc: "m.kickoff_at DESC", score: "s.score DESC" }[f.sort] || "s.score DESC";
  b.push(Math.min(Number(f.limit) || 100, 300));
  return all(db, `SELECT s.id signal_id,s.match_id,s.signal_level,s.score,s.issued_at,p.market,p.selection,p.probability,p.confidence/100.0 confidence,p.fair_odds,d.market_odds,d.bookmaker,d.edge,d.model_version_id,d.flags_json,
      m.kickoff_at,m.status match_status,m.lineups_confirmed,m.analysis_status,m.home_score,m.away_score,h.name home_name,h.logo_url home_logo,a.name away_name,a.logo_url away_logo,
      c.id competition_id,c.name competition_name,c.country,e.status eval_status,e.actual_outcome
    FROM signals s JOIN predictions p ON p.id=s.prediction_id JOIN matches m ON m.id=s.match_id LEFT JOIN signal_details d ON d.signal_id=s.id
    LEFT JOIN teams h ON h.id=m.home_team_id LEFT JOIN teams a ON a.id=m.away_team_id LEFT JOIN competitions c ON c.id=m.competition_id LEFT JOIN signal_evaluations e ON e.signal_id=s.id
    ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY ${order} LIMIT ?`, ...b);
}

export async function adminOverview(db, day) {
  const counts = await first(db, `SELECT (SELECT COUNT(*) FROM matches) matches,(SELECT COUNT(*) FROM teams) teams,(SELECT COUNT(*) FROM competitions) competitions,
    (SELECT COUNT(*) FROM competitions WHERE is_active=1) active_competitions,(SELECT COUNT(*) FROM signals) signals,(SELECT COUNT(*) FROM predictions) predictions,
    (SELECT COUNT(*) FROM analysis_runs WHERE status='completed') analysis_runs,(SELECT COUNT(*) FROM match_results) results`);
  const statuses = await all(db, "SELECT analysis_status status,COUNT(*) n FROM matches GROUP BY analysis_status ORDER BY n DESC");
  const crons = await all(db, "SELECT task,started_at,finished_at,status,details_json FROM cron_runs ORDER BY started_at DESC LIMIT 15");
  const errors = await all(db, "SELECT task,started_at,status,details_json FROM cron_runs WHERE status IN ('error','partial') ORDER BY started_at DESC LIMIT 20");
  const usage = await all(db, "SELECT endpoint,response_status,cache_status,response_count,requested_at FROM api_usage_logs ORDER BY requested_at DESC LIMIT 30");
  const jobs = await all(db, "SELECT analysis_type,status,COUNT(*) n FROM scheduled_analysis_jobs GROUP BY analysis_type,status");
  const sbo = Object.entries(await syncBackoffs(db)).map(([competition, b]) => ({ competition, ...b }));
  return { counts, statuses, crons, errors, usage, jobs, syncBackoffs: sbo, day };
}

// ------------------------------------------------------------------ sync failure backoff (system_settings, no schema change)
export async function syncBackoffs(db) {
  const rows = await all(db, "SELECT setting_key k,setting_value v,updated_at u FROM system_settings WHERE setting_key LIKE 'sync_backoff:%' LIMIT 100");
  const out = {};
  for (const r of rows) { const o = parseBackoff(r.v); if (o) out[r.k.slice("sync_backoff:".length)] = o; }
  return out;
}
export const setSyncBackoff = (db, competitionId, state) => setSetting(db, backoffKey(competitionId), JSON.stringify(state), "automatic sync failure backoff");
export const clearSyncBackoff = (db, competitionId) => run(db, "DELETE FROM system_settings WHERE setting_key=?", backoffKey(competitionId));

export async function lastSyncs(db) {
  const rows = await all(db, "SELECT setting_key k,setting_value v FROM system_settings WHERE setting_key LIKE 'last_sync:%'");
  return Object.fromEntries(rows.map((r) => [r.k.slice('last_sync:'.length), r.v]));
}

export const listCountries = (db) => all(db, "SELECT country,COUNT(*) competitions,SUM(is_active) active FROM competitions WHERE country IS NOT NULL GROUP BY country ORDER BY country");

// ------------------------------------------------------------------ backtest / calibration persistence
export const finishedMatchesForBacktest = (db, { competitionId = null, from = null, to = null, limit = 4000 } = {}) => all(db,
  `SELECT m.id,m.kickoff_at,m.competition_id competitionId,m.home_team_id home,m.away_team_id away,m.home_score hg,m.away_score ag
   FROM matches m WHERE m.status IN ${FIN} AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL
   AND (?1 IS NULL OR m.competition_id=?1) AND (?2 IS NULL OR julianday(m.kickoff_at)>=julianday(?2)) AND (?3 IS NULL OR julianday(m.kickoff_at)<=julianday(?3))
   ORDER BY julianday(m.kickoff_at) ASC LIMIT ?4`, competitionId, from, to, limit);

export async function saveBacktestRun(db, { modelVersionId, config, metrics, reliable, notes }) {
  const id = newId("bt");
  await run(db, "INSERT INTO backtest_runs(id,model_version_id,created_at,config_json,metrics_json,reliable,notes) VALUES(?,?,?,?,?,?,?)", id, modelVersionId, nowIso(), JSON.stringify(config), JSON.stringify(metrics), reliable ? 1 : 0, notes ?? null);
  return id;
}
export const latestBacktest = (db) => first(db, "SELECT id,model_version_id,created_at,config_json,metrics_json,reliable,notes FROM backtest_runs ORDER BY created_at DESC LIMIT 1");

/** Stores fitted temperatures; previous active calibration of the same group is deactivated, never deleted. */
export async function saveCalibrations(db, modelVersionId, fits, ranges, source) {
  const t = nowIso();
  const stmts = [];
  for (const [group, f] of Object.entries(fits)) {
    if (!f?.fitted) continue;
    stmts.push(db.prepare("UPDATE model_calibrations SET is_active=0 WHERE model_version_id=? AND market_group=? AND is_active=1").bind(modelVersionId, group));
    stmts.push(db.prepare("INSERT INTO model_calibrations(id,model_version_id,market_group,temperature,n_samples,ece_before,ece_after,logloss_before,logloss_after,train_from,train_to,val_from,val_to,source,is_active,fitted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)")
      .bind(newId("cal"), modelVersionId, group, f.temperature, f.n, f.eceBefore, f.eceAfter, f.loglossBefore, f.loglossAfter, ranges.trainFrom, ranges.trainTo, ranges.valFrom, ranges.valTo, source, t));
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length / 2;
}


/** Value bets of the latest completed analysis of upcoming matches (read from the stored analysis output; no extra provider calls). */
export async function listValueBets(db, { from, limit = 100 } = {}) {
  const rows = await all(db, `SELECT ar.match_id,ar.output_json,m.kickoff_at,h.name home_name,a.name away_name,c.name competition_name,c.id competition_id
    FROM analysis_runs ar JOIN matches m ON m.id=ar.match_id LEFT JOIN teams h ON h.id=m.home_team_id LEFT JOIN teams a ON a.id=m.away_team_id LEFT JOIN competitions c ON c.id=m.competition_id
    WHERE ar.status='completed' AND julianday(m.kickoff_at)>=julianday(?1) ORDER BY m.kickoff_at ASC, ar.completed_at DESC LIMIT 400`, from);
  const out = [], seenMatch = new Set();
  for (const r of rows) {
    if (seenMatch.has(r.match_id)) continue; // only the LATEST completed analysis of a match counts: never two value bets for one match/selection
    seenMatch.add(r.match_id);
    let o; try { o = JSON.parse(r.output_json); } catch { continue; }
    for (const p of o?.predictions || []) {
      if (!p.valueBet?.isValue) continue;
      out.push({ match_id: r.match_id, kickoff_at: r.kickoff_at, home_name: r.home_name, away_name: r.away_name, competition_id: r.competition_id, competition_name: r.competition_name,
        market: p.market, selection: p.selection, probability: p.probability, fair_odds: p.fairOdds, signal: !!p.signal, signal_level: p.signal ? p.level : null, value_bet: p.valueBet });
    }
  }
  out.sort((a, b) => (b.value_bet.ev ?? 0) - (a.value_bet.ev ?? 0));
  return out.slice(0, Math.min(Number(limit) || 100, 300));
}

/** Settled value bets (real odds recorded at analysis time + real result) for performance statistics. */
export async function valueBetOutcomes(db, { limit = 1000 } = {}) {
  const rows = await all(db, `SELECT ar.match_id,ar.output_json,m.kickoff_at,r.home_score,r.away_score,
      (SELECT SUM(t.corners) FROM match_team_stats t WHERE t.match_id=m.id AND t.corners IS NOT NULL) corners_total,
      (SELECT COUNT(*) FROM match_team_stats t WHERE t.match_id=m.id AND t.corners IS NOT NULL) corner_rows
    FROM analysis_runs ar JOIN matches m ON m.id=ar.match_id JOIN match_results r ON r.match_id=m.id
    WHERE ar.status='completed' ORDER BY julianday(m.kickoff_at) DESC, ar.completed_at DESC LIMIT ?1`, limit);
  const out = [], seenMatch = new Set();
  for (const r of rows) {
    if (seenMatch.has(r.match_id)) continue; // latest completed analysis per match only (no double counting)
    seenMatch.add(r.match_id);
    let o; try { o = JSON.parse(r.output_json); } catch { continue; }
    for (const p of o?.predictions || []) {
      const vb = p.valueBet; if (!vb?.isValue || !(vb.marketOdds > 1)) continue;
      const won = settle(p.market, p.selection, r.home_score, r.away_score, r.corner_rows >= 2 ? r.corners_total : null);
      if (won == null) continue;
      out.push({ kickoff: r.kickoff_at, market: p.market, level: p.signal ? p.level : null, odds: vb.marketOdds, won });
    }
  }
  return out;
}
