/** OM047 — narrator filter and narrator sort for the audiobook library. */
export interface NarratedLike {
  narrators?: readonly string[] | undefined;
}

/** True when any edition of the work has a narrator matching the typed text (case-insensitive). */
export function matchesNarrator(editions: readonly NarratedLike[], typed: string): boolean {
  const needle = typed.trim().toLocaleLowerCase();
  if (!needle) return true;
  return editions.some((edition) =>
    (edition.narrators ?? []).some((name) => name.toLocaleLowerCase().includes(needle))
  );
}

/** The first narrator name used to sort; works without a narrator sort last. */
export function narratorSortKey(edition: NarratedLike): string | null {
  const first = (edition.narrators ?? []).map((name) => name.trim()).find(Boolean);
  return first ?? null;
}

export function compareNarrators(a: NarratedLike, b: NarratedLike): number {
  const left = narratorSortKey(a);
  const right = narratorSortKey(b);
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left.localeCompare(right, undefined, { sensitivity: "base" });
}

/**
 * OM057: the total listening time of the library in whole hours, counting each work once (its
 * first edition, as the list shows it). Null when no duration is known.
 */
export function totalListeningHours(primaries: readonly { totalDurationSeconds?: number | null | undefined }[]): number | null {
  let seconds = 0;
  for (const edition of primaries)
    if (typeof edition.totalDurationSeconds === "number" && Number.isFinite(edition.totalDurationSeconds) && edition.totalDurationSeconds > 0)
      seconds += edition.totalDurationSeconds;
  return seconds > 0 ? Math.max(1, Math.round(seconds / 3600)) : null;
}
