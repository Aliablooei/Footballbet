import { HttpError, safeEqual, nowIso } from "./util.js";

/** Extracts the token from an `Authorization: Bearer <token>` header. */
export function parseBearer(header) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header || "").trim());
  return m ? m[1].trim() : "";
}

const WINDOW_MIN = 15;
const MAX_FAILS = 10;

function clientKey(request) {
  return "admin-auth:" + (request.headers.get("CF-Connecting-IP") || "unknown");
}

/**
 * Verifies the admin token. Failed attempts are rate-limited per client IP in D1.
 * Throws HttpError(401|429|503). Never reveals whether the token is configured wrongly vs. missing.
 */
export async function requireAdmin(request, env, db) {
  if (!env.EPICORE_ADMIN_TOKEN) throw new HttpError(503, "admin_not_configured", "Admin token secret is not configured on the Worker");
  const key = clientKey(request);
  const t = nowIso();
  const cutoff = new Date(Date.now() - WINDOW_MIN * 60000).toISOString();
  const row = await db.prepare("SELECT window_start,count FROM rate_limits WHERE key=?").bind(key).first();
  if (row && row.window_start > cutoff && row.count >= MAX_FAILS) throw new HttpError(429, "too_many_attempts", "Too many failed attempts; try again later");
  const token = parseBearer(request.headers.get("Authorization"));
  if (token && safeEqual(token, env.EPICORE_ADMIN_TOKEN)) {
    if (row) await db.prepare("DELETE FROM rate_limits WHERE key=?").bind(key).run();
    return true;
  }
  if (!row || row.window_start <= cutoff) {
    await db.prepare("INSERT INTO rate_limits(key,window_start,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start,count=1").bind(key, t).run();
  } else {
    await db.prepare("UPDATE rate_limits SET count=count+1 WHERE key=?").bind(key).run();
  }
  throw new HttpError(401, "unauthorized", "Invalid or missing admin token");
}
