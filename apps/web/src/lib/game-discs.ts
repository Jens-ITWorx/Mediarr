/**
 * OM094 — a multi-disc game as one set: how many discs it has (the highest disc number seen, or a
 * "Disc 1 of 3" in a path) and which discs are absent or missing on disk. A missing disc makes the
 * game unplayable, so it is surfaced as a warning on the game.
 */
export interface DiscEdition {
  region: string | null;
  revision: string | null;
  discNumber: number | null;
  path: string | null;
  availability: "observed" | "missing";
}

export interface DiscSet {
  /** region · revision, empty for an unnamed set */
  label: string;
  total: number;
  missing: number[];
}

const OF_TOTAL = /\b(?:disc|disk|cd|schijf)\s*\d+\s*(?:of|van|\/)\s*(\d+)\b/i;

export function discSets(editions: readonly DiscEdition[]): DiscSet[] {
  const groups = new Map<string, DiscEdition[]>();
  for (const edition of editions) {
    if (edition.discNumber == null || edition.discNumber < 1) continue;
    const key = [edition.region ?? "", edition.revision ?? ""].join(" · ");
    groups.set(key, [...(groups.get(key) ?? []), edition]);
  }
  const sets: DiscSet[] = [];
  for (const [key, discs] of groups) {
    const declared = Math.max(
      0,
      ...discs.map((d) => Number(OF_TOTAL.exec(d.path ?? "")?.[1] ?? 0)).filter((n) => n > 0 && n <= 20)
    );
    const highest = Math.max(...discs.map((d) => d.discNumber ?? 0));
    const total = Math.max(declared, highest);
    if (total < 2) continue;
    const present = new Set(
      discs.filter((d) => d.availability === "observed").map((d) => d.discNumber as number)
    );
    const missing: number[] = [];
    for (let n = 1; n <= total; n++) if (!present.has(n)) missing.push(n);
    sets.push({ label: key === " · " ? "" : key.replace(/^ · | · $/g, ""), total, missing });
  }
  return sets;
}
