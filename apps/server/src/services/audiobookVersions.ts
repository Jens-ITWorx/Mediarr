import type { AudiobookVersion } from "@mediarr/contracts/list-responses";
import type { Db } from "@mediarr/database";

const MAX_VERSIONS = 20;

/**
 * OM051: the editions of one work side by side — narrators, length, abridgement and year — so
 * a choice between narrators is visible. Empty when the work has a single edition. Only stored
 * catalogue facts; nothing is looked up.
 */
export async function audiobookVersions(db: Db, workId: string): Promise<AudiobookVersion[]> {
  const editions = await db
    .selectFrom("audiobook_editions")
    .select(["identity_id", "subtitle", "total_duration_seconds", "abridged", "publication_date", "monitored", "language"])
    .where("work_identity_id", "=", workId)
    .orderBy("identity_id")
    .limit(MAX_VERSIONS + 1)
    .execute();
  if (editions.length < 2) return [];
  const shown = editions.slice(0, MAX_VERSIONS);
  const narrators = await db
    .selectFrom("audiobook_narrators")
    .select(["edition_identity_id", "name"])
    .where("edition_identity_id", "in", shown.map((edition) => edition.identity_id))
    .orderBy("edition_identity_id")
    .orderBy("position")
    .execute();
  const byEdition = new Map<string, string[]>();
  for (const row of narrators)
    byEdition.set(row.edition_identity_id, [...(byEdition.get(row.edition_identity_id) ?? []), row.name]);
  return shown.map((edition) => {
    const year = edition.publication_date ? Number(edition.publication_date.slice(0, 4)) : Number.NaN;
    return {
      identityId: edition.identity_id,
      subtitle: edition.subtitle,
      narrators: byEdition.get(edition.identity_id) ?? [],
      durationSeconds: edition.total_duration_seconds,
      abridged: edition.abridged === null ? null : edition.abridged === 1,
      year: Number.isInteger(year) ? year : null,
      language: edition.language,
      monitored: edition.monitored === 1,
    };
  });
}
