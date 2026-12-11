import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { parseCbl } from "./cbl.js";

/**
 * Comic collections: story arcs (crossovers/events) and reading lists (incl. imported .cbl). Both
 * use the same resolved-or-descriptor membership: an item may point at an existing issue identity
 * OR carry a (series title, issue identifier) descriptor so the collection is complete before every
 * issue exists in the library. Resolution links descriptors to identities as issues appear.
 */

export interface ArcMemberInput {
  seriesTitle: string;
  issueIdentifier: string;
  issueIdentityId?: string | null;
}

export interface CollectionMember {
  position: number;
  seriesTitle: string;
  issueIdentifier: string;
  issueIdentityId: string | null;
}

export class ComicCollectionRepository {
  constructor(private readonly db: Db) {}

  // -- story arcs ------------------------------------------------------------

  async createArc(input: { name: string; publisher?: string | null; description?: string | null; externalRef?: string | null; monitored?: boolean }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("comic_story_arcs")
      .values({
        id,
        name: input.name,
        publisher: input.publisher ?? null,
        description: input.description ?? null,
        external_ref: input.externalRef ?? null,
        monitored: input.monitored ? 1 : 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async setArcMembers(arcId: string, members: ArcMemberInput[]): Promise<void> {
    await this.db.deleteFrom("comic_arc_issues").where("arc_id", "=", arcId).execute();
    if (members.length === 0) return;
    await this.db
      .insertInto("comic_arc_issues")
      .values(
        members.map((m, i) => ({
          arc_id: arcId,
          position: i,
          issue_identity_id: m.issueIdentityId ?? null,
          series_title: m.seriesTitle,
          issue_identifier: m.issueIdentifier,
        }))
      )
      .execute();
  }

  async listArcMembers(arcId: string): Promise<CollectionMember[]> {
    const rows = await this.db.selectFrom("comic_arc_issues").selectAll().where("arc_id", "=", arcId).orderBy("position").execute();
    return rows.map((r) => ({ position: r.position, seriesTitle: r.series_title, issueIdentifier: r.issue_identifier, issueIdentityId: r.issue_identity_id }));
  }

  // -- reading lists ---------------------------------------------------------

  async createReadingList(input: { name: string; description?: string | null; source?: string }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("comic_reading_lists")
      .values({ id, name: input.name, description: input.description ?? null, source: input.source ?? "manual", created_at: now, updated_at: now })
      .execute();
    return id;
  }

  async setReadingListItems(listId: string, items: ArcMemberInput[]): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const locked = await trx
        .updateTable("comic_reading_lists")
        .set({ updated_at: nowIso() })
        .where("id", "=", listId)
        .executeTakeFirst();
      if (Number(locked.numUpdatedRows ?? 0) !== 1) return;
      await this.#replaceReadingListItems(trx, listId, items);
    });
  }

  async listReadingListItems(listId: string): Promise<CollectionMember[]> {
    const rows = await this.db.selectFrom("comic_reading_list_items").selectAll().where("list_id", "=", listId).orderBy("position").execute();
    return rows.map((r) => ({ position: r.position, seriesTitle: r.series_title, issueIdentifier: r.issue_identifier, issueIdentityId: r.issue_identity_id }));
  }

  /** Imports a .cbl ComicBookLover reading list into a canonical reading list. */
  async importCbl(cblXml: string): Promise<{ listId: string; count: number }> {
    const parsed = parseCbl(cblXml);
    const items: ArcMemberInput[] = parsed.books.map((b) => ({ seriesTitle: b.series, issueIdentifier: b.issueIdentifier }));
    const listId = await this.db.transaction().execute(async (trx) => {
      const collections = new ComicCollectionRepository(trx);
      const id = await collections.createReadingList({ name: parsed.name, source: "cbl" });
      await collections.#replaceReadingListItems(trx, id, items);
      await collections.#resolveReadingListItems(trx, id, false);
      return id;
    });
    return { listId, count: items.length };
  }

  /**
   * Links list/arc descriptors to existing issue identities by matching (series title, issue
   * identifier). Idempotent — safe to re-run as issues appear in the library.
   */
  async resolveReadingListItems(listId: string): Promise<number> {
    return this.db.transaction().execute((trx) => this.#resolveReadingListItems(trx, listId, true));
  }

  async #replaceReadingListItems(db: Db, listId: string, items: ArcMemberInput[]): Promise<void> {
    await db.deleteFrom("comic_reading_list_items").where("list_id", "=", listId).execute();
    if (items.length === 0) return;
    await db
      .insertInto("comic_reading_list_items")
      .values(
        items.map((member, position) => ({
          list_id: listId,
          position,
          issue_identity_id: member.issueIdentityId ?? null,
          series_title: member.seriesTitle,
          issue_identifier: member.issueIdentifier,
        }))
      )
      .execute();
  }

  async #resolveReadingListItems(db: Db, listId: string, stampParent: boolean): Promise<number> {
    const items = await db
      .selectFrom("comic_reading_list_items")
      .selectAll()
      .where("list_id", "=", listId)
      .where("issue_identity_id", "is", null)
      .orderBy("position", "asc")
      .execute();
    const matches: Array<{ item: (typeof items)[number]; identityId: string }> = [];
    for (const item of items) {
      const match = await this.#findIssue(db, item.series_title, item.issue_identifier);
      if (match) matches.push({ item, identityId: match });
    }
    if (!matches.length) return 0;
    if (stampParent) {
      const locked = await db
        .updateTable("comic_reading_lists")
        .set({ updated_at: nowIso() })
        .where("id", "=", listId)
        .executeTakeFirst();
      if (Number(locked.numUpdatedRows ?? 0) !== 1) return 0;
    }
    let resolved = 0;
    for (const { item, identityId } of matches) {
      const updated = await db
        .updateTable("comic_reading_list_items")
        .set({ issue_identity_id: identityId })
        .where("list_id", "=", listId)
        .where("position", "=", item.position)
        .where("issue_identity_id", "is", null)
        .where("series_title", "=", item.series_title)
        .where("issue_identifier", "=", item.issue_identifier)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows ?? 0) === 1) resolved++;
    }
    return resolved;
  }

  async #findIssue(db: Db, seriesTitle: string, issueIdentifier: string): Promise<string | null> {
    const row = await db
      .selectFrom("comic_issues")
      .innerJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .select(["comic_issues.identity_id as id"])
      .where("comic_series.title", "=", seriesTitle)
      .where("comic_issues.issue_identifier", "=", issueIdentifier)
      .executeTakeFirst();
    return row?.id ?? null;
  }
}
