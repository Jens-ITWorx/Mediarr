import type { Db } from "@mediarr/database";
import { describeRelatedItem, RELATION_REF, type RelatedItem } from "./mediaRelations.js";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";

/**
 * SN108: one franchise across media — everything reachable through curated related-media links
 * from one title (films, series, books, audiobooks, games, music…), plus the film collections those
 * titles belong to with the parts the library has and the parts it lacks. Read-only and bounded;
 * private titles outside the session's scope are never listed and never followed.
 */
export const FRANCHISE_MAX_ITEMS = 60;
export const FRANCHISE_MAX_DEPTH = 4;
const MAX_COLLECTIONS = 5;

export interface FranchiseCollection {
  id: string;
  title: string;
  domain: string;
  members: { title: string; year: number | null; route: string | null; inLibrary: boolean }[];
}

export interface Franchise {
  ref: string;
  items: RelatedItem[];
  collections: FranchiseCollection[];
  /** more linked titles exist than were followed */
  truncated: boolean;
}

async function visible(db: Db, ref: string, adult: boolean): Promise<boolean> {
  const [kind, id] = [ref.slice(0, ref.lastIndexOf(":")), ref.slice(ref.lastIndexOf(":") + 1)];
  if (kind === "movie")
    return Boolean(
      await db.selectFrom("movies").select("identity_id").where("identity_id", "=", id).where(videoLibraryVisibilityPredicate("movie", adult)).executeTakeFirst()
    );
  if (kind === "series")
    return Boolean(
      await db.selectFrom("series").select("identity_id").where("identity_id", "=", id).where(videoLibraryVisibilityPredicate("series", adult)).executeTakeFirst()
    );
  return true;
}

export async function franchiseFor(db: Db, ref: string, adult: boolean): Promise<Franchise> {
  const start = ref.toLowerCase();
  const items: RelatedItem[] = [];
  const seen = new Set<string>([start]);
  let frontier = [start];
  let truncated = false;
  const startItem = RELATION_REF.test(start) && (await visible(db, start, adult)) ? await describeRelatedItem(db, start) : null;
  if (!startItem) return { ref: start, items: [], collections: [], truncated: false };
  items.push(startItem);
  for (let depth = 0; depth < FRANCHISE_MAX_DEPTH && frontier.length > 0; depth++) {
    const rows = await db
      .selectFrom("media_relations")
      .select(["from_ref", "to_ref"])
      .where((eb) => eb.or([eb("from_ref", "in", frontier), eb("to_ref", "in", frontier)]))
      .orderBy("created_at")
      .limit(400)
      .execute();
    const next: string[] = [];
    for (const row of rows)
      for (const other of [row.from_ref, row.to_ref]) {
        if (seen.has(other) || !RELATION_REF.test(other)) continue;
        seen.add(other);
        if (items.length >= FRANCHISE_MAX_ITEMS) {
          truncated = true;
          continue;
        }
        if (!(await visible(db, other, adult))) continue;
        const item = await describeRelatedItem(db, other);
        // a link to a removed title stays dormant and is never followed
        if (!item) continue;
        items.push(item);
        next.push(other);
      }
    frontier = next;
  }
  const memberships = await db
    .selectFrom("media_collection_members as m")
    .innerJoin("media_collections as c", "c.identity_id", "m.collection_identity_id")
    .select(["c.identity_id as id", "c.title", "c.domain"])
    .where("c.deleted_at", "is", null)
    .where("m.resource_ref", "in", items.map((item) => item.ref))
    .groupBy(["c.identity_id", "c.title", "c.domain"])
    .limit(MAX_COLLECTIONS)
    .execute();
  const collections: FranchiseCollection[] = [];
  for (const collection of memberships) {
    const members = await db
      .selectFrom("media_collection_members")
      .select(["resource_ref", "member_identity_id", "title", "year"])
      .where("collection_identity_id", "=", collection.id)
      .orderBy("position")
      .limit(100)
      .execute();
    let hidden = false;
    const out: FranchiseCollection["members"] = [];
    for (const member of members) {
      const inLibrary = member.member_identity_id !== null;
      // a member that is a private title keeps the whole collection out (as on Start)
      if (inLibrary && !(await visible(db, member.resource_ref, adult))) {
        hidden = true;
        break;
      }
      const described = inLibrary ? await describeRelatedItem(db, member.resource_ref) : null;
      out.push({ title: member.title, year: member.year, route: described?.route ?? null, inLibrary: inLibrary && described !== null });
    }
    if (!hidden) collections.push({ id: collection.id, title: collection.title, domain: collection.domain, members: out });
  }
  return { ref: start, items, collections, truncated };
}
