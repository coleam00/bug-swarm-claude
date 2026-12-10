import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createApp } from "./app";
import { openDb, recordRunEnded, recordRunStarted, resetData, upsertPlayer } from "./db";
import { SESSIONS_PER_WINDOW, SESSION_COOKIE, sessionSecret, signSession, verifySession } from "./session";

let dir: string;
let db: Database;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-test-"));
  db = openDb(join(dir, "app.db"));
  clock = Date.parse("2026-12-10T15:00:00.000Z");
});

afterEach(() => {
  db.close(); // close before deleting: Windows refuses to delete an open file
  rmSync(dir, { recursive: true, force: true });
});

const ALICE = "a".repeat(32);
const BOB = "b".repeat(32);
type App = ReturnType<typeof createApp>;
const app = (key = "1.2.3.4"): App => createApp(db, { now: () => clock, clientKey: () => key });

let run = 0;
/** A saved life with `kills` kills, as the arena writes one. */
function life(playerId: string, kills: number): void {
  const at = new Date(clock);
  const runId = `run-${run++}`;
  upsertPlayer(db, playerId, "Robo", "tabs", at);
  recordRunStarted(db, runId, playerId, at, "tabs");
  recordRunEnded(db, { runId, playerId, score: kills * 10, squashes: kills, seconds: 60, touch: false, upgrades: [], team: "tabs" }, at);
}

/** The cookie a response set, as a browser would send it back ("name=value"). */
function cookieOf(res: Response): string {
  const set = res.headers.get("set-cookie") ?? "";
  return set.split(";")[0]!;
}

async function session(a: App, player?: string, cookie?: string): Promise<{ status: number; player?: string; cookie: string; raw: string }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const res = await a.request("/api/session", { method: "POST", headers, body: JSON.stringify(player === undefined ? {} : { player }) });
  const body = (await res.json()) as { player?: string };
  return { status: res.status, player: body.player, cookie: cookieOf(res), raw: res.headers.get("set-cookie") ?? "" };
}

const coins = (a: App, cookie?: string) => a.request("/api/me/coins", { headers: cookie ? { cookie } : {} });
const unlock = (a: App, cookie: string | undefined, body = JSON.stringify({ item: "hat" }), type = "application/json") =>
  a.request("/api/me/unlock", { method: "POST", headers: { "content-type": type, ...(cookie ? { cookie } : {}) }, body });

describe("tokens", () => {
  test("a signed token verifies to its player; a forged, altered or foreign one does not", () => {
    const secret = sessionSecret(db);
    const token = signSession(secret, ALICE);
    expect(verifySession(secret, token)).toBe(ALICE);
    // Swapping in another player's id keeps the signature, which no longer matches.
    expect(verifySession(secret, token.replace(ALICE, BOB))).toBeNull();
    expect(verifySession(secret, `${token.slice(0, -2)}xx`)).toBeNull();
    expect(verifySession(secret, `v1.${BOB}.`)).toBeNull();
    expect(verifySession(secret, BOB)).toBeNull();
    expect(verifySession(secret, undefined)).toBeNull();
    expect(verifySession(Buffer.alloc(32, 7), token)).toBeNull();
  });

  test("only the canonical encoding of the MAC verifies, never another encoding of the same bytes", () => {
    const secret = sessionSecret(db);
    const token = signSession(secret, ALICE);
    const macText = token.split(".")[2]!;
    expect(macText).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const bytes = Buffer.from(macText, "base64url");
    // A 43-character SHA-256 leaves 2 spare bits in its last character: flip them and Node still
    // decodes the same 32 bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(macText.at(-1)!);
    const twins = [1, 2, 3].map((bits) => `${macText.slice(0, -1)}${alphabet[last ^ bits]}`);
    for (const twin of twins) expect(Buffer.from(twin, "base64url").equals(bytes)).toBe(true);
    const variants = [
      ...twins,
      `${macText}=`, // padded
      bytes.toString("base64"), // standard Base64 with padding
      bytes.toString("base64").replace(/=+$/, ""), // standard Base64 alphabet
      bytes.toString("hex"),
      ` ${macText}`,
      `${macText} `,
    ].filter((v) => v !== macText);
    for (const v of variants) expect(verifySession(secret, `v1.${ALICE}.${v}`)).toBeNull();
    expect(verifySession(secret, `v1.${ALICE}.${macText}`)).toBe(ALICE);
    expect(verifySession(secret, `${token}.extra`)).toBeNull();
    expect(verifySession(secret, `V1.${ALICE}.${macText}`)).toBeNull();
  });

  test("the secret is made once and kept, across reopening and reset", () => {
    const first = sessionSecret(db);
    resetData(db);
    db.close();
    db = openDb(join(dir, "app.db"));
    expect(sessionSecret(db).equals(first)).toBe(true);
  });
});

