import { sql, type Db } from "@mediarr/database";

/**
 * FS055 / VI063 — for add-title search hits that are already in the library: whether the title is
 * followed, and what is on disk. A movie reports its best present file's import quality; a series
 * reports how many of its aired, followed episodes have a file. Read-only presentation.
 */
export type LibrarySearchState =
  | { kind: "movie"; monitored: boolean; hasFile: boolean; quality: string | null }
  | { kind: "series"; monitored: boolean; episodesWithFile: number; episodesWanted: number };

export async function librarySearchStates(
  db: Db,
  domain: "movie" | "series",
  ids: readonly string[]
): Promise<Map<string, LibrarySearchState>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const out = new Map<string, LibrarySearchState>();
  if (!unique.length) return out;
  if (domain === "movie") {
    const movies = await db
      .selectFrom("movies")
      .select(["identity_id", "monitored"])
      .where("identity_id", "in", unique)
      .execute();
    const files = await db
      .selectFrom("movie_editions as e")
      .innerJoin("movie_edition_files as mf", "mf.edition_id", "e.id")
      .innerJoin("file_assets as f", "f.id", "mf.file_asset_id")
      .select(["e.movie_identity_id", "e.is_default", "f.import_quality", "f.size_bytes"])
      .where("e.movie_identity_id", "in", unique)
      .where("f.missing_since", "is", null)
      .execute();
    for (const movie of movies) {
      const present = files
        .filter((file) => file.movie_identity_id === movie.identity_id)
        .sort((a, b) => b.is_default - a.is_default || Number(b.size_bytes ?? 0) - Number(a.size_bytes ?? 0));
      out.set(movie.identity_id, {
        kind: "movie",
        monitored: movie.monitored === 1,
        hasFile: present.length > 0,
        quality: present.find((file) => file.import_quality)?.import_quality ?? null,
      });
    }
    return out;
  }
  const today = new Date().toISOString().slice(0, 10);
  const rows = await db
    .selectFrom("series as s")
    .leftJoin("episodes as e", (join) =>
      join
        .onRef("e.series_identity_id", "=", "s.identity_id")
        .on("e.monitored", "=", 1)
        .on("e.season_number", ">", 0)
        .on("e.air_date", "is not", null)
        .on("e.air_date", "<=", today)
    )
    .select([
      "s.identity_id",
      "s.monitored",
      sql<number>`count(distinct e.identity_id)`.as("wanted"),
      sql<number>`count(distinct case when exists (select 1 from episode_file_mappings m join file_assets f on f.id = m.file_asset_id where m.episode_identity_id = e.identity_id and f.missing_since is null) then e.identity_id end)`.as(
        "withFile"
      ),
    ])
    .where("s.identity_id", "in", unique)
    .groupBy(["s.identity_id", "s.monitored"])
    .execute();
  for (const row of rows)
    out.set(row.identity_id, {
      kind: "series",
      monitored: row.monitored === 1,
      episodesWithFile: Number(row.withFile),
      episodesWanted: Number(row.wanted),
    });
  return out;
}
