// Player sessions (session.ts): a server-minted id, signed, verified by the signature alone.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb, resetData } from "./db";
import { bearer, createSessions, credentialFor, credentialKey, sessionsFor } from "./session";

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

test("the key is made once and kept: a reopened database (a redeploy) and a reset still verify old credentials", () => {
  const { credential, player } = sessionsFor(db).issue();
  const key = credentialKey(db);
  expect(key.length).toBe(32);
  db.close();
  db = openDb(join(dir, "app.db"));
  expect(credentialKey(db).equals(key)).toBe(true);
  resetData(db);
  expect(sessionsFor(db).verify(credential)).toBe(player);
});

test("verify proves the id only with this key's signature for that id", () => {
  const s = createSessions(Buffer.alloc(32, 1));
  const { player, credential } = s.issue();
  expect(s.verify(credential)).toBe(player);
  const other = s.issue();
  expect(s.verify(`${player}.${other.credential.split(".")[1]}`)).toBeNull();
  expect(createSessions(Buffer.alloc(32, 2)).verify(credential)).toBeNull();
  for (const junk of [undefined, 42, "", player, `${player}.`, `${credential}x`, credential.toUpperCase()]) expect(s.verify(junk)).toBeNull();
  expect(credentialFor(Buffer.alloc(32, 1), player)).toBe(credential);
});

test("bearer reads only `Bearer <credential>`", () => {
  expect(bearer("Bearer abc.def")).toBe("abc.def");
  expect(bearer(undefined)).toBeNull();
  expect(bearer("abc.def")).toBeNull();
  expect(bearer("Basic abc")).toBeNull();
  expect(bearer("Bearer a b")).toBeNull();
});
