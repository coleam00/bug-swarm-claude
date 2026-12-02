import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createApp } from "./app";
import { addClaim, openDb, resetData } from "./db";
import { claimClientKey } from "./serve";
import { SESSION_COOKIE, SESSION_MAX_AGE_S, SESSION_PATH, sessionFromCookies, sessionKey, signSession, verifySession } from "./session";

let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-test-"));
  db = openDb(join(dir, "app.db"));
});

afterEach(() => {
  db.close(); // close before deleting: Windows refuses to delete an open file
  rmSync(dir, { recursive: true, force: true });
});

const A = "a".repeat(32);
const HEX = /^[0-9a-f]{32}$/;

async function session(body: unknown, cookie?: string, url = `http://localhost${SESSION_PATH}`) {
  const res = await createApp(db).request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, player: ((await res.json()) as { player: string }).player, setCookie: res.headers.get("set-cookie") ?? "" };
}
const cookieOf = (setCookie: string) => setCookie.split(";")[0]!;

test("the key is made once and kept: in the database, across reopening and reset", () => {
  const key = sessionKey(db);
  expect(key.length).toBe(32);
  expect(sessionKey(db).equals(key)).toBe(true);
  resetData(db);
  expect(sessionKey(db).equals(key)).toBe(true);
  db.close();
  db = openDb(join(dir, "app.db"));
  expect(sessionKey(db).equals(key)).toBe(true);
});

const NOW = Date.parse("2026-12-02T15:00:00.000Z");

test("a signed session verifies; anything forged, re-labelled, re-dated or malformed does not", () => {
  const key = sessionKey(db);
  const value = signSession(key, A, NOW);
  expect(value).toMatch(/^v1\.a{32}\.[0-9]+\.[A-Za-z0-9_-]{43}$/);
  expect(verifySession(key, value, NOW)).toBe(A);
  const [v, , exp, sig] = value.split(".");
  expect(verifySession(key, [v, "b".repeat(32), exp, sig].join("."), NOW)).toBeNull();
  // A later expiry with the same MAC: refused.
  expect(verifySession(key, [v, A, String(Number(exp) + 86400), sig].join("."), NOW)).toBeNull();
  // Another version, or the old unversioned form: refused.
  expect(verifySession(key, ["v2", A, exp, sig].join("."), NOW)).toBeNull();
  expect(verifySession(key, `${A}.${sig}`, NOW)).toBeNull();
  expect(verifySession(key, "", NOW)).toBeNull();
  expect(verifySession(key, `${value}x`, NOW)).toBeNull();
  // Another server's key: not ours.
  expect(verifySession(Buffer.alloc(32, 1), value, NOW)).toBeNull();
  expect(sessionFromCookies(key, `x=1; ${SESSION_COOKIE}=${value}; y=2`, NOW)).toBe(A);
  expect(sessionFromCookies(key, `${SESSION_COOKIE}=nope`, NOW)).toBeNull();
  expect(sessionFromCookies(key, null, NOW)).toBeNull();
});

test("a session expires on the server's clock, SESSION_MAX_AGE_S after it was signed", () => {
  const key = sessionKey(db);
  const value = signSession(key, A, NOW);
  expect(verifySession(key, value, NOW + (SESSION_MAX_AGE_S - 1) * 1000)).toBe(A);
  expect(verifySession(key, value, NOW + SESSION_MAX_AGE_S * 1000)).toBeNull();
});

test("a new browser gets a new random player and an HttpOnly, SameSite=Strict cookie for it", async () => {
  const r = await session({});
  expect(r.status).toBe(200);
  expect(r.player).toMatch(HEX);
  expect(r.setCookie).toContain(`${SESSION_COOKIE}=v1.${r.player}.`);
  for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/"]) expect(r.setCookie).toContain(attr);
  expect(r.setCookie).not.toContain("Secure");
  expect(sessionFromCookies(sessionKey(db), cookieOf(r.setCookie), Date.now())).toBe(r.player);
  expect((await session({})).player).not.toBe(r.player);
  // Over https the cookie is Secure.
  expect((await session({}, undefined, `https://localhost${SESSION_PATH}`)).setCookie).toContain("Secure");
});

test("a browser with a session keeps its player, whatever id the body offers; an expired one is not honoured", async () => {
  const first = await session({});
  const again = await session({ legacy: A }, cookieOf(first.setCookie));
  expect(again.player).toBe(first.player);
  const expired = `${SESSION_COOKIE}=${signSession(sessionKey(db), "c".repeat(32), Date.now() - SESSION_MAX_AGE_S * 1000)}`;
  expect((await session({}, expired)).player).not.toBe("c".repeat(32));
});

test("a returning player's id from before sessions is adopted, so they keep their best and team", async () => {
  expect((await session({ legacy: A })).player).toBe(A);
  expect((await session({ legacy: "not-an-id" })).player).not.toBe("not-an-id");
});

test("an id a name claim allows is never adopted from a body: only its own session stands for it", async () => {
  addClaim(db, "ada", A, "hash", new Date());
  const r = await session({ legacy: A });
  expect(r.player).not.toBe(A);
  expect(r.player).toMatch(HEX);
});

test("the claim limit's address: the peer, never a client's header; the trusted proxies' entry with TRUST_PROXY_HOPS", () => {
  const headers: Record<string, string> = { "x-real-ip": "6.6.6.6", "x-forwarded-for": "7.7.7.7, 10.0.0.5" };
  const header = (name: string) => headers[name];
  expect(claimClientKey(header, () => "10.0.0.9", 0)).toBe("10.0.0.9");
  expect(claimClientKey(header, () => "10.0.0.9", 1)).toBe("10.0.0.5");
  expect(claimClientKey(header, () => "10.0.0.9", 2)).toBe("7.7.7.7");
});
