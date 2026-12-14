// Local test harness: serves ../public and mounts the REAL Worker request handler on a D1 shim seeded with synthetic data.
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createD1 } from "../helpers/d1.js";
import { makeFakeApi, fx, lineupFor, oddsFor, historyFixtures } from "../helpers/fakeApi.js";
import { handle } from "../../src/api.js";
import * as repo from "../../src/db/repo.js";
import { syncLeagues, resolveDefaultCompetitions, syncCompetitionFixtures } from "../../src/jobs/sync.js";
import { analyzeOne } from "../../src/jobs/analysis.js";
import { newId } from "../../src/lib/util.js";

const PUBLIC = join(fileURLToPath(new URL(".", import.meta.url)), "../../../public");
export const TOKEN = "ui-test-admin-token";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const minutes = (m) => new Date(Date.now() + m * 60000).toISOString();

export async function seed() {
  const db = createD1(), api = makeFakeApi();
  const env = { DB: db, API_FOOTBALL_KEY: "KEY-UI-TEST", EPICORE_ADMIN_TOKEN: TOKEN, ALLOWED_ORIGINS: "" };
  api.fixtures = [...historyFixtures({ teams: [1, 2, 3, 4, 5, 6], str: { 1: 1.7, 2: 1.2, 3: 1, 4: 0.9, 5: 0.75, 6: 0.55 }, rounds: 2 }),
    fx({ id: 9001, date: minutes(70), home: 1, away: 6 }), fx({ id: 9002, date: minutes(180), home: 2, away: 5 }), fx({ id: 9003, date: minutes(26 * 60), home: 3, away: 4 })];
  await syncLeagues(env, db, { country: "England" }, { kind: "manual", fetchImpl: api.fetchImpl });
  await resolveDefaultCompetitions(db);
  await syncCompetitionFixtures(env, db, (await repo.competitionsForSync(db))[0], { kind: "manual", fetchImpl: api.fetchImpl });
  // fitted calibration (synthetic) so the pipeline can legitimately reach signal territory
  for (const g of ["1X2", "TOTAL_GOALS", "BTTS"]) await db.prepare("INSERT INTO model_calibrations(id,model_version_id,market_group,temperature,n_samples,ece_after,is_active,fitted_at) VALUES(?,?,?,?,?,?,1,?)").bind(newId("cal"), "epicore-poisson-1.0.0", g, 1.0, 3000, 0.01, new Date().toISOString()).run();
  api.odds.set("9001", oddsFor());
  for (const id of ["9001", "9002"]) { const m = await repo.getMatch(db, id); await repo.confirmLineups(db, m.id, null, { teams: [{ teamProviderId: "1", formation: "4-3-3", startXI: Array(11).fill({}), substitutes: 7 }, { teamProviderId: "6", formation: "4-4-2", startXI: Array(11).fill({}), substitutes: 7 }] }); await analyzeOne(env, db, id, { fetchImpl: api.fetchImpl }); }
  await db.prepare("UPDATE teams SET name=? WHERE provider_id='3'").bind('<img src=x onerror="window.__xss=1">Team X').run();
  return { db, api, env };
}

export async function start() {
  const { db, api, env } = await seed();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (/^\/(api|admin|health)(\/|$)/.test(u.pathname)) {
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await handle(new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body }), env, {}, { fetchImpl: api.fetchImpl });
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); return;
    }
    if (u.pathname === "/config.js") { res.writeHead(200, { "content-type": "text/javascript" }); res.end('window.EPICORE_API = location.origin;'); return; }
    let p = normalize(u.pathname).replace(/^(\.\.[/\\])+/, ""); if (p.endsWith("/")) p += "index.html";
    const f = join(PUBLIC, p);
    if (!f.startsWith(PUBLIC) || !existsSync(f)) { res.writeHead(404); res.end("nf"); return; }
    res.writeHead(200, { "content-type": TYPES[extname(f)] || "application/octet-stream" }); res.end(readFileSync(f));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, db, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}
