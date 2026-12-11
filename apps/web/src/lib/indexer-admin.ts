/**
 * ST050 / ST051 / ST052 — pure helpers for the indexer list: the priority order as a ranked list,
 * temporary disabling with an automatic return, and the seed rule of a private tracker.
 */

/** ST051: the offered "switch off for…" choices in hours; `null` = until switched on by hand. */
export const DISABLE_CHOICES: readonly (number | null)[] = [24, 168, null];

export interface RankedIndexer {
  id: string;
  name: string;
  priority: number;
}

/** Lower priority runs first; equal priorities fall back to the name, exactly like the list sort. */
export function priorityOrder<T extends RankedIndexer>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
}

/**
 * ST050: move one indexer up or down in the order and return only the priority writes needed.
 * Neighbours with distinct priorities swap values; ties are first spread into 1..n so the move is
 * visible. Returns [] when the indexer is already at that end.
 */
export function movePriority(
  rows: readonly RankedIndexer[],
  id: string,
  direction: "up" | "down"
): { id: string; priority: number }[] {
  const ordered = priorityOrder(rows);
  const index = ordered.findIndex((row) => row.id === id);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= ordered.length) return [];
  const a = ordered[index]!, b = ordered[target]!;
  if (a.priority !== b.priority) return [{ id: a.id, priority: b.priority }, { id: b.id, priority: a.priority }];
  const moved = [...ordered];
  moved.splice(index, 1);
  moved.splice(target, 0, a);
  return moved.flatMap((row, position) => (row.priority === position + 1 ? [] : [{ id: row.id, priority: position + 1 }]));
}

/** ST052: the seed rule an indexer carries, or null when neither ratio nor time is set. */
export function seedRule(row: { seedRatio: number | null; seedTimeMinutes: number | null }): {
  ratio: number | null;
  hours: number | null;
} | null {
  const ratio = row.seedRatio != null && row.seedRatio > 0 ? row.seedRatio : null;
  const hours = row.seedTimeMinutes != null && row.seedTimeMinutes > 0 ? Math.round((row.seedTimeMinutes / 60) * 10) / 10 : null;
  return ratio === null && hours === null ? null : { ratio, hours };
}

/** ST052: a definition declaring `type: private` (or semi-private); unknown for other protocols. */
export function isPrivateTracker(privacy: string | null | undefined): boolean {
  return privacy === "private" || privacy === "semi-private";
}
