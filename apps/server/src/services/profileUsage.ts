import type { Db } from "@mediarr/database";

/**
 * ST006: per quality profile, how many library titles and import lists use it, plus the version
 * setups (representation profiles) whose slots point at it. The library can be filtered by setup,
 * so each setup carries its own title count for a link that opens exactly that filtered view.
 */
export interface ProfileUsageSetup {
  id: string;
  name: string;
  domain: string;
  titles: number;
}
export interface ProfileUsage {
  movies: number;
  series: number;
  lists: number;
  comics?: number;
  setups: ProfileUsageSetup[];
}

function slotProfileIds(raw: string): string[] | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    return value
      .map((slot: unknown) =>
        slot &&
        typeof slot === "object" &&
        typeof (slot as { qualityProfileId?: unknown }).qualityProfileId === "string"
          ? (slot as { qualityProfileId: string }).qualityProfileId
          : null
      )
      .filter((id): id is string => id !== null);
  } catch {
    return null;
  }
}

export async function readProfileUsage(db: Db): Promise<Record<string, ProfileUsage>> {
  const [movies, series, lists, setups, movieSetups, seriesSetups, profiles, comics] =
    await Promise.all([
      db
        .selectFrom("movie_representations as r")
        .innerJoin("movie_editions as e", "e.id", "r.edition_id")
        .select((eb) => [
          "r.quality_profile_id as profileId",
          eb.fn.count<number>("e.movie_identity_id").distinct().as("n"),
        ])
        .where("r.quality_profile_id", "is not", null)
        .groupBy("r.quality_profile_id")
        .execute(),
      db
        .selectFrom("episode_representations as r")
        .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
        .select((eb) => [
          "r.quality_profile_id as profileId",
          eb.fn.count<number>("e.series_identity_id").distinct().as("n"),
        ])
        .where("r.quality_profile_id", "is not", null)
        .groupBy("r.quality_profile_id")
        .execute(),
      db
        .selectFrom("list_sources")
        .select((eb) => ["quality_profile_id as profileId", eb.fn.countAll<number>().as("n")])
        .where("quality_profile_id", "is not", null)
        .groupBy("quality_profile_id")
        .execute(),
      db
        .selectFrom("representation_profiles")
        .select(["id", "name", "domain", "slots"])
        .orderBy("name")
        .execute(),
      db
        .selectFrom("movies")
        .select((eb) => ["representation_profile_id as setupId", eb.fn.countAll<number>().as("n")])
        .where("representation_profile_id", "is not", null)
        .groupBy("representation_profile_id")
        .execute(),
      db
        .selectFrom("series")
        .select((eb) => ["representation_profile_id as setupId", eb.fn.countAll<number>().as("n")])
        .where("representation_profile_id", "is not", null)
        .groupBy("representation_profile_id")
        .execute(),
      db.selectFrom("quality_profiles").select("id").execute(),
      db
        .selectFrom("comic_series")
        .select((eb) => ["quality_profile_id as profileId", eb.fn.countAll<number>().as("n")])
        .where("quality_profile_id", "is not", null)
        .groupBy("quality_profile_id")
        .execute(),
    ]);
  const usage: Record<string, ProfileUsage> = {};
  for (const { id } of profiles) usage[id] = { movies: 0, series: 0, lists: 0, setups: [] };
  const add = (
    rows: { profileId: string | null; n: number | string }[],
    key: "movies" | "series" | "lists"
  ) => {
    for (const row of rows)
      if (row.profileId && usage[row.profileId]) usage[row.profileId]![key] = Number(row.n);
  };
  add(movies, "movies");
  add(series, "series");
  add(lists, "lists");
  for (const row of comics)
    if (row.profileId && usage[row.profileId]) usage[row.profileId]!.comics = Number(row.n);
  const setupTitles = new Map<string, number>();
  for (const row of [...movieSetups, ...seriesSetups])
    if (row.setupId)
      setupTitles.set(row.setupId, (setupTitles.get(row.setupId) ?? 0) + Number(row.n));
  for (const setup of setups) {
    const ids = slotProfileIds(setup.slots);
    if (!ids) continue;
    for (const id of new Set(ids)) {
      usage[id]?.setups.push({
        id: setup.id,
        name: setup.name,
        domain: setup.domain,
        titles: setupTitles.get(setup.id) ?? 0,
      });
    }
  }
  return usage;
}
