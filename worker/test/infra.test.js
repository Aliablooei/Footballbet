import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createD1 } from "./helpers/d1.js";
import { makeFakeApi } from "./helpers/fakeApi.js";
import { reserveQuota, quotaStatus, LIMITS, taskHasBudget, TASK_BUDGET } from "../src/lib/quota.js";
import { parseBearer, requireAdmin } from "../src/lib/auth.js";
import { providerGet } from "../src/lib/provider.js";
import { safeEqual, redact, HttpError } from "../src/lib/util.js";
import { additiveMigrationSql, EXISTING, ADDITIVE } from "../schema/expected-schema.js";
import { createD1 as mk, testSchemaSql, LIVE_SCHEMA_SQL } from "./helpers/d1.js";
import { parseOdds, parseLineups, parseStatistics } from "../src/lib/parsers.js";
import { withQueryBudget } from "../src/lib/budget.js";
import { oddsFor, lineupFor } from "./helpers/fakeApi.js";

test("quota: hard caps 80 auto / 90 total, atomic under 300 concurrent reservations", async () => {
  const db = createD1();
  const res = await Promise.all(Array.from({ length: 300 }, () => reserveQuota(db, { kind: "auto" })));
  assert.equal(res.filter(Boolean).length, 80);
  const s = await quotaStatus(db);
  assert.equal(s.auto_used, 80); assert.equal(s.total_used, 80); assert.equal(s.auto_remaining, 0);
  const man = await Promise.all(Array.from({ length: 30 }, () => reserveQuota(db, { kind: "manual" })));
  assert.equal(man.filter(Boolean).length, 10, "manual may only use the 10 requests between 80 and 90");
  const s2 = await quotaStatus(db);
  assert.equal(s2.total_used, 90); assert.equal(s2.manual_used, 10);
  assert.equal(await reserveQuota(db, { kind: "auto" }), false);
  assert.equal(await reserveQuota(db, { kind: "manual" }), false);
});

test("quota: manual requests reduce what automatic jobs may still use (total cap 90)", async () => {
  const db = createD1();
  for (let i = 0; i < 20; i++) assert.ok(await reserveQuota(db, { kind: "manual" }));
  const auto = (await Promise.all(Array.from({ length: 100 }, () => reserveQuota(db, { kind: "auto" })))).filter(Boolean).length;
  assert.equal(auto, 70);
  assert.equal((await quotaStatus(db)).total_used, 90);
});

test("quota: a new UTC day starts from zero; per-task soft budget enforced", async () => {
  const db = createD1();
  for (let i = 0; i < 80; i++) await reserveQuota(db, { kind: "auto", day: "2026-01-01" });
  assert.equal(await reserveQuota(db, { kind: "auto", day: "2026-01-01" }), false);
  assert.equal(await reserveQuota(db, { kind: "auto", day: "2026-01-02" }), true);
  for (let i = 0; i < TASK_BUDGET.stats; i++) await reserveQuota(db, { kind: "auto", task: "stats" });
  assert.equal(await taskHasBudget(db, "stats"), false);
  assert.equal(await taskHasBudget(db, "lineups"), true);
  assert.equal(Object.values(TASK_BUDGET).reduce((a, b) => a + b), LIMITS.auto, "soft budgets add up to the automatic cap");
});

const req = (token, ip = "1.1.1.1") => new Request("https://x/admin/status", { headers: { ...(token ? { Authorization: token } : {}), "CF-Connecting-IP": ip } });

test("auth: Bearer parsing handles the real header format (regression: old regex used \\\\s and never stripped 'Bearer ')", () => {
  assert.equal(parseBearer("Bearer abc123"), "abc123");
  assert.equal(parseBearer("bearer   abc123 "), "abc123");
  assert.equal(parseBearer("Basic abc"), "");
  assert.equal(parseBearer(""), "");
  assert.equal(parseBearer(null), "");
  assert.equal(safeEqual("abc", "abc"), true); assert.equal(safeEqual("abc", "abd"), false); assert.equal(safeEqual("abc", "abcd"), false);
});

test("auth: valid token passes; wrong/missing -> 401; secrets never echoed; lockout after 10 failures; success resets", async () => {
  const db = createD1(), env = { EPICORE_ADMIN_TOKEN: "s3cret-token" };
  assert.equal(await requireAdmin(req("Bearer s3cret-token"), env, db), true);
  await assert.rejects(requireAdmin(req(), env, db), (e) => e.status === 401 && !JSON.stringify(e).includes("s3cret"));
  await assert.rejects(requireAdmin(req("Bearer nope"), env, db), (e) => e.status === 401);
  for (let i = 0; i < 10; i++) await requireAdmin(req("Bearer bad", "9.9.9.9"), env, db).catch(() => {});
  await assert.rejects(requireAdmin(req("Bearer s3cret-token", "9.9.9.9"), env, db), (e) => e.status === 429, "locked out even with the right token");
  assert.equal(await requireAdmin(req("Bearer s3cret-token", "8.8.8.8"), env, db), true, "other clients unaffected");
  await assert.rejects(requireAdmin(req("Bearer x"), {}, db), (e) => e.status === 503);
});

