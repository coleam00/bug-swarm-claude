// The name claim's words, shared by the server's route (server/claims.ts) and the start screen
// (web/start.ts, web/api.ts), so neither types the strings. Owner ruling 2026-12-02: a name claim
// with a 4-digit PIN, not an account.

export const CLAIM_PATH = "/api/names/claim";
/** Where the page gets its signed player session (server/session.ts). */
export const SESSION_PATH = "/api/session";
/** A PIN: exactly 4 digits. */
export const PIN = /^[0-9]{4}$/;
export const PIN_LENGTH = 4;
/** "claim" a free name, or "unlock" one claimed already by giving its PIN. */
export const CLAIM_INTENTS = ["claim", "unlock"] as const;
export type ClaimIntent = (typeof CLAIM_INTENTS)[number];
export const [CLAIM, UNLOCK] = CLAIM_INTENTS;
/** A 200's result: claimed now, already this player's, unlocked by the PIN, or nobody's claim (play freely). */
export const CLAIM_RESULTS = ["claimed", "mine", "unlocked", "free"] as const;
export type ClaimResult = (typeof CLAIM_RESULTS)[number];
/** A refusal: the name rules, a wrong or malformed PIN, taken (claimed by someone else), too many tries, a malformed request, no valid player session (server/session.ts). */
export const CLAIM_ERRORS = ["name", "pin", "taken", "limit", "bad", "session"] as const;
export type ClaimError = (typeof CLAIM_ERRORS)[number];
