import type { Db } from "@mediarr/database";

/**
 * FS035 — whether each movie edition is followed, for the edition tabs on the Files section.
 * An edition is followed when at least one of its representations (slots) is monitored; an edition
 * without any representation has no recorded intent and reads as `null` (unknown), never followed.
 */
export async function movieEditionMonitoring(
  db: Db,
  editionIds: readonly string[]
): Promise<Map<string, boolean | null>> {
  const ids = [...new Set(editionIds.filter((id) => typeof id === "string" && id.length > 0))];
  const out = new Map<string, boolean | null>(ids.map((id) => [id, null]));
  if (!ids.length) return out;
  const rows = await db
    .selectFrom("movie_representations")
    .select(["edition_id", "monitored"])
    .where("edition_id", "in", ids)
    .execute();
  for (const row of rows) {
    const followed = row.monitored === 1;
    out.set(row.edition_id, out.get(row.edition_id) === true || followed);
  }
  return out;
}
