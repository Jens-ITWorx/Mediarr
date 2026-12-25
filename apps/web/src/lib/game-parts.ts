/** What a Switch file is for its game: the game itself, an update or DLC. */
export interface GamePart {
  kind: "base" | "update" | "dlc";
  version: number | null;
  name: string;
}

interface Entry {
  part?: GamePart | null;
  availability: "observed" | "missing";
}

const ORDER: Readonly<Record<GamePart["kind"], number>> = { base: 0, update: 1, dlc: 2 };

/** True when only updates or DLC are on disk: those do nothing without the base game. */
export function baseGameMissing(editions: readonly Entry[]): boolean {
  const present = editions.filter((edition) => edition.availability === "observed");
  return present.length > 0 && present.every((edition) => edition.part && edition.part.kind !== "base");
}

/** The base game first, then updates, then DLC by name; files without a part keep their place. */
export function orderByPart<T extends Entry>(editions: readonly T[]): T[] {
  if (!editions.some((edition) => edition.part)) return [...editions];
  const rank = (edition: T) => (edition.part ? ORDER[edition.part.kind] : 0);
  return [...editions].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.part?.name ?? "").localeCompare(b.part?.name ?? "", undefined, { numeric: true })
  );
}
