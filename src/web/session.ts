// The page's player credential (server/session.ts): asked for once, kept with the player
// (player.ts), and asked for again only when the server refuses it. One request at a time.
import { fetchSession } from "./api";
import { clearPlayerCredential, loadPlayer, setPlayerCredential } from "./player";

let inflight: Promise<string | null> | null = null;

/** A new credential from the server, stored; null when the request failed (the caller retries later). */
function fetchNew(): Promise<string | null> {
  inflight ??= fetchSession()
    .then((c) => (c === "failed" ? null : setPlayerCredential(c).credential))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** The stored credential, else a new one; null when there is none and the request failed. */
export function ensureCredential(): Promise<string | null> {
  const c = loadPlayer().credential;
  return c !== null ? Promise.resolve(c) : fetchNew();
}

/** The server refused the stored credential: forget it and ask for a new one. */
export function renewCredential(): Promise<string | null> {
  if (inflight) return inflight;
  clearPlayerCredential();
  return fetchNew();
}
