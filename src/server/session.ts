// The player session (name claims, owner ruling 2026-12-02): the server issues each browser a
// player id in a signed, HttpOnly cookie, so the claim route and the WebSocket hello know who is
// asking from something the server made, never from an id a request carries. The cookie is
// `v1.<player id>.<expiry, unix s>.<HMAC-SHA256, base64url>`, the MAC over the version, the purpose
// ("player-session"), the id and the expiry, so a value expires on the server's clock whatever the
// browser keeps, and a MAC made for anything else never verifies. Every page load refreshes it
// (POST /api/session), so a player who keeps coming back keeps their session. The signing key is made once, at random, and kept in
// the database (`server_secrets`), so sessions survive a redeploy and there is no new env secret.
// `bun run reset` keeps the key (it deletes players, not the server's own data).
//
// POST /api/session: a request with a valid session cookie gets the same player back (and the
// cookie again, refreshed). Without one, the page may offer the id it kept from before sessions
// (`{ legacy }`, player.ts) so a returning player keeps their best and team: it is adopted only when
// no name claim allows it, since every claim's ids came through a session and must keep needing
// one. Anything else gets a new random id. The answer is `{ player }`.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import { isClaimPlayer } from "./db";
import { SESSION_PATH } from "../shared/claim";

export const SESSION_COOKIE = "bs_session";
export { SESSION_PATH };
/** A browser keeps its session this long, s (400 days, the most browsers allow). */
export const SESSION_MAX_AGE_S = 400 * 24 * 60 * 60;
const PLAYER_ID = /^[0-9a-f]{32}$/;
const KEY_NAME = "session_hmac";
const VERSION = "v1";
const PURPOSE = "player-session";
/** The fixed encoding: version, 32-hex id, whole seconds, a 43-character base64url SHA-256 MAC. */
const SESSION_VALUE = /^v1\.([0-9a-f]{32})\.([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

/** The session signing key: read from the database, or made and stored on first use. */
export function sessionKey(db: Database): Buffer {
  db.query("INSERT OR IGNORE INTO server_secrets (name, value) VALUES (?, ?)").run(KEY_NAME, randomBytes(32).toString("hex"));
  const row = db.query("SELECT value FROM server_secrets WHERE name = ?").get(KEY_NAME) as { value: string };
  return Buffer.from(row.value, "hex");
}

const mac = (key: Buffer, playerId: string, expires: number) =>
  createHmac("sha256", key).update(`${VERSION}|${PURPOSE}|${playerId}|${expires}`).digest("base64url");

/** The cookie value for a player id, expiring SESSION_MAX_AGE_S after `nowMs`. */
export function signSession(key: Buffer, playerId: string, nowMs: number): string {
  const expires = Math.floor(nowMs / 1000) + SESSION_MAX_AGE_S;
  return `${VERSION}.${playerId}.${expires}.${mac(key, playerId, expires)}`;
}

/** The player id a cookie value proves at `nowMs`, or null for anything expired, forged, malformed or absent. */
export function verifySession(key: Buffer, value: string | undefined | null, nowMs: number): string | null {
  const m = value ? SESSION_VALUE.exec(value) : null;
  if (!m) return null;
  const [, id, exp, given] = m as unknown as [string, string, string, string];
  const expires = Number(exp);
  if (!(expires * 1000 > nowMs)) return null;
  // Compared in constant time, after the fixed encoding has been checked (both are 43 characters).
  return timingSafeEqual(Buffer.from(given), Buffer.from(mac(key, id, expires))) ? id : null;
}

/** The session's player id from a Cookie header at `nowMs`, or null. */
export function sessionFromCookies(key: Buffer, cookieHeader: string | null | undefined, nowMs: number): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const id = verifySession(key, part.slice(eq + 1).trim(), nowMs);
    if (id) return id;
  }
  return null;
}

/** The session's player id for a request at `nowMs`, or null. */
export function requestSession(key: Buffer, c: Context, nowMs: number): string | null {
  return sessionFromCookies(key, c.req.header("cookie"), nowMs);
}

function newPlayerId(): string {
  return randomBytes(16).toString("hex");
}

/** Mounts POST /api/session. Call before servePages, whose fallback would answer the game page. */
export function mountSessionRoutes(app: Hono, db: Database, key: Buffer, now: () => number): void {
  app.post(SESSION_PATH, async (c) => {
    let player = requestSession(key, c, now());
    if (player === null) {
      let legacy: unknown = null;
      try {
        legacy = ((await c.req.json()) as { legacy?: unknown } | null)?.legacy ?? null;
      } catch {
        legacy = null;
      }
      player = typeof legacy === "string" && PLAYER_ID.test(legacy) && !isClaimPlayer(db, legacy) ? legacy : newPlayerId();
    }
    // Secure on https (Railway's edge says so in X-Forwarded-Proto); plain http is local play.
    const https = new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https";
    const attrs = [`Path=/`, `Max-Age=${SESSION_MAX_AGE_S}`, "HttpOnly", "SameSite=Strict", ...(https ? ["Secure"] : [])];
    c.header("set-cookie", `${SESSION_COOKIE}=${signSession(key, player, now())}; ${attrs.join("; ")}`);
    c.header("cache-control", "no-store");
    return c.json({ player });
  });
}
