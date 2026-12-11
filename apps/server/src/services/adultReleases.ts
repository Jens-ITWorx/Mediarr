import type { ReleaseGroup, SearchEvent } from "@mediarr/indexers";

/**
 * Release-level adult privacy filter (ADULT_DOMAIN_PLAN, interactive search): any release offered
 * in the Torznab/Newznab adult category range 6000–6999 is withheld from users outside the adult
 * scope. A group is withheld when ANY of its sources declares such a category.
 */
export const isAdultCategory = (category: number): boolean => category >= 6000 && category <= 6999;

export const isAdultReleaseGroup = (group: ReleaseGroup): boolean =>
  group.sources.some((source) => source.categories.some(isAdultCategory));

export const withoutAdultGroups = (groups: ReleaseGroup[]): ReleaseGroup[] =>
  groups.filter((group) => !isAdultReleaseGroup(group));

/** The same search event with adult release groups removed (non-release events pass through). */
export function withoutAdultReleases(event: SearchEvent): SearchEvent {
  switch (event.type) {
    case "results":
      return {
        ...event,
        newGroups: withoutAdultGroups(event.newGroups),
        updatedGroups: withoutAdultGroups(event.updatedGroups),
      };
    case "done":
      return { ...event, groups: withoutAdultGroups(event.groups) };
    default:
      return event;
  }
}
