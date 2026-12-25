import { nowIso, type Db } from "@mediarr/database";
import { BookMonitoringService } from "@mediarr/books";

/**
 * Built-in "Missing books" and "Missing audiobooks" Hunt campaigns (audit 2026-12-24, finding 5).
 *
 * Readarr searched its Wanted list on a schedule; Mediarr does that through Hunt. Comics already get
 * a "Missing comics" campaign once a series is followed (comicAdoption.ts); books and audiobooks get
 * theirs the same way, once something of that kind is wanted. Added once per kind: a campaign the
 * owner pauses or deletes stays that way, and an existing missing campaign for the domain (or a
 * global one, which already covers it) is respected.
 *
 * Only "missing" campaigns are seeded. Book Hunt has no cutoff model: a book target is wanted or
 * fulfilled, there is no quality ranking to upgrade along. Audiobooks keep their opt-in cutoff
 * campaign, which an owner creates explicitly.
 */
export const BOOKS_HUNT_MARKER = "builtin.books-hunt.v1";
export const AUDIOBOOKS_HUNT_MARKER = "builtin.audiobooks-hunt.v1";

interface CampaignCreator {
  createCampaign(input: { name: string; type: "missing"; domain: string }): Promise<string>;
}

async function ensureCampaign(
  db: Db,
  hunt: CampaignCreator,
  spec: { marker: string; domain: string; name: string; wanted: () => Promise<boolean> }
): Promise<boolean> {
  const marker = await db.selectFrom("app_settings").select("key").where("key", "=", spec.marker).executeTakeFirst();
  if (marker) return false;
  if (!(await spec.wanted())) return false;
  const existing = await db
    .selectFrom("campaigns")
    .select("id")
    .where("type", "=", "missing")
    .where((eb) => eb.or([eb("domain", "=", spec.domain), eb("domain", "is", null)]))
    .executeTakeFirst();
  // as for comics: the campaign first, then the marker, so a failed creation is retried next tick
  if (!existing) await hunt.createCampaign({ name: spec.name, type: "missing", domain: spec.domain });
  const now = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key: spec.marker, value: JSON.stringify({ at: now, created: !existing }), updated_at: now })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  return !existing;
}

/** Seeds the book and audiobook campaigns when their kind first has something wanted. */
export async function ensureLibraryHuntCampaigns(
  db: Db,
  hunt: CampaignCreator
): Promise<{ books: boolean; audiobooks: boolean }> {
  const books = await ensureCampaign(db, hunt, {
    marker: BOOKS_HUNT_MARKER,
    domain: "book",
    name: "Missing books",
    wanted: async () => (await new BookMonitoringService(db).wantedPage(null, 1)).length > 0,
  });
  const audiobooks = await ensureCampaign(db, hunt, {
    marker: AUDIOBOOKS_HUNT_MARKER,
    domain: "audiobook",
    name: "Missing audiobooks",
    // a followed edition of a followed work by a followed author: what audiobook Hunt scans
    wanted: async () =>
      (await db
        .selectFrom("audiobook_editions as e")
        .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
        .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
        .select("e.identity_id")
        .where("e.monitored", "=", 1)
        .where("w.monitored", "=", 1)
        .where("a.monitored", "=", 1)
        .limit(1)
        .executeTakeFirst()) !== undefined,
  });
  return { books, audiobooks };
}
