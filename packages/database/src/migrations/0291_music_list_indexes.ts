import type { Kysely } from "kysely";

/**
 * AU-A01 (UX audit 2026-11-10): the Music artist list sums disk sizes per artist through
 * album_groups → album_editions → tracks → files. Without an index on the parent keys SQLite chose
 * to scan every track-file mapping once per artist (live: about 95 s for 274 artists). Index only;
 * no data is rewritten. Portable SQLite / PostgreSQL.
 */
const INDEXES: { name: string; table: string; columns: string[] }[] = [
  { name: "album_groups_artist_idx", table: "album_groups", columns: ["artist_identity_id"] },
  { name: "album_editions_group_idx", table: "album_editions", columns: ["album_group_identity_id"] },
  { name: "music_representation_files_edition_idx", table: "music_representation_files", columns: ["edition_id"] },
];

export async function up<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of INDEXES)
    await db.schema.createIndex(index.name).ifNotExists().on(index.table).columns(index.columns).execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of [...INDEXES].reverse()) await db.schema.dropIndex(index.name).ifExists().execute();
}
