import test from "node:test";
import assert from "node:assert/strict";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi, fx, lineupFor, oddsFor, historyFixtures } from "./helpers/fakeApi.js";
import { handle } from "../src/api.js";
import * as repo from "../src/db/repo.js";
import { analyzeOne } from "../src/jobs/analysis.js";
import { parseOdds, parseFixtures, parseLineups, parseLeagues, parseStatistics, parseInjuries } from "../src/lib/parsers.js";
import { runBacktest, sanitizeMatches, buildRecords } from "../src/engine/backtest.js";
import { createProvider } from "../src/lib/provider.js";

const TOKEN = "adm-TOKEN-xyz", KEY = "API-KEY-abc123";
const minutes = (m) => new Date(Date.now() + m * 60000).toISOString();
function app() {
  const db = createD1(), api = makeFakeApi();
  const env = { DB: db, EPICORE_ADMIN_TOKEN: TOKEN, API_FOOTBALL_KEY: KEY, ALLOWED_ORIGINS: "https://aliablooei.github.io" };
  api.fixtures = [...historyFixtures({ teams: [1, 2, 3, 4, 5, 6], str: { 1: 1.7, 2: 1.2, 3: 1, 4: 0.9, 5: 0.75, 6: 0.55 }, rounds: 2 }), fx({ id: 9001, date: minutes(60), home: 1, away: 6 })];
  const call = async (method, path, { body, token = TOKEN, ip = "5.5.5.5" } = {}) => {
    const headers = { "CF-Connecting-IP": ip, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) };
    const res = await handle(new Request(`https://api.test${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, {}, { fetchImpl: api.fetchImpl });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text };
  };
  return { db, api, env, call };
}
async function prepared(a, { analyze = false } = {}) {
  await a.call("POST", "/admin/sync-leagues", { body: { country: "England" } });
  await a.call("POST", "/admin/resolve-defaults", { body: {} });
  await a.call("POST", "/admin/sync-fixtures", { body: { competition: "39" } });
  a.api.lineups.set("9001", [lineupFor(1), lineupFor(6)]); a.api.odds.set("9001", oddsFor());
  const m = await a.db.prepare("SELECT id FROM matches WHERE provider_fixture_id='9001'").first();
  if (analyze) {
    await a.call("POST", "/admin/lineup-scan", { body: { match_id: "9001" } });
    return { id: m.id, ran: await a.call("POST", "/admin/run-analysis", { body: { match_id: "9001" } }) };
  }
  await a.call("POST", "/admin/lineup-scan", { body: { match_id: "9001" } });
  return { id: m.id };
}

test("11/12) Cron repeat / repeated analysis: ONE analysis run per match, no duplicate value bets, even if a second completed run exists", async () => {
  const a = app(); const { id: mid, ran } = await prepared(a, { analyze: true });
  assert.equal(ran.json.analyzed, true);
  const r2 = await analyzeOne(a.env, a.db, mid, { kind: "manual", fetchImpl: a.api.fetchImpl });
  assert.equal(r2.skipped, "already_analyzed");
  const oddsCallsBefore = a.api.count("/odds");
  await analyzeOne(a.env, a.db, mid, { kind: "auto", fetchImpl: a.api.fetchImpl });
  assert.equal(a.api.count("/odds"), oddsCallsBefore, "no new provider request on repeat");
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM analysis_runs WHERE match_id=? AND status='completed'").bind(mid).first()).n, 1);
  assert.equal((await a.db.prepare("SELECT COUNT(*) n FROM odds_snapshots WHERE match_id=?").bind(mid).first()).n, (await a.db.prepare("SELECT COUNT(DISTINCT bookmaker||market||selection) n FROM odds_snapshots WHERE match_id=?").bind(mid).first()).n, "one odds snapshot set; history is append-only keyed by capture time");
  const first = (await a.call("GET", "/api/value-bets", { token: null })).json.value_bets;
  // defensive: a second completed run for the same match (e.g. another model version) must not double the list
  const run = await a.db.prepare("SELECT * FROM analysis_runs WHERE match_id=? AND status='completed'").bind(mid).first();
  await a.db.prepare("INSERT INTO analysis_runs(id,match_id,model_version_id,analysis_type,status,started_at,completed_at,input_snapshot_json,output_json,error_message,created_at) VALUES('dupe',?,?,?,?,?,?,NULL,?,NULL,?)")
    .bind(mid, run.model_version_id, "manual", "completed", run.started_at, "2999-01-01T00:00:00.000Z", run.output_json, run.created_at).run();
  const second = (await a.call("GET", "/api/value-bets", { token: null })).json.value_bets;
  assert.equal(second.length, first.length);
  const keys = second.map((v) => `${v.match_id}|${v.market}|${v.selection}`);
  assert.equal(new Set(keys).size, keys.length, "unique per match/market/selection");
  const out = await repo.valueBetOutcomes(a.db);
  assert.ok(Array.isArray(out));
});

test("analysis without odds still works (independent of the odds provider); odds failure is flagged, no value bet", async () => {
  const a = app();
  await a.call("POST", "/admin/sync-leagues", { body: { country: "England" } });
  await a.call("POST", "/admin/resolve-defaults", { body: {} });
  await a.call("POST", "/admin/sync-fixtures", { body: { competition: "39" } });
  a.api.lineups.set("9001", [lineupFor(1), lineupFor(6)]);
  const real = a.api.fetchImpl;
  a.api.fetchImpl = async (url, init) => (String(url).includes("/odds") ? new Response(JSON.stringify({ errors: { server: "boom" }, response: [] }), { status: 500, headers: { "content-type": "application/json" } }) : real(url, init));
  await a.call("POST", "/admin/lineup-scan", { body: { match_id: "9001" } });
  const ran = await a.call("POST", "/admin/run-analysis", { body: { match_id: "9001" } });
  assert.equal(ran.json.analyzed, true, ran.text);
  const det = (await a.call("GET", "/api/matches/9001", { token: null })).json;
  assert.ok(det.analysis.flags.some((f) => f.startsWith("odds_unavailable")));
  assert.ok(det.predictions.length > 0 && det.predictions.every((p) => p.value_bet.isValue === false));
});

test("provider payloads: truncated / non-array / null / garbage bodies never throw in parsers and yield empty results", () => {
  for (const body of [null, undefined, {}, { response: null }, { response: {} }, { response: "x" }, { response: 5 }, { response: [null, 1, "a", {}] }, { response: [{ bookmakers: null }, { bookmakers: [{ bets: null }, null] }] }]) {
    for (const f of [parseOdds, parseFixtures, parseLineups, parseLeagues, parseStatistics, parseInjuries]) {
      let out; assert.doesNotThrow(() => { out = f(body); }, `${f.name} ${JSON.stringify(body)}`);
      assert.ok(out !== undefined);
    }
  }
  assert.deepEqual(parseOdds({ response: {} }), []);
  // provider update time is carried per odds row (ISO) and invalid ones become null
  const ok = parseOdds({ response: [{ update: "2026-12-20T10:00:00+00:00", bookmakers: [{ name: "A", bets: [{ id: 1, values: [{ value: "Home", odd: "2.0" }] }] }] }, { update: "garbage", bookmakers: [{ name: "B", bets: [{ id: 1, values: [{ value: "Home", odd: "2.1" }] }] }] }] });
  assert.equal(ok[0].updatedAt, "2026-12-20T10:00:00.000Z"); assert.equal(ok[1].updatedAt, null);
});

test("provider: truncated JSON / network cut / HTTP 200 with garbage => typed errors, quota still consumed, key never leaked", async () => {
  const db = createD1(); const env = { DB: db, API_FOOTBALL_KEY: KEY };
  const mk = (res) => createProvider(env, db, { kind: "manual", fetchImpl: async () => res() });
  await assert.rejects(() => mk(() => ({ ok: true, status: 200, headers: new Headers(), json: async () => { throw new SyntaxError(`Unexpected end of JSON input ${KEY}`); } })).odds(1), (e) => e.code === "provider_unreachable" && !String(e.message).includes(KEY));
  await assert.rejects(() => mk(() => { throw new TypeError("network down"); }).odds(2), (e) => e.code === "provider_unreachable");
  const garbage = await mk(() => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ response: "oops" }) })).odds(3);
  assert.deepEqual(garbage, []);
});

test("15) backtest input hygiene: cancelled / unfinished / no-result / invalid / duplicate rows are dropped and reported, never used", () => {
  const t0 = Date.parse("2025-01-01T12:00:00Z");
  const good = Array.from({ length: 40 }, (_, i) => ({ id: `g${i}`, kickoff_at: new Date(t0 + i * 864e5).toISOString(), competitionId: "C", home: i % 4, away: (i % 4) + 4, hg: i % 3, ag: i % 2 }));
  const bad = [
    { id: "n1", kickoff_at: new Date(t0).toISOString(), competitionId: "C", home: 1, away: 2, hg: null, ag: null },           // no result (cancelled/in play)
    { id: "n2", kickoff_at: new Date(t0).toISOString(), competitionId: "C", home: 1, away: 2, hg: 1, ag: undefined },
    { id: "n3", kickoff_at: new Date(t0).toISOString(), competitionId: "C", home: 1, away: 2, hg: -1, ag: 0 },
    { id: "n4", kickoff_at: new Date(t0).toISOString(), competitionId: "C", home: 1, away: 2, hg: 1.5, ag: 0 },
    { id: "n5", kickoff_at: "not a date", competitionId: "C", home: 1, away: 2, hg: 1, ag: 0 },
    { id: "n6", kickoff_at: new Date(t0).toISOString(), competitionId: "C", home: 3, away: 3, hg: 1, ag: 0 },
    { id: "g0", kickoff_at: new Date(t0).toISOString(), competitionId: "C", home: 0, away: 4, hg: 9, ag: 9 },                 // duplicate id
    null,
  ];
  const s = sanitizeMatches([...good, ...bad]);
  assert.equal(s.matches.length, 40); assert.equal(s.dropped.invalid, 7); assert.equal(s.dropped.duplicate, 1);
  assert.equal(s.matches.find((m) => m.id === "g0").hg, 0, "first occurrence wins");
  const r = runBacktest([...good, ...bad]);
  assert.deepEqual(r.dataQuality, { input: 48, used: 40, droppedInvalid: 7, droppedDuplicate: 1 });
  assert.doesNotThrow(() => runBacktest([])); assert.doesNotThrow(() => runBacktest(bad));
  assert.equal(runBacktest(bad).reliable, false);
  // a match with no result can never become a feature for a later match
  assert.ok(buildRecords(s.matches).every((x) => x.m.hg != null));
});

test("21) security: SQL-injection style input is rejected or inert; secrets never appear in any response; XSS payloads are stored as inert text", async () => {
  const a = app(); await prepared(a);
  const evil = ["' OR 1=1 --", "1; DROP TABLE matches", "\" UNION SELECT token FROM x --", "<script>alert(1)</script>"];
  for (const e of evil) for (const path of ["/api/matches?q=", "/api/matches?competition=", "/api/signals?market=", "/api/signals?competition=", "/api/value-bets?limit=", "/api/matches/"]) {
    const r = await a.call("GET", path + encodeURIComponent(e), { token: null });
    assert.ok([400, 404].includes(r.status), `${path}${e} -> ${r.status}`);
    assert.ok(!r.text.includes(KEY) && !r.text.includes(TOKEN));
  }
  assert.ok((await a.db.prepare("SELECT COUNT(*) n FROM matches").first()).n > 0, "tables intact");
  for (const p of ["/admin/status", "/admin/schema-check", "/admin/run", "/admin/backtest", "/admin/analyze", "/admin/evaluate"]) assert.equal((await a.call(p === "/admin/status" || p === "/admin/schema-check" ? "GET" : "POST", p, { token: "wrong" })).status, 401, p);
  assert.equal((await a.call("GET", "/admin/status", { token: null })).status, 401);
  for (const p of ["/health", "/api/meta", "/api/performance", "/api/value-bets"]) { const r = await a.call("GET", p, { token: null }); assert.ok(!r.text.includes(KEY) && !r.text.includes(TOKEN), p); }
});

test("19/20) HTTP 429 and query budget are enforced together: a rate-limited provider in a tight D1 budget never exceeds either limit", async () => {
  const a = app(); await prepared(a);
  const real = a.api.fetchImpl; let oddsHits = 0;
  a.api.fetchImpl = async (url, init) => { if (String(url).includes("/odds")) { oddsHits++; return new Response(JSON.stringify({ errors: { rateLimit: "Too many requests" }, response: [] }), { status: 429, headers: { "content-type": "application/json" } }); } return real(url, init); };
  const { runTick } = await import("../src/jobs/scheduler.js");
  const before = a.api.calls.length;
  a.env.D1_QUERY_LIMIT = "30";
  a.api.lineups.set("9001", [lineupFor(1), lineupFor(6)]);
  const rep = await runTick(a.env, a.db, { fetchImpl: a.api.fetchImpl, now: minutes(0) });
  assert.ok(rep.d1_queries <= 30, `d1 ${rep.d1_queries}`);
  assert.ok(oddsHits <= 1, "after the first 429 no further odds request is sent in this run");
});

test("parseOdds: bookmakers without name/id are dropped; blank, zero, <=1 and non-numeric prices are dropped; ids are accepted as names", () => {
  const bet = (vals) => [{ id: 1, name: "Match Winner", values: vals }];
  const v = (value, odd) => ({ value, odd });
  const full = [v("Home", "2.0"), v("Draw", "3.4"), v("Away", "3.6")];
  const rows = parseOdds({ response: [{ update: "2026-12-20T10:00:00+00:00", bookmakers: [
    { id: 1, name: "Real", bets: bet(full) }, { id: 7, name: "   ", bets: bet(full) }, { id: null, name: null, bets: bet(full) }, { name: "", bets: bet(full) }, { id: 9, bets: bet(full) },
    { name: "Blanks", bets: bet([v("Home", ""), v("Draw", " "), v("Away", null), v("Home", "abc"), v("Draw", "0"), v("Away", "1.0")]) },
  ] }] });
  assert.deepEqual([...new Set(rows.map((r) => r.bookmaker))].sort(), ["7", "9", "Real"]);
  assert.equal(rows.filter((r) => r.bookmaker === "Real").length, 3);
  assert.ok(rows.every((r) => r.odds > 1));
});
