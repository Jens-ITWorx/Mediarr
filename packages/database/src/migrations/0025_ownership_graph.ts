import { type Kysely } from "kysely";

/**
 * Torrent Data Ownership Graph (M29) — a canonical PHYSICAL ownership model that answers "who still
 * needs these bytes?". A physical file is identified by filesystem identity (device + inode), never by
 * name+size. Ownership claims connect one physical file to its owners (torrent, cross-seeded torrent,
 * library media file, import source, recycle/tombstone), so removing one owner can be proven safe or
 * unsafe before any byte is touched. Deletion is PLANNED here, never executed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("physical_files")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("device_id", "text", (c) => c.notNull())
    .addColumn("inode", "text", (c) => c.notNull())
    .addColumn("size_bytes", "integer", (c) => c.notNull())
    .addColumn("link_count", "integer", (c) => c.notNull())
    .addColumn("sample_hash", "text") // computed only when disambiguation truly needs it (never TBs by default)
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    .addUniqueConstraint("physical_files_identity_key", ["device_id", "inode"])
    .execute();

  await db.schema
    .createTable("ownership_claims")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("physical_file_id", "text", (c) => c.notNull().references("physical_files.id").onDelete("cascade"))
    .addColumn("owner_kind", "text", (c) => c.notNull()) // torrent|library|import-source|recycle|tombstone
    .addColumn("owner_ref", "text", (c) => c.notNull()) // torrent hash | file_asset id | import id | ...
    .addColumn("path", "text", (c) => c.notNull()) // the path THIS owner references the bytes through
    .addColumn("active", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("removed_at", "text")
    .addUniqueConstraint("ownership_claims_key", ["physical_file_id", "owner_kind", "owner_ref"])
    .execute();

  await db.schema
    .createTable("owned_torrents")
    .addColumn("id", "text", (c) => c.primaryKey()) // `${client_id}:${hash}`
    .addColumn("client_id", "text", (c) => c.notNull())
    .addColumn("hash", "text", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("save_path", "text")
    .addColumn("category", "text")
    .addColumn("tags", "text") // JSON string[]
    .addColumn("state", "text")
    .addColumn("progress", "real")
    .addColumn("tracker", "text")
    .addColumn("ratio", "real")
    .addColumn("seed_time_seconds", "integer")
    .addColumn("seed_contract", "text") // JSON {minRatio,minSeedTimeSeconds,trackerRequired}
    .addColumn("mediarr_ref", "text") // linked Mediarr acquisition identity (null = unregistered)
    .addColumn("missing", "integer", (c) => c.notNull()) // content files not found on disk
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("torrent_content")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("torrent_id", "text", (c) => c.notNull().references("owned_torrents.id").onDelete("cascade"))
    .addColumn("rel_path", "text", (c) => c.notNull())
    .addColumn("abs_path", "text", (c) => c.notNull())
    .addColumn("size_bytes", "integer", (c) => c.notNull())
    .addColumn("physical_file_id", "text") // null while missing
    .addColumn("missing", "integer", (c) => c.notNull())
    .addUniqueConstraint("torrent_content_key", ["torrent_id", "rel_path"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["torrent_content", "owned_torrents", "ownership_claims", "physical_files"]) {
    await db.schema.dropTable(t).execute();
  }
}
