import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createApp } from "./app";
import { CLAIM_REQUESTS_PER_WINDOW, UNLOCK_TRIES, UNLOCK_WINDOW_MS } from "./claims";
import { addClaim, claimRefuses, countUnlockTry, findClaim, hideName, openDb, resetData, upsertPlayer } from "./db";
import { CLAIM_PATH } from "../shared/claim";
import { SESSION_COOKIE, sessionKey, signSession } from "./session";

let dir: string;
let db: Database;
let clock: number;
let address: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claims-test-"));
  db = openDb(join(dir, "app.db"));
  clock = Date.parse("2026-12-02T15:00:00.000Z");
  address = "203.0.113.1";
});

afterEach(() => {
  db.close(); // close before deleting: Windows refuses to delete an open file
  rmSync(dir, { recursive: true, force: true });
});

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const app = () => createApp(db, { now: () => clock, clientKey: () => address });

/** The Cookie header of a session the server signed for `player` (null: no cookie). */
const cookieFor = (player: string | null): Record<string, string> => (player === null ? {} : { cookie: `${SESSION_COOKIE}=${signSession(sessionKey(db), player, clock)}` });

async function post(a: ReturnType<typeof app>, body: unknown, player: string | null, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await a.request(CLAIM_PATH, { method: "POST", headers: { "content-type": "application/json", ...cookieFor(player), ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
/** As the session's player. */
const claim = (a: ReturnType<typeof app>, player: string, name: string, pin: string) => post(a, { name, pin, intent: "claim" }, player);
const unlock = (a: ReturnType<typeof app>, player: string, name: string, pin: string) => post(a, { name, pin, intent: "unlock" }, player);

describe("the claim tables", () => {
  test("a claimed name refuses a player with no session; an unclaimed one does not", () => {
    expect(claimRefuses(db, "Ada", null)).toBe(false);
    addClaim(db, "ada", A, "hash", new Date(clock));
    expect(claimRefuses(db, "ADA", null)).toBe(true);
  });

  test("an unclaimed name refuses nobody; a claimed one refuses everyone but its players, in any case and spacing", () => {
    expect(claimRefuses(db, "Ada", A)).toBe(false);
    expect(addClaim(db, "ada", A, "hash", new Date(clock))).toBe(true);
    expect(claimRefuses(db, "Ada", A)).toBe(false);
    expect(claimRefuses(db, "ADA", B)).toBe(true);
    expect(claimRefuses(db, "  ada ", B)).toBe(true);
    expect(claimRefuses(db, "Other", B)).toBe(false);
  });

  test("the first claim wins: a second claim of the same key changes nothing", () => {
    expect(addClaim(db, "ada", A, "first", new Date(clock))).toBe(true);
    expect(addClaim(db, "ada", B, "second", new Date(clock))).toBe(false);
    expect(findClaim(db, "ada", A)).toEqual({ pinHash: "first", mine: true });
    expect(findClaim(db, "ada", B)).toEqual({ pinHash: "first", mine: false });
  });

  test("unlock tries count per window and start again after it; an unclaimed name has none", () => {
    expect(countUnlockTry(db, "ada", clock, UNLOCK_WINDOW_MS)).toBeNull();
    addClaim(db, "ada", A, "hash", new Date(clock));
    expect(countUnlockTry(db, "ada", clock, UNLOCK_WINDOW_MS)).toBe(1);
    expect(countUnlockTry(db, "ada", clock + 1000, UNLOCK_WINDOW_MS)).toBe(2);
    expect(countUnlockTry(db, "ada", clock + 1000 + UNLOCK_WINDOW_MS, UNLOCK_WINDOW_MS)).toBe(1);
  });

  test("reset clears every claim", () => {
    upsertPlayer(db, A, "Ada", "tabs", new Date(clock));
    addClaim(db, "ada", A, "hash", new Date(clock));
    resetData(db);
    expect(findClaim(db, "ada", A)).toBeNull();
    expect(claimRefuses(db, "Ada", B)).toBe(false);
  });
});

describe("POST /api/names/claim", () => {
  test("claim a free name: its player may use it and nobody else; the PIN is stored only as a hash", async () => {
    const a = app();
    expect(await claim(a, A, "Ada", "1234")).toEqual({ status: 200, body: { result: "claimed" } });
    expect(claimRefuses(db, "Ada", A)).toBe(false);
    expect(claimRefuses(db, "Ada", B)).toBe(true);
    const stored = findClaim(db, "ada", A)!.pinHash;
    expect(stored).not.toContain("1234");
    expect(await Bun.password.verify("1234", stored)).toBe(true);
  });

  test("claiming again is 'mine' and keeps the PIN; another player's claim is refused as taken", async () => {
    const a = app();
    await claim(a, A, "Ada", "1234");
    expect(await claim(a, A, "ada", "9999")).toEqual({ status: 200, body: { result: "mine" } });
    expect(await Bun.password.verify("1234", findClaim(db, "ada", A)!.pinHash)).toBe(true);
    expect(await claim(a, B, "ADA", "9999")).toEqual({ status: 409, body: { error: "taken" } });
    expect(claimRefuses(db, "Ada", B)).toBe(true);
  });

  test("unlock with the right PIN lets another browser use the name; a wrong one does not", async () => {
    const a = app();
    await claim(a, A, "Ada", "1234");
    expect(await unlock(a, B, "Ada", "4321")).toEqual({ status: 403, body: { error: "pin" } });
    expect(claimRefuses(db, "Ada", B)).toBe(true);
    expect(await unlock(a, B, "ada", "1234")).toEqual({ status: 200, body: { result: "unlocked" } });
    expect(claimRefuses(db, "Ada", B)).toBe(false);
    // The claimer keeps it too.
    expect(claimRefuses(db, "Ada", A)).toBe(false);
  });

  test("unlocking a name nobody claimed is 'free' and claims nothing (a typo never claims the typo)", async () => {
    const a = app();
    expect(await unlock(a, A, "Adda", "1234")).toEqual({ status: 200, body: { result: "free" } });
    expect(findClaim(db, "adda", A)).toBeNull();
  });

  test(`after ${UNLOCK_TRIES} tries on a name in the window, even the right PIN is refused until it passes`, async () => {
    const a = app();
    await claim(a, A, "Ada", "1234");
    for (let i = 0; i < UNLOCK_TRIES; i++) {
      address = `198.51.100.${i}`; // a new address each time: the per-name limit holds anyway
      expect((await unlock(a, B, "Ada", String(1000 + i))).status).toBe(403);
    }
    address = "198.51.100.99";
    expect(await unlock(a, B, "Ada", "1234")).toEqual({ status: 429, body: { error: "limit" } });
    expect(claimRefuses(db, "Ada", B)).toBe(true);
    clock += UNLOCK_WINDOW_MS;
    expect(await unlock(a, B, "Ada", "1234")).toEqual({ status: 200, body: { result: "unlocked" } });
  });

  test("the per-name limit survives a restart (it is in the database)", async () => {
    await claim(app(), A, "Ada", "1234");
    for (let i = 0; i < UNLOCK_TRIES; i++) await unlock(app(), B, "Ada", "0000");
    expect((await unlock(app(), B, "Ada", "1234")).status).toBe(429);
  });

  test(`at most ${CLAIM_REQUESTS_PER_WINDOW} requests a minute from one address`, async () => {
    const a = app();
    for (let i = 0; i < CLAIM_REQUESTS_PER_WINDOW; i++) expect((await unlock(a, A, `Free${i}`, "1234")).status).toBe(200);
    expect(await unlock(a, A, "Free99", "1234")).toEqual({ status: 429, body: { error: "limit" } });
    address = "203.0.113.2";
    expect((await unlock(a, A, "Free99", "1234")).status).toBe(200);
  });

  test("names the arena would refuse can't be claimed: the name rules, bot names, hidden names", async () => {
    const a = app();
    hideName(db, "Rude Name", new Date(clock));
    for (const name of ["x", "a!", "admin", "bot Ada", "rude name"]) {
      expect(await claim(a, A, name, "1234")).toEqual({ status: 400, body: { error: "name" } });
    }
    expect((db.query("SELECT COUNT(*) AS n FROM name_claims").get() as { n: number }).n).toBe(0);
  });

  test("malformed requests: the PIN is exactly 4 digits, the intent is known", async () => {
    const a = app();
    for (const pin of ["123", "12345", "abcd", "12 4", 1234]) expect(await claim(a, A, "Ada", pin as string)).toEqual({ status: 400, body: { error: "pin" } });
    expect(await post(a, { name: "Ada", pin: "1234", intent: "steal" }, A)).toEqual({ status: 400, body: { error: "bad" } });
    expect(findClaim(db, "ada", A)).toBeNull();
  });

  test("who asks comes only from the signed session: none, or a forged one, is 401 and changes nothing", async () => {
    const a = app();
    expect(await post(a, { player: A, name: "Ada", pin: "1234", intent: "claim" }, null)).toEqual({ status: 401, body: { error: "session" } });
    const forged = { cookie: `${SESSION_COOKIE}=${A}.${"x".repeat(43)}` };
    expect(await post(a, { name: "Ada", pin: "1234", intent: "claim" }, null, forged)).toEqual({ status: 401, body: { error: "session" } });
    // A session signed for B, re-labelled as A, does not verify.
    const bValue = signSession(sessionKey(db), B, clock);
    expect(await post(a, { name: "Ada", pin: "1234", intent: "claim" }, null, { cookie: `${SESSION_COOKIE}=${bValue.replace(B, A)}` })).toEqual({ status: 401, body: { error: "session" } });
    expect(findClaim(db, "ada", A)).toBeNull();
  });

  test("a player id in the body is ignored: nobody can claim or unlock as someone else", async () => {
    const a = app();
    // B's session asks to claim "as A": the claim is B's.
    expect(await post(a, { player: A, name: "Ada", pin: "1234", intent: "claim" }, B)).toEqual({ status: 200, body: { result: "claimed" } });
    expect(claimRefuses(db, "Ada", B)).toBe(false);
    expect(claimRefuses(db, "Ada", A)).toBe(true);
    // C unlocks with the right PIN "as A": C may use it, A still may not.
    expect(await post(a, { player: A, name: "Ada", pin: "1234", intent: "unlock" }, C)).toEqual({ status: 200, body: { result: "unlocked" } });
    expect(claimRefuses(db, "Ada", C)).toBe(false);
    expect(claimRefuses(db, "Ada", A)).toBe(true);
  });

  test("the PIN is never logged", async () => {
    const logs = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn")];
    try {
      const a = app();
      await claim(a, A, "Ada", "8642");
      await unlock(a, C, "Ada", "8642");
      await unlock(a, B, "Ada", "1111");
      for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain("8642");
    } finally {
      for (const spy of logs) spy.mockRestore();
    }
  });
});
