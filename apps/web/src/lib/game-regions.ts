/**
 * OM098: a game's local editions grouped per region (EU, US, JP …) with their revisions, so several
 * regional dumps read as groups instead of one unordered list. Editions without a region form one
 * "unknown" group (key null) that is listed last and never merged into a named region.
 */
export interface RegionGroup {
  region: string | null;
  count: number;
  missing: number;
  revisions: string[];
}

export function gameRegionGroups(
  editions: readonly { region: string | null; revision: string | null; availability: string }[]
): RegionGroup[] {
  const groups = new Map<string | null, RegionGroup>();
  for (const edition of editions) {
    const region = typeof edition.region === "string" && edition.region.trim() ? edition.region.trim() : null;
    const group = groups.get(region) ?? { region, count: 0, missing: 0, revisions: [] };
    group.count += 1;
    if (edition.availability !== "observed") group.missing += 1;
    if (edition.revision && !group.revisions.includes(edition.revision)) group.revisions.push(edition.revision);
    groups.set(region, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, revisions: [...group.revisions].sort() }))
    .sort((a, b) =>
      a.region === null ? 1 : b.region === null ? -1 : a.region.localeCompare(b.region)
    );
}

/** The editions of one region; `undefined` keeps every edition, `null` keeps those without one. */
export function editionsInRegion<T extends { region: string | null }>(
  editions: readonly T[],
  region: string | null | undefined
): T[] {
  if (region === undefined) return [...editions];
  return editions.filter((edition) => {
    const own = typeof edition.region === "string" && edition.region.trim() ? edition.region.trim() : null;
    return own === region;
  });
}
