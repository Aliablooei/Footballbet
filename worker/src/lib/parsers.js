// Normalizers: API-Football response shapes -> provider-independent shapes used by the rest of EPICORE.
// NOTE: these were written against the documented API-Football v3 response format and are exercised in
// tests with SYNTHETIC payloads only. They have not been verified against live responses.

/** Provider payloads can be truncated/odd: anything that is not an array counts as empty. */
const arr = (x) => (Array.isArray(x) ? x.filter((i) => i && typeof i === "object") : []);
export const FINISHED = new Set(["FT", "AET", "PEN"]);
export const CANCELLED = new Set(["PST", "CANC", "ABD", "AWD", "WO"]);
export const NOT_STARTED = new Set(["NS", "TBD"]);
export const isFinished = (s) => FINISHED.has(s);
export const isCancelled = (s) => CANCELLED.has(s);
export const isNotStarted = (s) => NOT_STARTED.has(s);

const str = (v) => (v == null ? null : String(v));
const num = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));

export function parseLeagues(body) {
  return arr(body?.response).map((it) => ({
    providerId: str(it.league?.id),
    name: it.league?.name ?? null,
    country: it.country?.name ?? null,
    type: it.league?.type ?? null,
    logo: it.league?.logo ?? null,
    seasons: (it.seasons || []).map((s) => ({ year: num(s.year), current: !!s.current, start: s.start ?? null, end: s.end ?? null, coverage: s.coverage ?? null })),
  })).filter((l) => l.providerId && l.name);
}

const isoDate = (d) => { const t = d ? new Date(d) : null; return t && !Number.isNaN(t.getTime()) ? t.toISOString() : null; };

export function parseFixtures(body) {
  return arr(body?.response).map((it) => {
    // Markets are settled on the 90-minute result: for AET/PEN use the full-time score, not the extra-time goals.
    const extra = ["AET", "PEN"].includes(it.fixture?.status?.short);
    const g = extra && it.score?.fulltime ? it.score.fulltime : it.goals;
    return { it, g };
  }).map(({ it, g }) => ({
    providerId: str(it.fixture?.id),
    date: isoDate(it.fixture?.date),
    status: it.fixture?.status?.short ?? "NS",
    venue: it.fixture?.venue?.name ?? null,
    round: it.league?.round ?? null,
    season: num(it.league?.season),
    competition: { providerId: str(it.league?.id), name: it.league?.name ?? null, country: it.league?.country ?? null },
    home: { providerId: str(it.teams?.home?.id), name: it.teams?.home?.name ?? null, logo: it.teams?.home?.logo ?? null },
    away: { providerId: str(it.teams?.away?.id), name: it.teams?.away?.name ?? null, logo: it.teams?.away?.logo ?? null },
    homeGoals: num(g?.home),
    awayGoals: num(g?.away),
  })).filter((f) => f.providerId && f.date && f.home.providerId && f.away.providerId && f.competition.providerId);
}

export function parseLineups(body) {
  const teams = arr(body?.response).map((t) => ({
    teamProviderId: str(t.team?.id),
    formation: t.formation ?? null,
    startXI: (t.startXI || []).map((p) => ({ id: str(p.player?.id), name: p.player?.name ?? null, pos: p.player?.pos ?? null })),
    substitutes: (t.substitutes || []).length,
  }));
  const confirmed = teams.length >= 2 && teams.every((t) => t.teamProviderId && t.startXI.length === 11 && t.startXI.every((p) => p.id || p.name));
  return { confirmed, teams };
}

export function parseStatistics(body) {
  return arr(body?.response).map((t) => {
    const c = (t.statistics || []).find((s) => /^corner kicks$/i.test(s.type || ""));
    return { teamProviderId: str(t.team?.id), corners: c ? num(c.value) : null };
  }).filter((t) => t.teamProviderId);
}

export function parseInjuries(body) {
  return arr(body?.response).map((it) => ({ teamProviderId: str(it.team?.id), playerId: str(it.player?.id), type: it.player?.type ?? null, reason: it.player?.reason ?? null }));
}

const MODEL_GOAL_LINES = new Set([0.5, 1.5, 2.5, 3.5]);

function lineOf(value) {
  const m = /^(over|under)\s+([0-9]+(?:\.[0-9]+)?)$/i.exec(String(value || "").trim());
  if (!m) return null;
  const line = Number(m[2]);
  if (line % 1 !== 0.5) return null; // only .5 lines: no push outcomes
  return { side: m[1].toUpperCase(), line };
}

/** Returns rows: {bookmaker, market, selection, odds} using EPICORE market codes. */
export function parseOdds(body) {
  const rows = [];
  for (const item of arr(body?.response)) {
    const ut = Date.parse(item?.update);
    const updatedAt = Number.isFinite(ut) ? new Date(ut).toISOString() : null; // provider-side update time of this odds block
    for (const bk of arr(item.bookmakers)) {
      const bookmaker = String(bk.name ?? "").trim() || String(bk.id ?? "").trim(); // a bookmaker without a usable name/id is skipped below
      if (!bookmaker) continue;
      for (const bet of arr(bk.bets)) {
        const name = String(bet.name || "");
        const id = Number(bet.id);
        let kind = null;
        if (id === 1 || /^match winner$/i.test(name)) kind = "1X2";
        else if (id === 5 || /^goals over\/under$/i.test(name)) kind = "TOTAL_GOALS";
        else if (id === 8 || /^both teams score$/i.test(name)) kind = "BTTS";
        else if (id === 45 || (/corner/i.test(name) && /over\/under|total/i.test(name) && !/1st|2nd|half|team|home|away|asian|handicap/i.test(name))) kind = "TOTAL_CORNERS";
        if (!kind) continue;
        for (const v of arr(bet.values)) {
          const odds = num(v.odd);
          if (!odds || odds <= 1) continue;
          const val = String(v.value ?? "").trim();
          if (kind === "1X2") {
            const sel = { home: "HOME", draw: "DRAW", away: "AWAY", 1: "HOME", x: "DRAW", 2: "AWAY" }[val.toLowerCase()];
            if (sel) rows.push({ bookmaker, market: kind, selection: sel, odds, updatedAt });
          } else if (kind === "BTTS") {
            const sel = { yes: "YES", no: "NO" }[val.toLowerCase()];
            if (sel) rows.push({ bookmaker, market: kind, selection: sel, odds, updatedAt });
          } else {
            const l = lineOf(val);
            if (!l) continue;
            if (kind === "TOTAL_GOALS" && !MODEL_GOAL_LINES.has(l.line)) continue;
            rows.push({ bookmaker, market: kind, selection: `${l.side}_${l.line}`, odds, updatedAt });
          }
        }
      }
    }
  }
  return rows;
}
