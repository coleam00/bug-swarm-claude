import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { findPlayer, hiddenKeys, isUnlockItem, playerBest, playerWallet, unlockItem, type UnlockItem, rankOf, ranking, teamTotals, topFor, topOf, type RankEntry, type TopRow } from "./db";
import { ASSET_PATHS, asset } from "./art";
import { isShownName, type Team } from "./rules";
import { clientKey, mountAdminRoutes } from "./admin";
import { bearer, sessionsFor, type Sessions } from "./session";
import type { LiveArenas } from "./arena/rooms";

/** Hundreds of clients polling the top 10 and their rank cost one ranking query a second. */
export const TOP_CACHE_MS = 1000;
/** Team totals are cached the same way. */
export const TEAMS_CACHE_MS = TOP_CACHE_MS;
export const MAX_BODY_BYTES = 2048;
/** Browsers and link-preview crawlers keep the icons and the preview for a day. */
export const ASSET_MAX_AGE_S = 86400;
const PLAYER_ID = /^[A-Za-z0-9-]{8,64}$/;

export type AppOptions = {
  /** The server's clock, in ms. Tests inject one. */
  now?: () => number;
  /** The open arenas and the people in them, read live for the board (serve.ts passes Rooms.live). Defaults to none. */
  live?: () => LiveArenas;
  /** The owner's admin token (admin.ts adminTokenFrom); null or absent keeps /api/admin/* off (404). */
  adminToken?: string | null;
  /** The admin rate limit's key for a request. Defaults to the proxy headers, with no peer address. */
  clientKey?: (c: Context) => string;
  /** The player credentials (session.ts). Defaults to the database's own key. */
  sessions?: Sessions;
  /** Told after a player unlocks an item, so their arena shows it (serve.ts passes Rooms.unlocked). Defaults to nothing. */
  onUnlock?: (playerId: string, item: UnlockItem) => void;
};

// The API: reads only, but for a new player's credential (POST /api/session), spending the caller's bug coins (POST /api/me/unlock) and the owner's token-gated /api/admin/* (admin.ts). Arena lives are saved by the server itself (arena/lives.ts), so the top 10,
// best, team totals and the board read what it saved. /health answers once the app can serve.
// The icons and the link preview sit at the root, where browsers and crawlers look for them.
export function createApp(db: Database, opts: AppOptions = {}): Hono {
  const now = opts.now ?? Date.now;
  const live = opts.live ?? (() => ({ playing: 0, arenas: [] }));
  const sessions = opts.sessions ?? sessionsFor(db);
  const onUnlock = opts.onUnlock ?? (() => {});
  let rankCache: { at: number; entries: RankEntry[]; top: TopRow[]; hidden: Set<string> } | null = null;
  let teamsCache: { at: number; teams: Record<Team, number> } | null = null;

  const app = new Hono();
  app.get("/health", (c) => c.text("ok"));
  // The icons and the link preview, drawn in code (art.ts) on first request. Registered before
  // main.ts's static files and page fallback, so these paths never fall through to the page.
  for (const path of ASSET_PATHS) {
    app.get(path, () => {
      const { type, body } = asset(path);
      return new Response(body, { headers: { "content-type": type, "cache-control": `public, max-age=${ASSET_MAX_AGE_S}` } });
    });
  }
  app.use("/api/*", bodyLimit({ maxSize: MAX_BODY_BYTES }));
  // The owner's stats, hide and reset (#110), off unless a token is set. Never linked from the game.
  mountAdminRoutes(app, db, {
    token: opts.adminToken ?? null,
    now,
    clientKey: opts.clientKey ?? ((c) => clientKey((name) => c.req.header(name), () => undefined)),
  });

  // One ranking a second feeds the top 10, the board and every player's rank, so they agree.
  const cachedRanking = () => {
    const t = now();
    if (!rankCache || t - rankCache.at >= TOP_CACHE_MS) {
      const entries = ranking(db);
      rankCache = { at: t, entries, top: topOf(entries), hidden: hiddenKeys(db) };
    }
    return rankCache;
  };
  const cachedTop = (): TopRow[] => cachedRanking().top;
  const cachedTeams = (): Record<Team, number> => {
    const t = now();
    if (!teamsCache || t - teamsCache.at >= TEAMS_CACHE_MS) teamsCache = { at: t, teams: teamTotals(db) };
    return teamsCache.teams;
  };

  // With ?player=<id>, also where that player stands (`me`, db.ts rankOf). Their best is read
  // fresh and ranked against the 1 s snapshot, and their own row in the top 10 is placed by it
  // (db.ts topFor), so the life that just ended is on their top 10, marked by `row`, at once (#105).
  // The other rows follow the snapshot. No extra ranking query. No other player's id is ever sent back.
  app.get("/api/top", (c) => {
    const { entries, top, hidden } = cachedRanking();
    const id = c.req.query("player");
    if (id === undefined || !PLAYER_ID.test(id)) return c.json({ top });
    const p = findPlayer(db, id);
    // As the ranking's filters compare: lower(name) against the stored keys, and the word lists.
    const isHidden = p !== null && (hidden.has(p.name.toLowerCase()) || !isShownName(p.name));
    const best = playerBest(db, id);
    const name = p?.name ?? null;
    return c.json(topFor(entries, id, name ?? "", best, rankOf(entries, id, name, best, isHidden)));
  });
  app.get("/api/teams", (c) => c.json({ teams: cachedTeams() }));
  // The stream board: the top 10 and the team totals in one read, from the same two caches,
  // so the board moves from one snapshot to the next and costs no extra query. Plus the people
  // playing now and the open arenas, read live from the rooms on every request (no database,
  // no cache: a walk over the open arenas; bots never count).
  app.get("/api/board", (c) => c.json({ top: cachedTop(), teams: cachedTeams(), ...live() }));

  app.get("/api/players/:id/best", (c) => c.json({ best: playerBest(db, c.req.param("id")) }));

  // Who is asking: a server-minted player and its signed credential (session.ts). The page asks
  // once, keeps the credential, and sends it in its hello and as `Authorization: Bearer` here.
  app.post("/api/session", (c) => c.json(sessions.issue()));
  /** The player a request's credential proves, or null. Never an id the request names. */
  const caller = (c: Context): string | null => {
    const cred = bearer(c.req.header("authorization"));
    return cred === null ? null : sessions.verify(cred);
  };

  // Bug coins (owner ruling, 2026-12-02; db.ts playerWallet): the caller's balance and what it
  // unlocked. 401 without a credential this server signed.
  app.get("/api/me/coins", (c) => {
    const id = caller(c);
    return id === null ? c.json({ error: "session" }, 401) : c.json(playerWallet(db, id));
  });
  // Spends the caller's coins on one item: { item: "hat" }. 200 with the new wallet (and the
  // arenas told, so the hat shows at once); 409 with the wallet unchanged when it is already
  // unlocked ("owned") or the balance is short ("coins"); 400 for an unknown item.
  app.post("/api/me/unlock", async (c) => {
    const id = caller(c);
    if (id === null) return c.json({ error: "session" }, 401);
    const body = (await c.req.json().catch(() => null)) as { item?: unknown } | null;
    const item = body?.item;
    if (!isUnlockItem(item)) return c.json({ error: "item" }, 400);
    const r = unlockItem(db, id, item, new Date(now()));
    if (!r.ok) return c.json({ error: r.reason, ...r.wallet }, 409);
    onUnlock(id, item);
    return c.json(r.wallet);
  });

  return app;
}
