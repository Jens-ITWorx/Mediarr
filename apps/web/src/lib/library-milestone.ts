/**
 * VI112: a modest celebration when the library passes a round number. The milestone title is read
 * from the Recently added list Start already loads (newest first), so it is only known while it is
 * still among those rows; otherwise there is simply no card.
 */
export const MILESTONES = [100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 7500, 10000, 15000, 20000] as const;
export const MILESTONE_FRESH_MS = 14 * 24 * 60 * 60 * 1000;

export interface MilestoneRow {
  id: string;
  title: string;
  addedAt?: string | null;
}

export interface Milestone {
  count: number;
  id: string;
  title: string;
  addedAt: string;
}

export function libraryMilestone(
  total: unknown,
  newestFirst: readonly MilestoneRow[] | undefined,
  now = Date.now()
): Milestone | null {
  if (typeof total !== "number" || !Number.isInteger(total) || !newestFirst?.length) return null;
  const reached = [...MILESTONES].reverse().find((count) => total >= count);
  if (!reached) return null;
  const index = total - reached;
  const row = newestFirst[index];
  if (!row?.addedAt) return null;
  const at = Date.parse(row.addedAt);
  if (Number.isNaN(at) || now - at > MILESTONE_FRESH_MS || at > now + 60_000) return null;
  return { count: reached, id: row.id, title: row.title, addedAt: row.addedAt };
}

const KEY = "mediarr.milestones.seen";

export function milestoneKey(domain: "movie" | "series", count: number): string {
  return `${domain}:${count}`;
}

export function milestoneSeen(key: string, store: Pick<Storage, "getItem"> | null = safeStorage()): boolean {
  try {
    const seen = JSON.parse(store?.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(seen) && seen.includes(key);
  } catch {
    return false;
  }
}

export function markMilestoneSeen(key: string, store: Pick<Storage, "getItem" | "setItem"> | null = safeStorage()): void {
  try {
    const seen = JSON.parse(store?.getItem(KEY) ?? "[]") as unknown;
    const list = Array.isArray(seen) ? seen.filter((entry): entry is string => typeof entry === "string") : [];
    if (!list.includes(key)) store?.setItem(KEY, JSON.stringify([...list, key].slice(-50)));
  } catch {
    /* the card simply shows again next time */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
