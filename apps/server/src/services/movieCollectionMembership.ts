import type { Db } from "@mediarr/database";

/**
 * FS113 — the collections a movie belongs to, with its place in each ("2 of 3"), for the movie
 * detail hero. Deleted collections are left out; the place follows the collection's own order.
 */
export interface MovieCollectionMembership {
  id: string;
  title: string;
  position: number;
  total: number;
}

export async function movieCollectionMemberships(
  db: Db,
  movieId: string
): Promise<MovieCollectionMembership[]> {
  const ref = `movie:${movieId}`;
  const owning = await db
    .selectFrom("media_collection_members as m")
    .innerJoin("media_collections as c", "c.identity_id", "m.collection_identity_id")
    .select(["c.identity_id", "c.title"])
    .where("c.deleted_at", "is", null)
    .where((eb) => eb.or([eb("m.resource_ref", "=", ref), eb("m.member_identity_id", "=", movieId)]))
    .execute();
  const out: MovieCollectionMembership[] = [];
  for (const collection of [...new Map(owning.map((row) => [row.identity_id, row])).values()]) {
    const members = await db
      .selectFrom("media_collection_members")
      .select(["resource_ref", "member_identity_id"])
      .where("collection_identity_id", "=", collection.identity_id)
      .orderBy("position")
      .orderBy("id")
      .execute();
    const index = members.findIndex(
      (member) => member.resource_ref === ref || member.member_identity_id === movieId
    );
    if (index < 0) continue;
    out.push({ id: collection.identity_id, title: collection.title, position: index + 1, total: members.length });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}
