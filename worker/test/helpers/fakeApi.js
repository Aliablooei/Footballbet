// Synthetic API-Football used by tests. It imitates the documented v3 response shapes. It is NOT real provider data.
import { rng } from "../../src/lib/util.js";

export const fx = ({ id, league = 39, season = 2026, date, status = "NS", home, away, hg = null, ag = null, round = "Regular Season - 1", leagueName = "Premier League", country = "England" }) => ({
  fixture: { id, date, status: { short: status }, venue: { name: "Test Park" } },
  league: { id: league, name: leagueName, country, season, round },
  teams: { home: { id: home, name: `Team ${home}`, logo: null }, away: { id: away, name: `Team ${away}`, logo: null } },
  goals: { home: hg, away: ag }, score: { fulltime: { home: hg, away: ag } },
});

export function makeFakeApi(state = {}) {
  const api = {
    calls: [], keys: new Set(),
    leagues: state.leagues ?? [{ league: { id: 39, name: "Premier League", type: "League" }, country: { name: "England" }, seasons: [{ year: 2026, current: true }] }],
    fixtures: state.fixtures ?? [], lineups: new Map(), odds: new Map(), stats: new Map(), injuries: new Map(),
    failNext: null, failAll: null,
    fetchImpl: async (url, opts = {}) => {
      const u = new URL(url);
      api.keys.add(opts.headers?.["x-apisports-key"]);
      const p = u.pathname, q = Object.fromEntries(u.searchParams);
      api.calls.push(p + (u.search || ""));
      const ok = (response) => new Response(JSON.stringify({ get: p, errors: [], results: response.length, response }), { status: 200 });
      // Failure injection. Legacy form: failNext = { token: "message" } -> HTTP 200 + errors body.
      // Spec form: { status, errors, body, headers }. failNext fires once; failAll fires for every call (call count proves nothing else was sent).
      const spec = api.failNext ?? api.failAll;
      if (spec) {
        if (api.failNext) api.failNext = null;
        const isSpec = "status" in spec || "headers" in spec || "body" in spec || "errors" in spec;
        const body = isSpec ? (spec.body ?? { get: p, errors: spec.errors ?? {}, results: 0, response: [] }) : { errors: spec };
        return new Response(JSON.stringify(body), { status: isSpec ? (spec.status ?? 200) : 200, headers: { "content-type": "application/json", ...(spec.headers ?? {}) } });
      }
      if (p === "/leagues") return ok(api.leagues);
      if (p === "/fixtures/lineups") return ok(api.lineups.get(q.fixture) ?? []);
      if (p === "/fixtures/statistics") return ok(api.stats.get(q.fixture) ?? []);
      if (p === "/injuries") return ok(api.injuries.get(q.fixture) ?? []);
      if (p === "/odds") return ok(api.odds.get(q.fixture) ?? []);
      if (p === "/fixtures" && q.ids) { const ids = q.ids.split("-"); return ok(api.fixtures.filter((f) => ids.includes(String(f.fixture.id)))); }
      if (p === "/fixtures") return ok(api.fixtures.filter((f) => String(f.league.id) === q.league && String(f.league.season) === q.season));
      return new Response("{}", { status: 404 });
    },
    count: (prefix) => api.calls.filter((c) => c.startsWith(prefix)).length,
  };
  return api;
}

export const lineupFor = (teamId) => ({ team: { id: teamId }, formation: "4-3-3", startXI: Array.from({ length: 11 }, (_, i) => ({ player: { id: teamId * 100 + i, name: `P${i}`, pos: "M" } })), substitutes: Array.from({ length: 7 }, () => ({})) });

export const oddsFor = () => [{ bookmakers: [
  { id: 1, name: "BookA", bets: [
    { id: 1, name: "Match Winner", values: [{ value: "Home", odd: "1.50" }, { value: "Draw", odd: "4.20" }, { value: "Away", odd: "6.50" }] },
    { id: 5, name: "Goals Over/Under", values: [{ value: "Over 2.5", odd: "1.80" }, { value: "Under 2.5", odd: "2.00" }, { value: "Over 4.5", odd: "9.0" }] },
    { id: 8, name: "Both Teams Score", values: [{ value: "Yes", odd: "1.90" }, { value: "No", odd: "1.90" }] }] },
  { id: 2, name: "BookB", bets: [{ id: 1, name: "Match Winner", values: [{ value: "Home", odd: "1.60" }, { value: "Draw", odd: "4.00" }, { value: "Away", odd: "6.00" }] }] },
] }];

/** Builds a synthetic double round-robin of finished matches among `teams`, strengths in `str` (goal-rate multipliers). */
export function historyFixtures({ teams, str, startId = 1000, daysBack = 120, seed = 7, league = 39, rounds = 3 }) {
  const r = rng(seed);
  const pois = (l) => { let k = 0, p = 1; const L = Math.exp(-l); do { k++; p *= r(); } while (p > L); return k - 1; };
  const out = []; let id = startId; const pairs = [];
  for (let k = 0; k < rounds; k++) for (const a of teams) for (const b of teams) if (a !== b) pairs.push([a, b]);
  const step = (daysBack * 86400e3) / pairs.length;
  pairs.forEach(([a, b], i) => {
    const date = new Date(Date.now() - daysBack * 86400e3 + i * step).toISOString();
    out.push(fx({ id: id++, league, date, status: "FT", home: a, away: b, hg: pois(1.4 * str[a] / str[b] ** 0.5), ag: pois(1.1 * str[b] / str[a] ** 0.5) }));
  });
  return out;
}
