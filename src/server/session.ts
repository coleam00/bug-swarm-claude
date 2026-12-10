// Signed player sessions (bug coins, owner exception 12/10/2026). Coins are spent only through a
// session the server signed, never by a player id a request names, so nobody can spend someone
// else's coins by knowing or guessing their id.
//
// The session is an HttpOnly, SameSite=Strict cookie holding `v1.<player id>.<HMAC-SHA256>`, signed
// with a random secret the server makes once and keeps in the database (so it survives redeploys
// and `bun run reset`, and ADMIN_TOKEN stays the one configured secret). Issuing one:
// - a valid cookie: that player, unchanged;
// - else the browser's existing player id (`player.ts`, made before sessions existed), when no
//   session was ever issued for it: the first browser to claim an id owns it. Ids are 128 random
//   bits the server never sends to anyone else, so only the browser that made one can claim it;
// - else a fresh id the server makes. The browser adopts whatever id comes back.
// Every issued id is recorded as claimed, so no second browser can take it. Claiming proves only
// knowing the id, so coins count from the claim on (db.ts coinBalance): whoever claims an id first
// starts at 0, and nothing earned before is there to take.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createLimiter } from "./admin";
import { coinBalance, isCosmetic, playerUnlocks, unlockCosmetic } from "./db";

export const SESSION_COOKIE = "bugswarm_session";
/** The browser's player id format (player.ts newId): 16 random bytes in hex. */
export const PLAYER_ID_FORMAT = /^[0-9a-f]{32}$/;
/** Sessions issued per client per window (a page load with a valid cookie does not count). */
export const SESSIONS_PER_WINDOW = 20;
export const SESSION_WINDOW_MS = 60_000;
/** About 400 days, the longest a browser keeps a cookie. */
const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
const VERSION = "v1";
/** A MAC exactly as digest("base64url") writes a SHA-256: 43 characters, no padding. */
const MAC_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/** The signing secret: made once, stored, then read. Safe when two processes open the file at once. */
export function sessionSecret(db: Database): Buffer {
  db.query("INSERT OR IGNORE INTO secrets (name, value) VALUES ('session', ?)").run(randomBytes(32));
  const row = db.query("SELECT value FROM secrets WHERE name = 'session'").get() as { value: Uint8Array };
  return Buffer.from(row.value);
}

const mac = (secret: Buffer, playerId: string): string =>
  createHmac("sha256", secret).update(`${VERSION}.${playerId}`).digest("base64url");

export function signSession(secret: Buffer, playerId: string): string {
  return `${VERSION}.${playerId}.${mac(secret, playerId)}`;
}

/**
 * The player id a session token was signed for, or null for anything forged, altered or malformed.
 * The MAC is compared as the canonical text signSession wrote, never decoded first, so another
 * encoding of the same bytes (padding, a different last character, standard Base64) is refused.
 */
export function verifySession(secret: Buffer, token: string | undefined): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [version, playerId, got] = parts as [string, string, string];
  if (version !== VERSION || !PLAYER_ID_FORMAT.test(playerId) || !MAC_FORMAT.test(got)) return null;
  const want = Buffer.from(mac(secret, playerId), "ascii");
  return timingSafeEqual(Buffer.from(got, "ascii"), want) ? playerId : null;
}

/** Records a session as issued for an id. False when one already was (the id is someone's). */
export function claimPlayer(db: Database, playerId: string, at: Date): boolean {
  return db.query("INSERT OR IGNORE INTO player_claims (player_id, at) VALUES (?, ?)").run(playerId, at.toISOString()).changes === 1;
}

const newPlayerId = (): string => randomBytes(16).toString("hex");

export type SessionOptions = { now: () => number; clientKey: (c: Context) => string };

/**
 * POST /api/session, and the coin routes that act only for the session's player:
 * GET /api/me/coins and POST /api/me/unlock ({"item":"hat"}).
 */
export function mountSessionRoutes(app: Hono, db: Database, opts: SessionOptions): void {
  const secret = sessionSecret(db);
  const limiter = createLimiter({ max: SESSIONS_PER_WINDOW, windowMs: SESSION_WINDOW_MS, now: opts.now });
  const sessionOf = (c: Context): string | null => verifySession(secret, getCookie(c, SESSION_COOKIE));
  const issue = (c: Context, playerId: string) => {
    const https = new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https";
    setCookie(c, SESSION_COOKIE, signSession(secret, playerId), {
      httpOnly: true,
      sameSite: "Strict",
      secure: https,
      path: "/api",
      maxAge: COOKIE_MAX_AGE_S,
    });
    return c.json({ player: playerId });
  };

  app.post("/api/session", async (c) => {
    const current = sessionOf(c);
    if (current !== null) return issue(c, current);
    if (!limiter.hit(opts.clientKey(c))) return c.json({ error: "too many requests" }, 429);
    let asked: unknown;
    try {
      asked = ((await c.req.json()) as { player?: unknown } | null)?.player;
    } catch {
      asked = undefined;
    }
    const at = new Date(opts.now());
    if (typeof asked === "string" && PLAYER_ID_FORMAT.test(asked) && claimPlayer(db, asked, at)) return issue(c, asked);
    let id = newPlayerId();
    while (!claimPlayer(db, id, at)) id = newPlayerId();
    return issue(c, id);
  });

  app.get("/api/me/coins", (c) => {
    const id = sessionOf(c);
    if (id === null) return c.json({ error: "no session" }, 401);
    return c.json({ coins: coinBalance(db, id), unlocks: playerUnlocks(db, id) });
  });

  // 200 with the new balance, 402 when short of coins, 409 when already owned. JSON only, on top of
  // the SameSite cookie, so a form on another site can't post it.
  app.post("/api/me/unlock", async (c) => {
    const id = sessionOf(c);
    if (id === null) return c.json({ error: "no session" }, 401);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return c.json({ error: "json only" }, 415);
    }
    let item: unknown;
    try {
      item = ((await c.req.json()) as { item?: unknown } | null)?.item;
    } catch {
      return c.json({ error: "bad body" }, 400);
    }
    if (!isCosmetic(item)) return c.json({ error: "unknown item" }, 400);
    const r = unlockCosmetic(db, id, item, new Date(opts.now()));
    if (r.ok) return c.json({ coins: r.coins, unlocks: r.unlocks });
    const owned = r.reason === "owned";
    return c.json({ error: owned ? "already unlocked" : "not enough coins", coins: r.coins, unlocks: r.unlocks }, owned ? 409 : 402);
  });
}
