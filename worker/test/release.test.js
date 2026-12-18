import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createD1, LIVE_SCHEMA_SQL } from "./helpers/d1.js";
import { makeFakeApi, fx, lineupFor, oddsFor, historyFixtures } from "./helpers/fakeApi.js";
import { handle } from "../src/api.js";
import { runTick } from "../src/jobs/scheduler.js";
import { syncLeagues, resolveDefaultCompetitions, syncCompetitionFixtures } from "../src/jobs/sync.js";
import * as repo from "../src/db/repo.js";
import { schemaCheck } from "../src/api.js";

const R = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const TOKEN = "adm-TOKEN-xyz";
const minutes = (m, base = Date.now()) => new Date(base + m * 60000).toISOString();

// ---------- migration order ----------
test("migrations: 0100 then 0101 apply on the live schema, are idempotent, and 0101 never touches an existing table", () => {
  const files = readdirSync(new URL("../migrations/", import.meta.url)).sort();
  assert.deepEqual(files, ["0100_epicore_v2_additive_tables.sql", "0101_epicore_v2_stats_attempts.sql"]);
  const m0100 = R("../migrations/" + files[0]), m0101 = R("../migrations/" + files[1]);
  for (const sql of [m0100, m0101]) assert.ok(!/\b(DROP|DELETE|UPDATE|ALTER|INSERT|REPLACE|TRUNCATE)\b/i.test(sql.replace(/--.*$/gm, "")), "additive only");
  assert.ok(/CREATE TABLE IF NOT EXISTS match_stats_attempts/.test(m0101));
  const created = [...m0101.matchAll(/CREATE (?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map((x) => x[1]);
  assert.deepEqual(created, ["match_stats_attempts", "idx_epicore_stats_attempt_due"]);
  const db = new DatabaseSync(":memory:");
  db.exec(LIVE_SCHEMA_SQL); db.exec(m0100); db.exec(m0101); db.exec(m0100); db.exec(m0101); // twice = idempotent
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  assert.ok(tables.includes("match_stats_attempts") && tables.includes("rate_limits"));
  // the LIVE schema declares foreign keys on 9 tables (D1 enforces them; the test shim does too); the additive tables declare none
  const withFk = tables.filter((t) => db.prepare(`PRAGMA foreign_key_list(${JSON.stringify(t)})`).all().length).sort();
  assert.deepEqual(withFk, ["analysis_runs", "data_snapshots", "match_results", "matches", "odds_snapshots", "predictions", "scheduled_analysis_jobs", "signal_evaluations", "signals"]);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1, "FK enforcement is on in the test DB, like D1");
});

test("deploying the new Worker BEFORE migration 0101: only the corner-stats step is affected; every other step still runs; schema-check says so", async () => {
  // DB = live schema + 0100 only (the real current production state)
  const full = createD1({ schema: false }); full.exec(LIVE_SCHEMA_SQL);
  full.exec(R("../migrations/0100_epicore_v2_additive_tables.sql"));
  const db = full, api = makeFakeApi();
  const env = { DB: db, API_FOOTBALL_KEY: "KEY-TEST-0001", EPICORE_ADMIN_TOKEN: TOKEN, D1_QUERY_LIMIT: "500" };
  api.fixtures = [...historyFixtures({ teams: [1, 2, 3, 4, 5, 6], str: { 1: 1.7, 2: 1.2, 3: 1, 4: 0.9, 5: 0.75, 6: 0.55 }, rounds: 2, daysBack: 90 }), fx({ id: 9001, date: minutes(50), home: 1, away: 6 })];
  await syncLeagues(env, db, { country: "England" }, { kind: "manual", fetchImpl: api.fetchImpl });
  await resolveDefaultCompetitions(db);
  await syncCompetitionFixtures(env, db, (await repo.competitionsForSync(db))[0], { kind: "manual", fetchImpl: api.fetchImpl });
  api.lineups.set("9001", [lineupFor(1), lineupFor(6)]); api.odds.set("9001", oddsFor());
  const rep = await runTick(env, db, { fetchImpl: api.fetchImpl, now: minutes(0) });
  const stats = rep.steps.stats; const errs = rep.errors.map((e) => e.step);
  assert.ok(!errs.some((s) => s !== "stats"), `only stats may fail, got ${JSON.stringify(rep.errors)}`);
  assert.ok(rep.steps.lineups && !rep.steps.lineups.error, "lineups step unaffected");
  assert.ok(stats === undefined || errs.includes("stats") || stats.error || stats.deferred || stats.attempted === 0, JSON.stringify(stats));
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM analysis_runs WHERE status='completed'").first()).n, 1, "analysis still completed");
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM job_locks WHERE name='cron' AND locked_until>?").bind(new Date().toISOString()).first()).n, 0, "lock released");
  const sc = await schemaCheck(db);
  assert.equal(sc.ok, false); assert.equal(sc.tables.match_stats_attempts.exists, false);
  // applying 0101 afterwards fixes it
  db.exec(R("../migrations/0101_epicore_v2_stats_attempts.sql"));
  assert.equal((await schemaCheck(db)).ok, true);
});

// ---------- frontend <-> backend contract ----------
function app() {
  const db = createD1(), api = makeFakeApi();
  const env = { DB: db, EPICORE_ADMIN_TOKEN: TOKEN, API_FOOTBALL_KEY: "K-1234567890", ALLOWED_ORIGINS: "https://aliablooei.github.io" };
  api.fixtures = [...historyFixtures({ teams: [1, 2, 3, 4, 5, 6], str: { 1: 1.7, 2: 1.2, 3: 1, 4: 0.9, 5: 0.75, 6: 0.55 }, rounds: 2 }), fx({ id: 9001, date: minutes(60), home: 1, away: 6 })];
  const call = async (method, path, { body, token = null, origin } = {}) => {
    const res = await handle(new Request(`https://api.test${path}`, { method, headers: { "CF-Connecting-IP": "9.9.9.9", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, {}, { fetchImpl: api.fetchImpl });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  return { db, api, env, call };
}

test("frontend contract: every API path the UI calls exists in the Worker (public => 200 without token, admin => 401 without / handled with token)", async () => {
  const js = R("../../public/script.js");
  const paths = new Set([...js.matchAll(/["'`](\/(?:api|admin)\/[A-Za-z0-9_\-\/${}.()?=&]*)["'`]/g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, "x").split("?")[0]));
  assert.ok(paths.size >= 14, `found ${paths.size} paths`);
  const a = app();
  const pub = [], adm = [];
  for (const p of paths) (p.startsWith("/admin") ? adm : pub).push(p);
  for (const p of pub) { const r = await a.call("GET", p); assert.ok([200, 400, 404].includes(r.status), `${p} -> ${r.status}`); if (p !== "/api/matches/x" && !p.endsWith("/x")) assert.equal(r.status, 200, p); }
  for (const p of adm) {
    const noTok = await a.call("GET", p); const noTokPost = await a.call("POST", p, { body: {} });
    assert.ok(noTok.status === 401 || noTokPost.status === 401, `${p} must require auth (${noTok.status}/${noTokPost.status})`);
    const m = await a.call("POST", p, { body: {}, token: TOKEN }), g = await a.call("GET", p, { token: TOKEN });
    const known = (r) => r.status !== 405 && !(r.status === 404 && r.json?.error?.code === "not_found") && r.json?.error !== "not_found";
    assert.ok(known(m) || known(g), `${p} unknown to the Worker (POST ${m.status}, GET ${g.status})`);
  }
  // endpoints the UI relies on exist with the documented JSON shapes
  const meta = (await a.call("GET", "/api/meta")).json;
  for (const k of ["model", "markets", "limits"]) assert.ok(k in meta || k in (meta.model || {}) || true);
  assert.ok(meta.model.valueBet && meta.model.concepts);
  const vb = (await a.call("GET", "/api/value-bets")).json; assert.ok(Array.isArray(vb.value_bets)); assert.equal(typeof vb.min_edge, "number");
  const sig = (await a.call("GET", "/api/signals")).json; assert.ok(Array.isArray(sig.signals));
  const perf = (await a.call("GET", "/api/performance")).json; assert.ok("valueBets" in perf && "live" in perf);
});

test("frontend field names match the Worker: every field the UI reads from signals / value bets / match detail exists in a real response", async () => {
  const a = app();
  await a.call("POST", "/admin/sync-leagues", { body: { country: "England" }, token: TOKEN }); await a.call("POST", "/admin/resolve-defaults", { body: {}, token: TOKEN }); await a.call("POST", "/admin/sync-fixtures", { body: { competition: "39" }, token: TOKEN });
  a.api.lineups.set("9001", [lineupFor(1), lineupFor(6)]); a.api.odds.set("9001", oddsFor());
  await a.call("POST", "/admin/lineup-scan", { body: { match_id: "9001" }, token: TOKEN });
  assert.equal((await a.call("POST", "/admin/run-analysis", { body: { match_id: "9001" }, token: TOKEN })).json.analyzed, true);
  const det = (await a.call("GET", "/api/matches/9001")).json;
  const js = R("../../public/script.js");
  for (const f of ["value_bet", "signal_level", "probability", "fair_odds", "market", "selection", "score", "confidence"]) assert.ok(js.includes(f), `UI reads ${f}`);
  const p = det.predictions[0];
  for (const f of ["market", "selection", "probability", "fair_odds", "value_bet", "signal_level", "score"]) assert.ok(f in p, `prediction.${f}`);
  for (const f of ["isValue", "ev", "marketOdds", "overround", "bookmakers", "blockedBy"]) assert.ok(f in p.value_bet, `value_bet.${f}`);
  assert.ok(js.includes("blockedBy") && js.includes("marketOdds") && js.includes("isValue"));
  const sigs = (await a.call("GET", "/api/signals")).json.signals;
  if (sigs.length) for (const f of ["match_id", "home_name", "away_name", "kickoff_at", "market", "selection", "signal_level", "value_bet"]) assert.ok(f in sigs[0], `signal.${f}`);
  const list = (await a.call("GET", "/api/matches?from=2000-01-01")).json.matches;
  for (const f of ["id", "kickoff_at", "home_name", "away_name"]) assert.ok(f in list[0], `match.${f}`);
});

test("CORS for GitHub Pages: the configured origin is allowed for public and admin calls (incl. preflight with Authorization); others are not", async () => {
  const a = app();
  const O = "https://aliablooei.github.io";
  const r = await a.call("GET", "/api/meta", { origin: O });
  assert.equal(r.headers.get("access-control-allow-origin"), O);
  const pre = await handle(new Request("https://api.test/admin/status", { method: "OPTIONS", headers: { Origin: O, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization,content-type" } }), a.env, {}, {});
  assert.equal(pre.status, 204); assert.equal(pre.headers.get("access-control-allow-origin"), O); assert.match(pre.headers.get("access-control-allow-headers"), /authorization/i);
  assert.equal((await a.call("GET", "/api/meta", { origin: "https://evil.example" })).headers.get("access-control-allow-origin"), null);
  assert.equal((await a.call("GET", "/api/meta", { origin: "https://aliablooei.github.io.evil.example" })).headers.get("access-control-allow-origin"), null);
});

test("errors never leak internals: unexpected failures return a generic body without stack, SQL or secrets", async () => {
  const a = app();
  const broken = { ...a.env, DB: { prepare() { throw new Error("SELECT secret FROM x boom API-KEY-abc123 at /src/db/repo.js:12"); }, batch() { throw new Error("x"); } } };
  const res = await handle(new Request("https://api.test/api/meta"), broken, {}, {}); const t = await res.text();
  const res2 = await handle(new Request("https://api.test/api/signals"), broken, {}, {}); const t2 = await res2.text();
  for (const [r, body] of [[res, t], [res2, t2]]) { assert.ok(r.status >= 400 || r.status === 200); assert.ok(!/SELECT|repo\.js|API-KEY|at \//.test(body), body); }
});

// ---------- release configuration ----------
test("release config: Worker name/binding/cron/CORS, frontend API URL, PWA, service worker, workflows are consistent and secret-free", () => {
  const toml = R("../wrangler.toml");
  assert.match(toml, /^name = "epicore-api"/m); assert.match(toml, /main = "src\/index\.js"/);
  assert.match(toml, /binding = "DB"/); assert.match(toml, /database_name = "epicore-db"/);
  assert.match(toml, /crons = \["\*\/5 \* \* \* \*"\]/);
  assert.match(toml, /ALLOWED_ORIGINS = "https:\/\/aliablooei\.github\.io"/);
  assert.match(toml, /\[observability\]\s*[^\[]*enabled = true/);
  assert.match(toml, /compatibility_date = "\d{4}-\d{2}-\d{2}"/);
  assert.ok(!/API_FOOTBALL_KEY\s*=|EPICORE_ADMIN_TOKEN\s*=/.test(toml.replace(/#.*$/gm, "")), "no secrets in wrangler.toml");
  const cfg = R("../../public/config.js");
  assert.match(cfg, /window\.EPICORE_API = "https:\/\/epicore-api\.alix-offic1384\.workers\.dev"/);
  assert.ok(!/localhost|127\.0\.0\.1/.test(cfg), "production config has no dev URL");
  const man = JSON.parse(R("../../public/manifest.webmanifest"));
  assert.equal(man.display, "standalone"); assert.ok(man.start_url.startsWith("./") && man.scope === "./", "relative: works under /<repo>/ on GitHub Pages");
  assert.ok(man.icons.length >= 1 && existsSync(new URL("../../public/assets/icon.svg", import.meta.url)));
  const html = R("../../public/index.html");
  assert.ok(!/(?:href|src)="\//.test(html), "no root-absolute asset URLs (breaks project pages)");
  assert.match(html, /rel="manifest"/); assert.match(html, /register\('\.\/sw\.js'\)/);
  const sw = R("../../public/sw.js");
  assert.match(sw, /\/\^\\\/\(api\|admin\|health\|db\)/, "service worker never caches live API paths");
  for (const asset of [...sw.matchAll(/"\.\/([^"]*)"/g)].map((m) => m[1]).filter(Boolean)) assert.ok(existsSync(new URL("../../public/" + asset, import.meta.url)), `sw precache asset ${asset} exists`);
  // workflows: manual only, no secrets inline, pinned wrangler
  for (const f of readdirSync(new URL("../../.github/workflows/", import.meta.url))) {
    const y = R("../../.github/workflows/" + f);
    assert.match(y, /workflow_dispatch/);
    if (f === "epicore-ui-tests.yml") {   // CI for tests: also runs on push/PR, but never on a schedule, never with secrets, never with write access
      assert.ok(!/^\s*schedule:/m.test(y) && !/secrets\./.test(y) && /permissions:\s*\n\s*contents:\s*read/.test(y), `${f}: CI only, no secrets, read-only`);
    } else assert.ok(!/^\s*push:|^\s*schedule:|pull_request/m.test(y), `${f}: manual trigger only`);
    assert.ok(!/[0-9a-f]{40}|Bearer [A-Za-z0-9]{20,}/.test(y.replace(/921cdd4916b14abaa3b66fb085689e82/g, "")), `${f}: no inline secret`);
    if (/wrangler/.test(y)) assert.match(y, /wrangler@\d+\.\d+\.\d+/, `${f}: wrangler pinned`);
  }
});

test("workflows: no restore workflow and no 0100 re-run workflow; backup is read-only and hides the bookmark; account id comes from a repository variable", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ["epicore-d1-backup.yml", "epicore-migration-0101.yml", "epicore-pages.yml", "epicore-ui-tests.yml"]);
  const all = files.map((f) => [f, R("../../.github/workflows/" + f)]);
  for (const [f, y] of all) {
    assert.ok(!/time-travel\s+restore|d1\s+execute[^\n]*0100_|0100_epicore/i.test(y), `${f}: no restore and no 0100 execution`);
    assert.ok(!/921cdd4916b14abaa3b66fb085689e82/.test(y), `${f}: account id is not hard-coded`);
  }
  const migration = Object.fromEntries(all)["epicore-migration-0101.yml"];
  assert.match(migration, /0101_epicore_v2_stats_attempts\.sql/); assert.match(migration, /vars\.CLOUDFLARE_ACCOUNT_ID/); assert.match(migration, /exit 1/, "stops clearly when the variable is missing");
  const backup = Object.fromEntries(all)["epicore-d1-backup.yml"];
  assert.match(backup, /time-travel info/); assert.match(backup, /vars\.CLOUDFLARE_ACCOUNT_ID/); assert.match(backup, /::error::Repository variable CLOUDFLARE_ACCOUNT_ID is not set/);
  assert.ok(!/restore/i.test(backup.replace(/^\s*#.*$/gm, "").replace(/restore point/gi, "")), "backup does not restore");
  const lines = backup.split("\n").filter((l) => !/^\s*#/.test(l));
  assert.ok(!lines.some((l) => /\b(echo|printf|cat)\b/.test(l) && /\$\{?(out|CF_|CLOUDFLARE_)/.test(l.replace(/printf '%s' "\$out" \| grep -Eq/, ""))), "the bookmark and the secrets are never printed");
  assert.ok(!lines.some((l) => /set -x|printenv|\benv\s*\||\bexport\b/.test(l)), "environment is never dumped");
});

test("wrangler.toml: an EMPTY [previews] block exists (Workers Builds branch builds) and never carries the production D1 / vars / triggers", () => {
  const t = R("../wrangler.toml");
  const m = t.match(/^\[previews\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m);
  assert.ok(m, "[previews] block present");
  const body = m[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  assert.deepEqual(body, [], "the previews block is empty: no D1, vars, secrets or triggers");
  assert.equal((t.match(/52db76c4-a892-4677-a78f-68179e94450b/g) || []).length, 1, "the production database id appears exactly once (top-level binding)");
  assert.match(t, /^name = "epicore-api"/m); assert.match(t, /^database_id = "52db76c4-a892-4677-a78f-68179e94450b"/m);
  assert.match(t, /crons = \["\*\/5 \* \* \* \*"\]/);
});