test("provider: cache hit costs no quota; errors in 200-body are failures and are not cached; key sent but never logged", async () => {
  const db = createD1(), api = makeFakeApi({ fixtures: [] });
  const env = { API_FOOTBALL_KEY: "KEY-123456" };
  const a = await providerGet(env, db, "/leagues", { country: "England" }, { ttlSec: 600, fetchImpl: api.fetchImpl });
  const b = await providerGet(env, db, "/leagues", { country: "England" }, { ttlSec: 600, fetchImpl: api.fetchImpl });
  assert.equal(a.cache, "MISS"); assert.equal(b.cache, "HIT");
  assert.equal(api.calls.length, 1);
  assert.equal((await quotaStatus(db)).total_used, 1);
  api.failNext = { token: "Error/Missing application key" };
  await assert.rejects(providerGet(env, db, "/fixtures/lineups", { fixture: 1 }, { fetchImpl: api.fetchImpl }), (e) => e.code === "provider_error");
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM api_cache WHERE endpoint='/fixtures/lineups'").first()).n, 0);
  assert.ok(api.keys.has("KEY-123456"), "key is sent to the provider");
  const logs = JSON.stringify((await db.prepare("SELECT * FROM api_usage_logs").all()).results);
  assert.ok(!logs.includes("KEY-123456"));
  assert.ok(logs.includes("HIT") && logs.includes("MISS") && logs.includes("ERROR"));
});

test("provider: exhausted quota blocks the network call itself", async () => {
  const db = createD1(), api = makeFakeApi();
  for (let i = 0; i < 90; i++) await reserveQuota(db, { kind: "manual" });
  await assert.rejects(providerGet({ API_FOOTBALL_KEY: "k" }, db, "/leagues", {}, { fetchImpl: api.fetchImpl }), (e) => e.code === "quota_exhausted");
  assert.equal(api.calls.length, 0);
  await assert.rejects(providerGet({}, db, "/leagues", {}, { fetchImpl: api.fetchImpl }), (e) => e.code === "provider_not_configured");
});

test("provider: network failure is reported without leaking the key", async () => {
  const db = createD1();
  const fetchImpl = async () => { throw new Error("boom KEY-ABCD1234 unreachable"); };
  await assert.rejects(providerGet({ API_FOOTBALL_KEY: "KEY-ABCD1234" }, db, "/leagues", {}, { fetchImpl }), (e) => e.code === "provider_unreachable" && !e.message.includes("KEY-ABCD1234"));
  assert.equal(redact("tok KEY-ABCD1234", { API_FOOTBALL_KEY: "KEY-ABCD1234" }), "tok [redacted]");
});

test("schema: committed migration equals generator output, is purely additive, and runs on a DB that already has the existing tables", async () => {
  const committed = readFileSync(new URL("../migrations/0100_epicore_v2_additive_tables.sql", import.meta.url), "utf8");
  assert.equal(committed, additiveMigrationSql());
  assert.ok(!/\b(DROP|ALTER|DELETE|UPDATE|INSERT)\b/i.test(committed), "no destructive or data statements");
  assert.ok(/CREATE TABLE IF NOT EXISTS/.test(committed));
  const db = createD1({ schema: false });
  db.exec(testSchemaSql({ includeAdditive: false }));
  db.exec("INSERT INTO teams(id,provider,provider_id,name) VALUES('t1','api-football','1','A'),('t2','api-football','2','B')");
  db.exec("INSERT INTO matches(id,provider,provider_fixture_id,home_team_id,away_team_id,kickoff_at,status) VALUES('keep-me','api-football','1','t1','t2','2026-12-20T10:00:00.000Z','NS')");
  db.exec(committed); db.exec(committed); // idempotent
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM matches").first()).n, 1, "existing data untouched");
  for (const t of Object.keys(ADDITIVE)) assert.ok(await db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).all(), t);
  for (const t of Object.keys(EXISTING)) assert.ok(await db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).all(), t);
});

test("legacy migrations are quarantined and not in the migrations dir", () => {
  const { readdirSync } = require_fs();
  assert.deepEqual(readdirSync(new URL("../migrations/", import.meta.url)), ["0100_epicore_v2_additive_tables.sql"]);
});
import * as fs from "node:fs";
function require_fs() { return fs; }

