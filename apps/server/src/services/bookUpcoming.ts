import { type Db } from "@mediarr/database";

/**
 * OM031 — announced works of followed authors: works of a monitored author whose first
 * publication year is this year or later. The library only knows the publication YEAR of a work,
 * so that is what is shown; nothing is guessed. A work is searched automatically when the work and
 * its author are followed and at least one followed format is still wanted.
 */
export interface BookUpcomingWork {
  workId: string;
  title: string;
  authorId: string;
  authorName: string;
  year: number;
  seriesName: string | null;
  seriesPosition: number | null;
  monitored: boolean;
  wantedFormats: string[];
  autoSearch: boolean;
}

export async function listBookUpcoming(
  db: Db,
  now: Date = new Date()
): Promise<{ fromYear: number; works: BookUpcomingWork[] }> {
  const fromYear = now.getUTCFullYear();
  const works = await db
    .selectFrom("works as w")
    .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .select([
      "w.identity_id as workId",
      "w.title as title",
      "w.author_identity_id as authorId",
      "a.name as authorName",
      "w.first_published_year as year",
      "w.series_name as seriesName",
      "w.series_position as seriesPosition",
      "w.monitored as monitored",
    ])
    .where("a.monitored", "=", 1)
    .where("w.first_published_year", ">=", fromYear)
    .orderBy("w.first_published_year")
    .orderBy("a.name")
    .orderBy("w.title")
    .limit(500)
    .execute();
  const ids = works.map((work) => work.workId);
  const targets = ids.length
    ? await db
        .selectFrom("book_format_targets")
        .select(["work_identity_id", "format"])
        .where("work_identity_id", "in", ids)
        .where("monitored", "=", 1)
        .where("state", "=", "wanted")
        .execute()
    : [];
  const wanted = new Map<string, string[]>();
  for (const target of targets)
    wanted.set(target.work_identity_id, [...(wanted.get(target.work_identity_id) ?? []), target.format]);
  return {
    fromYear,
    works: works.map((work) => {
      const monitored = Number(work.monitored) === 1;
      const wantedFormats = [...new Set(wanted.get(work.workId) ?? [])].sort();
      return {
        workId: work.workId,
        title: work.title,
        authorId: work.authorId,
        authorName: work.authorName,
        year: Number(work.year),
        seriesName: work.seriesName,
        seriesPosition: work.seriesPosition,
        monitored,
        wantedFormats,
        autoSearch: monitored && wantedFormats.length > 0,
      };
    }),
  };
}
