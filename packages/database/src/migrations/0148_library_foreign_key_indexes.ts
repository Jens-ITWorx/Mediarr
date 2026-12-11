import type { Kysely } from "kysely";

/**
 * Library list performance (deep analysis 2026-11-05). The Books, Audiobooks, Creators and Games
 * lists sum disk sizes through correlated subqueries that filter child tables on these foreign
 * keys. SQLite does not index foreign keys on its own and PostgreSQL never does, so every subquery
 * could scan its whole table, once per row of the list. Index only; no data is rewritten. Every
 * statement is portable SQLite / PostgreSQL.
 *
 * `adult_scenes(file_asset_id)` backs the shared Adult file check (`hideAdultFile` and the library
 * search). Without it every checked file scanned the whole scene table; on 2026-11-06 one palette
 * search held the live server for minutes.
 */
const INDEXES: { name: string; table: string; columns: string[] }[] = [
  { name: "works_author_idx", table: "works", columns: ["author_identity_id"] },
  { name: "book_editions_work_idx", table: "book_editions", columns: ["work_identity_id"] },
  {
    name: "audiobook_editions_work_idx",
    table: "audiobook_editions",
    columns: ["work_identity_id"],
  },
  {
    name: "audiobook_representations_edition_idx",
    table: "audiobook_representations",
    columns: ["edition_identity_id"],
  },
  {
    name: "audiobook_parts_representation_idx",
    table: "audiobook_parts",
    columns: ["representation_id"],
  },
  { name: "creator_media_creator_idx", table: "creator_media", columns: ["creator_identity_id"] },
  { name: "game_editions_game_idx", table: "game_editions", columns: ["game_identity_id"] },
  { name: "adult_scenes_file_asset_idx", table: "adult_scenes", columns: ["file_asset_id"] },
];

export async function up<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of INDEXES)
    await db.schema
      .createIndex(index.name)
      .ifNotExists()
      .on(index.table)
      .columns(index.columns)
      .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of [...INDEXES].reverse())
    await db.schema.dropIndex(index.name).ifExists().execute();
}