test("parsers: odds normalisation (markets, lines, ignores unknown/.0 lines), lineups confirmation rule, statistics", () => {
  const rows = parseOdds({ response: oddsFor() });
  assert.ok(rows.some((r) => r.market === "1X2" && r.selection === "HOME" && r.odds === 1.5 && r.bookmaker === "BookA"));
  assert.ok(rows.some((r) => r.market === "TOTAL_GOALS" && r.selection === "OVER_2.5"));
  assert.ok(!rows.some((r) => r.selection === "OVER_4.5"), "lines outside the supported set are dropped");
  assert.ok(rows.some((r) => r.market === "BTTS" && r.selection === "NO"));
  assert.equal(parseOdds({ response: [{ bookmakers: [{ name: "X", bets: [{ id: 5, name: "Goals Over/Under", values: [{ value: "Over 2", odd: "2.0" }] }] }] }] }).length, 0, "integer lines (push) rejected");
  assert.equal(parseLineups({ response: [lineupFor(1), lineupFor(2)] }).confirmed, true);
  assert.equal(parseLineups({ response: [lineupFor(1)] }).confirmed, false, "only one team => not confirmed");
  const partial = lineupFor(2); partial.startXI.pop();
  assert.equal(parseLineups({ response: [lineupFor(1), partial] }).confirmed, false, "10 starters => not confirmed");
  assert.equal(parseLineups({ response: [] }).confirmed, false);
  assert.deepEqual(parseStatistics({ response: [{ team: { id: 1 }, statistics: [{ type: "Corner Kicks", value: 7 }] }, { team: { id: 2 }, statistics: [{ type: "Corner Kicks", value: null }] }] }), [{ teamProviderId: "1", corners: 7 }, { teamProviderId: "2", corners: null }]);
});

test("query budget wrapper counts statements and exposes remaining", async () => {
  const raw = createD1(); const db = withQueryBudget(raw, 5);
  await db.prepare("SELECT 1").first(); await db.prepare("SELECT 2").all();
  await db.batch([db.prepare("SELECT 3"), db.prepare("SELECT 4")]);
  assert.equal(db.used(), 4); assert.equal(db.remaining(), 1);
});


test("live schema: columns of EXISTING equal the verbatim live DDL; immutability triggers and CHECKs are real", async () => {
  const db = createD1({ schema: false }); db.exec(LIVE_SCHEMA_SQL);
  for (const [name, cols] of Object.entries(EXISTING)) {
    const live = (await db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all()).results.map((r) => r.name).sort();
    assert.deepEqual(cols.map((c) => c.split(/\s+/)[0]).sort(), live, name);
  }
  db.exec("INSERT INTO teams(id,provider,provider_id,name) VALUES('a','x','1','A'),('b','x','2','B')");
  db.exec("INSERT INTO matches(id,provider,provider_fixture_id,home_team_id,away_team_id,kickoff_at) VALUES('m','x','1','a','b','2026-12-20T10:00:00Z')");
  db.exec("INSERT INTO analysis_runs(id,match_id,analysis_type,status) VALUES('r','m','final','completed')");
  db.exec("INSERT INTO predictions(id,analysis_run_id,market,selection,probability,confidence,fair_odds) VALUES('p','r','1X2','HOME',0.6,61.5,1.67)");
  assert.throws(() => db.exec("UPDATE predictions SET probability=0.7 WHERE id='p'"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM predictions WHERE id='p'"), /immutable/);
  assert.throws(() => db.exec("INSERT INTO predictions(id,analysis_run_id,market,selection,probability,fair_odds) VALUES('q','r','1X2','AWAY',0.4,1)"), /CHECK/);
  assert.throws(() => db.exec("INSERT INTO scheduled_analysis_jobs(id,match_id,analysis_type,scheduled_at,status,idempotency_key) VALUES('j','m','lineup_check','t','done','k')"), /CHECK/);
});


test("provider failure diagnostics: rate-limit details are returned, allow-listed and redacted; key never leaks; the call is still counted once", async () => {
  const db = createD1();
  const env = { API_FOOTBALL_KEY: "KEY-123456" };
  const fetchImpl = async (_url, init) => new Response(JSON.stringify({ errors: { rateLimit: "Too many requests. Used KEY-123456", other: "x".repeat(900) }, results: 0, response: [] }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "30", "x-ratelimit-remaining": "0", "set-cookie": "secret=1", authorization: "nope" } });
  await assert.rejects(providerGet(env, db, "/leagues", { country: "England" }, { fetchImpl }), (e) => {
    assert.equal(e.code, "provider_error");
    const p = e.extra.provider;
    assert.equal(p.http_status, 429);
    assert.equal(p.headers["retry-after"], "30");
    assert.equal(p.headers["set-cookie"], undefined);
    assert.ok(p.errors.rateLimit.includes("Too many requests") && !JSON.stringify(e.extra).includes("KEY-123456"));
    assert.ok(p.errors.other.length <= 200);
    return true;
  });
  assert.equal((await quotaStatus(db)).total_used, 1);
});
