export interface BookSeriesWork {
  identityId: string;
  title: string;
  seriesName: string | null;
  seriesPosition: number | null;
  year: number | null;
  monitored?: boolean;
  monitoring?: { stored: boolean | null; author: boolean | null; effective: boolean | null };
  formats: {
    id?: string;
    format: string;
    requirement: string;
    state: string;
    monitored: boolean;
    qualityProfileId?: string | null;
    editionId?: string | null;
  }[];
}

export interface BookSeriesAuthor {
  identityId: string;
  name: string;
  monitored: boolean;
  works: BookSeriesWork[];
}

export interface BookSeriesGroup {
  key: string;
  authorId: string;
  authorName: string;
  authorMonitored: boolean;
  name: string;
  works: BookSeriesWork[];
}

/** Recorded series metadata is explicit user curation. It does not infer unrecorded volumes. */
export function bookSeriesGroups(authors: BookSeriesAuthor[]): BookSeriesGroup[] {
  const groups = new Map<string, BookSeriesGroup>();
  for (const author of authors) {
    for (const work of author.works) {
      const name = work.seriesName?.trim();
      if (!name) continue;
      // Author identity is part of the namespace; equal names across authors stay separate.
      const key = `${author.identityId}\u0000${name}`;
      const group = groups.get(key) ?? {
        key,
        authorId: author.identityId,
        authorName: author.name,
        authorMonitored: author.monitored,
        name,
        works: [],
      };
      group.works.push(work);
      groups.set(key, group);
    }
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      works: group.works.sort((a, b) => {
        if (a.seriesPosition == null)
          return b.seriesPosition == null ? a.title.localeCompare(b.title) : 1;
        if (b.seriesPosition == null) return -1;
        return a.seriesPosition - b.seriesPosition || a.title.localeCompare(b.title);
      }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.authorName.localeCompare(b.authorName));
}

export function knownMissingFormats(work: BookSeriesWork): string[] {
  return work.formats
    .filter((target) => target.requirement === "required" && target.state === "wanted")
    .map((target) => target.format);
}

export function isBookSeriesParentSuppressed(work: BookSeriesWork): boolean {
  return (
    work.monitoring?.stored === true &&
    work.monitoring.author === false &&
    work.monitoring.effective === false
  );
}

/** Compare detail targets with the catalog row without assuming response ordering or target IDs. */
export function sameKnownFormatFacts(
  detail: readonly {
    format: string;
    requirement: string;
    state: string;
    monitored: boolean;
    editionId: string | null;
    qualityProfileId: string | null;
  }[],
  catalog: readonly {
    format: string;
    requirement: string;
    state: string;
    monitored: boolean;
    editionId?: string | null;
    qualityProfileId?: string | null;
  }[]
): boolean {
  if (detail.length !== catalog.length) return false;
  const remaining = [...detail];
  for (const expected of catalog) {
    const index = remaining.findIndex(
      (actual) =>
        actual.format === expected.format &&
        actual.requirement === expected.requirement &&
        actual.state === expected.state &&
        actual.monitored === expected.monitored &&
        actual.editionId === (expected.editionId ?? null) &&
        actual.qualityProfileId === (expected.qualityProfileId ?? null)
    );
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return remaining.length === 0;
}

/** Turn a click into a format intent draft without waking the parent Author. */
export function toggleRequiredFormatMonitoring<
  T extends { requirement: string; monitored: boolean },
>(formats: readonly T[]): T[] | null {
  const required = formats.filter((target) => target.requirement === "required");
  if (!required.length) return null;
  const follow = required.some((target) => !target.monitored);
  return formats.map((target) =>
    target.requirement === "required" ? { ...target, monitored: follow } : { ...target }
  );
}
