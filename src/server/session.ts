// Player sessions: who a request or a hello is, decided by the server. A player is a random id the
// server mints (POST /api/session) and hands the browser as a credential, `<id>.<signature>`, the
// signature an HMAC-SHA256 of the id under a key only the server has. The server derives the id
// from a credential it can verify, and from nothing else: a caller can't name another player's
// id, because it can't sign one. No account and no session table: the credential is the session,
// and the key is made once and kept in the database (server_secrets), so credentials survive
// every redeploy. The key is never logged or sent.
import type { Database } from "bun:sqlite";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CREDENTIAL } from "../shared/arena/protocol";

const KEY_NAME = "player_credential_key";

export type Sessions = {
  /** A new player: a fresh id the server chose, and its credential. */
  issue(): { player: string; credential: string };
  /** The player id a credential proves, or null when it is malformed or not signed with this server's key. */
  verify(credential: unknown): string | null;
};

/** The signing key, made with 32 random bytes on the first call and kept in the database after. */
export function credentialKey(db: Database): Buffer {
  db.query("INSERT OR IGNORE INTO server_secrets (name, value) VALUES (?, ?)").run(KEY_NAME, randomBytes(32).toString("base64"));
  const row = db.query("SELECT value FROM server_secrets WHERE name = ?").get(KEY_NAME) as { value: string };
  return Buffer.from(row.value, "base64");
}

const sign = (key: Buffer, id: string): string => createHmac("sha256", key).update(id).digest("base64url");

/**
 * The credential for a player id under a key. Server code only: no route signs an id a caller
 * names (POST /api/session signs one the server just minted). Tests use it to play as a known id.
 */
export function credentialFor(key: Buffer, id: string): string {
  return `${id}.${sign(key, id)}`;
}

export function createSessions(key: Buffer): Sessions {
  return {
    issue() {
      const player = randomBytes(16).toString("hex");
      return { player, credential: credentialFor(key, player) };
    },
    verify(credential) {
      if (typeof credential !== "string" || !CREDENTIAL.test(credential)) return null;
      const [id, sig] = credential.split(".") as [string, string];
      const want = Buffer.from(sign(key, id));
      const got = Buffer.from(sig);
      return got.length === want.length && timingSafeEqual(got, want) ? id : null;
    },
  };
}

/** The sessions for a database's key. */
export const sessionsFor = (db: Database): Sessions => createSessions(credentialKey(db));

/** The credential in an `Authorization: Bearer <credential>` header, or null. */
export function bearer(header: string | undefined): string | null {
  const m = header === undefined ? null : /^Bearer ([^\s]+)$/.exec(header);
  return m ? m[1]! : null;
}
