// Bug coins (owner ruling, 2026-12-02), named once for the server and the page: a player earns
// COINS_PER_KILL for every bug a saved life killed and spends them on cosmetics. Earned in game
// only, never bought with money, and never anything that changes play or score.
export const COINS_PER_KILL = 1;

/** Everything coins unlock, with its price. */
export const UNLOCK_COSTS = { hat: 50 } as const;
export type UnlockItem = keyof typeof UNLOCK_COSTS;
export const UNLOCK_ITEMS = Object.keys(UNLOCK_COSTS) as UnlockItem[];
export const [HAT] = UNLOCK_ITEMS as [UnlockItem];

export const isUnlockItem = (v: unknown): v is UnlockItem => typeof v === "string" && Object.hasOwn(UNLOCK_COSTS, v);
