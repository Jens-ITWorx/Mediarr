import type { IgdbGameInfo } from "./igdb.js";

/**
 * OM101 — owned games grouped by IGDB franchise across platforms ("Spyro" on PS1 and Switch).
 * Only reviewed IGDB matches carry a franchise; everything else is counted honestly, never guessed
 * from the title.
 */
export interface FranchiseGameRow {
  id: string;
  title: string;
  platform: string;
  info: IgdbGameInfo | null;
}

export interface FranchiseGroup {
  name: string;
  games: Array<{ id: string; title: string; platform: string; year: number | null }>;
  platforms: string[];
}

export interface FranchiseOverview {
  groups: FranchiseGroup[];
  /** games without a reviewed IGDB match */
  unmatched: number;
  /** reviewed before franchises were recorded: reviewing the match again fills them */
  unrecorded: number;
  /** IGDB lists no franchise for the game */
  standalone: number;
}

export function groupFranchises(rows: readonly FranchiseGameRow[]): FranchiseOverview {
  const groups = new Map<string, FranchiseGroup>();
  let unmatched = 0;
  let unrecorded = 0;
  let standalone = 0;
  for (const row of rows) {
    if (!row.info) {
      unmatched += 1;
      continue;
    }
    if (row.info.franchises === undefined) {
      unrecorded += 1;
      continue;
    }
    if (row.info.franchises.length === 0) {
      standalone += 1;
      continue;
    }
    for (const name of row.info.franchises) {
      const key = name.toLocaleLowerCase();
      const group = groups.get(key) ?? { name, games: [], platforms: [] };
      if (!group.games.some((game) => game.id === row.id))
        group.games.push({ id: row.id, title: row.title, platform: row.platform, year: row.info.year });
      if (!group.platforms.includes(row.platform)) group.platforms.push(row.platform);
      groups.set(key, group);
    }
  }
  const sorted = [...groups.values()]
    .map((group) => ({
      ...group,
      games: group.games.sort(
        (a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title) || a.platform.localeCompare(b.platform)
      ),
      platforms: group.platforms.sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => b.games.length - a.games.length || a.name.localeCompare(b.name));
  return { groups: sorted, unmatched, unrecorded, standalone };
}