describe("issuing a session", () => {
  test("claims the browser's own id the first time, as an HttpOnly, SameSite=Strict cookie", async () => {
    const s = await session(app(), ALICE);
    expect(s).toMatchObject({ status: 200, player: ALICE });
    expect(s.cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(s.raw).toContain("HttpOnly");
    expect(s.raw).toContain("SameSite=Strict");
    expect(s.raw).toContain("Path=/api");
  });

  test("a valid cookie keeps its player, whatever id the body asks for", async () => {
    const a = app();
    const s = await session(a, ALICE);
    expect((await session(a, BOB, s.cookie)).player).toBe(ALICE);
  });

  test("an id another browser already claimed gets a fresh id instead, never the claimed one", async () => {
    const a = app();
    await session(a, ALICE);
    const thief = await session(a, ALICE);
    expect(thief.status).toBe(200);
    expect(thief.player).not.toBe(ALICE);
    expect(thief.player).toMatch(/^[0-9a-f]{32}$/);
  });

  test("no id, or a malformed one, gets a fresh id", async () => {
    const a = app();
    expect((await session(a)).player).toMatch(/^[0-9a-f]{32}$/);
    expect((await session(a, "player-0001")).player).toMatch(/^[0-9a-f]{32}$/);
  });

  test("issuing is rate limited per client; a page load with a valid cookie is not", async () => {
    const a = app();
    const mine = await session(a, ALICE);
    for (let i = 0; i < SESSIONS_PER_WINDOW - 1; i++) expect((await session(a)).status).toBe(200);
    expect((await session(a)).status).toBe(429);
    expect((await session(a, undefined, mine.cookie)).status).toBe(200);
    expect((await session(app("5.6.7.8"))).status).toBe(200);
  });
});

describe("bug coins through the session", () => {
  test("the balance and the hat unlock act for the session's player only", async () => {
    const a = app();
    const alice = (await session(a, ALICE)).cookie;
    life(ALICE, 30);
    expect(await (await coins(a, alice)).json()).toEqual({ coins: 30, unlocks: [] });
    let res = await unlock(a, alice);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "not enough coins", coins: 30, unlocks: [] });
    life(ALICE, 25);
    res = await unlock(a, alice);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ coins: 5, unlocks: ["hat"] });
    expect((await unlock(a, alice)).status).toBe(409);
    expect((await unlock(a, alice, JSON.stringify({ item: "crown" }))).status).toBe(400);
    expect((await unlock(a, alice, "not json")).status).toBe(400);
  });

  test("nobody can spend another player's coins: no cookie, a forged cookie, or their own session", async () => {
    const a = app();
    life(BOB, 100);
    await session(a, BOB); // Bob's browser holds Bob's session
    expect((await coins(a)).status).toBe(401);
    expect((await unlock(a, undefined)).status).toBe(401);
    // A cookie naming Bob, signed with anything but the server's secret.
    const forged = `${SESSION_COOKIE}=${signSession(Buffer.alloc(32, 1), BOB)}`;
    expect((await unlock(a, forged)).status).toBe(401);
    // Mallory's own valid session, then claiming Bob's id: a fresh id, so still her own coins.
    const mallory = await session(a, BOB);
    expect(mallory.player).not.toBe(BOB);
    expect((await unlock(a, mallory.cookie)).status).toBe(402);
    // The old id-in-the-URL routes are gone.
    expect((await a.request(`/api/players/${BOB}/unlock`, { method: "POST", body: "{}" })).status).toBe(404);
    expect(await (await coins(a, (await session(app("9.9.9.9"), BOB)).cookie)).json()).toMatchObject({ coins: 0 });
    // Bob's coins are untouched.
    const bobCookie = `${SESSION_COOKIE}=${signSession(sessionSecret(db), BOB)}`;
    expect(await (await coins(a, bobCookie)).json()).toEqual({ coins: 100, unlocks: [] });
  });

  test("claiming an id nobody has a session for yet takes none of its earlier coins", async () => {
    // The victim played before sessions existed: lives and kills on their id, no claim.
    life(BOB, 100);
    clock += 1000;
    const thief = await session(app("6.6.6.6"), BOB);
    expect(thief.player).toBe(BOB); // knowing an unclaimed id is all an id from before sessions has
    expect(await (await coins(app(), thief.cookie)).json()).toEqual({ coins: 0, unlocks: [] });
    expect((await unlock(app(), thief.cookie)).status).toBe(402);
    // The victim's browser comes back: a fresh id of its own, which no one else holds.
    const victim = await session(app("7.7.7.7"), BOB);
    expect(victim.player).not.toBe(BOB);
    expect(await (await coins(app(), victim.cookie)).json()).toEqual({ coins: 0, unlocks: [] });
  });

  test("two browsers claiming one id at once: exactly one gets it", async () => {
    const a = app();
    const [x, y] = await Promise.all([session(a, ALICE), session(app("8.8.8.8"), ALICE)]);
    expect([x.player, y.player].filter((p) => p === ALICE)).toHaveLength(1);
  });

  test("an unlock that is not JSON is refused, so a form on another site can't post it", async () => {
    const a = app();
    life(ALICE, 60);
    const alice = (await session(a, ALICE)).cookie;
    expect((await unlock(a, alice, "item=hat", "application/x-www-form-urlencoded")).status).toBe(415);
    expect((await unlock(a, alice, JSON.stringify({ item: "hat" }), "text/plain")).status).toBe(415);
    expect(await (await coins(a, alice)).json()).toEqual({ coins: 60, unlocks: [] });
  });
});
