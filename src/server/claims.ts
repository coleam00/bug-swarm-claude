// Name claims (owner ruling 2026-12-02, an exception to "no accounts": a name claim, not an
// account). A player claims the name they play under with a 4-digit PIN; from then on the arena
// refuses that name at hello (`error claimed`, sockets.ts) from any browser that has not given the
// PIN. Who is asking comes only from the signed player session cookie (session.ts), never from the
// request body: no session, 401 { error: "session" }. The claimer's session player id may use the
// name at once; another browser gives the PIN once here and its session player id may use it from then on. The PIN is only ever sent here, over HTTP, and
// stored as a bcrypt hash; it is never logged and never sent back.
//
// POST /api/names/claim, { name, pin, intent } (any `player` in the body is ignored):
// - intent "claim": an unclaimed name is claimed for this player (200 { result: "claimed" }); a
//   name this player may already use answers 200 { result: "mine" } and keeps its PIN; a name
//   someone else claimed answers 409 { error: "taken" }, and the page asks for its PIN.
// - intent "unlock": the right PIN lets this player use the name (200 { result: "unlocked" }); a
//   wrong one answers 403 { error: "pin" }; a name nobody claimed answers 200 { result: "free" }.
// Two intents, so a typo'd name with a PIN never silently claims the typo.
// A name the arena would refuse (the name rules, a bot name, a hidden name) answers 400 { error:
// "name" }. 10,000 PINs is a small space, so tries are limited twice: UNLOCK_TRIES per name per
// UNLOCK_WINDOW_MS (counted in the database, so a redeploy does not reset it), and
// CLAIM_REQUESTS_PER_WINDOW per client address per CLAIM_WINDOW_MS; past either, 429 { error:
// "limit" }. The address is the socket's peer, or with TRUST_PROXY_HOPS the trusted proxies'
// entry (serve.ts claimClientKey): a header a client sends never chooses it. The hash runs on Bun's worker threads (Bun.password, async), never on the tick's.
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import { addClaim, allowClaimPlayer, countUnlockTry, findClaim, hiddenKeys } from "./db";
import { createLimiter } from "./admin";
import { checkName, isBotName, isShownName, nameKey } from "./rules";
import { requestSession } from "./session";
import { CLAIM, CLAIM_PATH, PIN, UNLOCK, type ClaimError, type ClaimResult } from "../shared/claim";

/** Unlock tries allowed per claimed name per window, right or wrong. */
export const UNLOCK_TRIES = 5;
export const UNLOCK_WINDOW_MS = 10 * 60_000;
/** Claim requests allowed per client address per window. */
export const CLAIM_REQUESTS_PER_WINDOW = 10;
export const CLAIM_WINDOW_MS = 60_000;
/** bcrypt's cost: about 15 ms a hash, off the main thread. The rate limits are the real guard. */
const BCRYPT_COST = 8;

export type ClaimOptions = {
  now: () => number;
  /** The rate limit's key for a request (the client's address). */
  clientKey: (c: Context) => string;
  /** The player session's signing key (session.ts sessionKey). */
  sessionKey: Buffer;
};

export function hashPin(pin: string): Promise<string> {
  return Bun.password.hash(pin, { algorithm: "bcrypt", cost: BCRYPT_COST });
}

/** Mounts POST /api/names/claim. Call before servePages, whose fallback would answer the game page. */
export function mountClaimRoutes(app: Hono, db: Database, opts: ClaimOptions): void {
  const limiter = createLimiter({ max: CLAIM_REQUESTS_PER_WINDOW, windowMs: CLAIM_WINDOW_MS, now: opts.now });
  const fail = (c: Context, error: ClaimError, status: 400 | 401 | 403 | 409 | 429) => c.json({ error }, status);
  const ok = (c: Context, result: ClaimResult) => c.json({ result });

  app.post(CLAIM_PATH, async (c) => {
    if (!limiter.hit(opts.clientKey(c))) return fail(c, "limit", 429);
    const player = requestSession(opts.sessionKey, c, opts.now());
    if (player === null) return fail(c, "session", 401);
    let body: Record<string, unknown> | null = null;
    try {
      const v: unknown = await c.req.json();
      if (v !== null && typeof v === "object" && !Array.isArray(v)) body = v as Record<string, unknown>;
    } catch {
      body = null;
    }
    const { name, pin, intent } = body ?? {};
    if (typeof pin !== "string" || !PIN.test(pin)) return fail(c, "pin", 400);
    if (intent !== CLAIM && intent !== UNLOCK) return fail(c, "bad", 400);
    if (typeof name !== "string") return fail(c, "name", 400);
    const checked = checkName(name);
    if (!checked.ok || isBotName(checked.name) || !isShownName(checked.name)) return fail(c, "name", 400);
    const key = nameKey(checked.name);
    if (hiddenKeys(db).has(key)) return fail(c, "name", 400);

    const claim = findClaim(db, key, player);
    if (intent === CLAIM) {
      if (claim?.mine) return ok(c, "mine");
      if (claim) return fail(c, "taken", 409);
      const hash = await hashPin(pin);
      if (addClaim(db, key, player, hash, new Date(opts.now()))) return ok(c, "claimed");
      // Someone claimed it while the hash ran.
      return findClaim(db, key, player)?.mine ? ok(c, "mine") : fail(c, "taken", 409);
    }
    if (!claim) return ok(c, "free");
    if (claim.mine) return ok(c, "unlocked");
    const tries = countUnlockTry(db, key, opts.now(), UNLOCK_WINDOW_MS);
    if (tries === null) return ok(c, "free");
    if (tries > UNLOCK_TRIES) return fail(c, "limit", 429);
    if (!(await Bun.password.verify(pin, claim.pinHash))) return fail(c, "pin", 403);
    allowClaimPlayer(db, key, player);
    return ok(c, "unlocked");
  });
}
