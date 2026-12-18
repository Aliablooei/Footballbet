import * as repo from "../db/repo.js";
import { createProvider } from "../lib/provider.js";
import { HttpError, nowIso } from "../lib/util.js";

/** Product-scope competitions. They are matched by NAME+COUNTRY against what API-Football actually returned; ids are never guessed. */
export const TARGET_COMPETITIONS = [
  { label: "Premier League", name: /^premier league$/i, country: /^england$/i, tier: 1 },
  { label: "La Liga", name: /^la liga$/i, country: /^spain$/i, tier: 1 },
  { label: "Bundesliga", name: /^bundesliga$/i, country: /^germany$/i, tier: 1 },
  { label: "Serie A", name: /^serie a$/i, country: /^italy$/i, tier: 1 },
  { label: "Ligue 1", name: /^ligue 1$/i, country: /^france$/i, tier: 1 },
  { label: "Persian Gulf Pro League", name: /persian gulf pro league/i, country: /^iran$/i, tier: 2 },
  { label: "UEFA Champions League", name: /^uefa champions league$/i, country: /^(world|europe)$/i, tier: 1 },
  { label: "UEFA Europa League", name: /^uefa europa league$/i, country: /^(world|europe)$/i, tier: 1 },
];

export const SYNC_INTERVAL_HOURS = 12;

export async function syncLeagues(env, db, { country, season, current = false } = {}, { kind = "manual", fetchImpl } = {}) {
  const provider = createProvider(env, db, { kind, fetchImpl });
  const leagues = await provider.leagues({ country, season, current: current || (!season) }, {});
  await repo.upsertCompetitions(db, leagues.map((l) => ({ providerId: l.providerId, name: l.name, country: l.country, type: l.type })));
  const seasons = await repo.upsertCompetitionSeasons(db, leagues);
  await repo.audit(db, { entityType: "competitions", action: "sync_leagues", newValue: { country: country ?? null, season: season ?? null, leagues: leagues.length }, source: kind });
  return { leagues: leagues.length, seasons };
}

/** Activates the product-scope competitions that exist in D1; reports the ones API-Football did not return yet. */
export async function resolveDefaultCompetitions(db) {
  const comps = await repo.listCompetitionsForResolution(db);
  const matched = [], unmatched = [];
  for (const t of TARGET_COMPETITIONS) {
    const hits = comps.filter((c) => t.name.test(c.name || "") && t.country.test(c.country || ""));
    if (!hits.length) { unmatched.push(t.label); continue; }
    for (const h of hits) { await repo.setCompetitionState(db, h.id, { isActive: true, tier: t.tier, coverageStatus: "active" }); matched.push({ label: t.label, id: h.id, provider_id: h.provider_id }); }
  }
  await repo.audit(db, { entityType: "competitions", action: "resolve_defaults", newValue: { matched: matched.length, unmatched }, source: "admin" });
  return { matched, unmatched };
}

export async function syncCompetitionFixtures(env, db, comp, { season, kind = "auto", force = false, fetchImpl, breaker = null, hadBackoff = false } = {}) {
  const s = season ?? comp.season;
  if (!s) throw new HttpError(409, "season_unknown", "No current season known for this competition; run sync-leagues first or pass a season");
  const provider = createProvider(env, db, { kind, fetchImpl, breaker });
  const fixtures = (await provider.seasonFixtures({ league: comp.provider_id, season: s }, { force })).filter((f) => f.competition.providerId === String(comp.provider_id));
  const r = await repo.upsertFixtures(db, fixtures);
  await repo.setSetting(db, `last_sync:${comp.id}`, nowIso(), "last successful fixtures sync");
  // A success clears any failure backoff. The scheduler passes hadBackoff (it already loaded the entries, so a healthy
  // competition costs no extra query); a manual run always clears.
  if (hadBackoff || kind === "manual") await repo.clearSyncBackoff(db, comp.id);
  return { competition: comp.id, season: s, ...r };
}
