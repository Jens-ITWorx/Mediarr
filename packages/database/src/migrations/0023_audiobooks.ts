import { type Kysely } from "kysely";

/**
 * First-class Audiobooks (M39). Author → Work → Audiobook Edition → Representation → Part(s), with
 * Chapters as structured edition-level metadata. Reuses the existing `authors`/`works` (an ebook and
 * an audiobook of the same Work coexist as sibling editions). The EDITION carries a Mediarr identity
 * so ISBN / Audible-ASIN / provider ids live on the identity graph as ALIASES (never the primary key);
 * multiple audiobook editions of one Work (different narrators/languages/abridged) legitimately coexist.
 *
 * Edition is NOT Representation: a multi-file MP3 source and a derived single M4B of the SAME narration
 * are two representations of one edition. Parts belong to a representation; chapters are logical (shared
 * across representations of an edition).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("audiobook_editions")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("work_identity_id", "text", (c) => c.notNull().references("works.identity_id").onDelete("cascade"))
    .addColumn("subtitle", "text")
    .addColumn("language", "text")
    .addColumn("abridged", "integer") // null=unknown, 0=unabridged, 1=abridged
    .addColumn("publisher", "text")
    .addColumn("publication_date", "text")
    .addColumn("isbn", "text") // identifies the EDITION (also mirrored as an identity alias)
    .addColumn("total_duration_seconds", "integer") // canonical/expected timeline (evidence)
    .addColumn("expected_part_count", "integer") // provider evidence for missing-part detection
    .addColumn("quality_profile_id", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("manual_locks", "text", (c) => c.notNull()) // JSON string[] of locked field names
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // multiple narrators per edition, ordered and sortable
  await db.schema
    .createTable("audiobook_narrators")
    .addColumn("edition_identity_id", "text", (c) => c.notNull().references("audiobook_editions.identity_id").onDelete("cascade"))
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("sort_name", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("audiobook_narrators_pk", ["edition_identity_id", "position"])
    .execute();

  // a concrete realization of the edition's timeline (multi-file MP3 / single M4B / ...)
  await db.schema
    .createTable("audiobook_representations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("edition_identity_id", "text", (c) => c.notNull().references("audiobook_editions.identity_id").onDelete("cascade"))
    .addColumn("kind", "text", (c) => c.notNull()) // multi-file | single-file
    .addColumn("container", "text") // measured container (m4b|mp3|m4a|...) — NEVER the extension
    .addColumn("quality", "text") // representation quality label
    .addColumn("source", "text", (c) => c.notNull()) // acquired | generated
    .addColumn("total_duration_seconds", "integer") // measured total across parts
    .addColumn("part_count", "integer", (c) => c.notNull())
    .addColumn("is_default", "integer", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull()) // wanted|validating|filled|incomplete|failed
    .addColumn("provenance", "text") // generated: JSON {sourceRepId, tool, toolVersion, options, ts, outputChecksum, chapterSource}
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // one file/part of a representation, with deterministic disc/part ordering + per-part duration
  await db.schema
    .createTable("audiobook_parts")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("representation_id", "text", (c) => c.notNull().references("audiobook_representations.id").onDelete("cascade"))
    .addColumn("disc_number", "integer") // null = single-disc
    .addColumn("part_number", "integer", (c) => c.notNull())
    .addColumn("file_asset_id", "text") // set once journaled-imported
    .addColumn("title", "text")
    .addColumn("duration_seconds", "integer")
    .addColumn("status", "text", (c) => c.notNull()) // expected|present|missing|duplicate
    .addUniqueConstraint("audiobook_parts_order_key", ["representation_id", "disc_number", "part_number"])
    .execute();

  // structured chapters — logical, per-edition; provenance + manual lock so provider lookups never
  // silently overwrite a manual correction
  await db.schema
    .createTable("audiobook_chapters")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("edition_identity_id", "text", (c) => c.notNull().references("audiobook_editions.identity_id").onDelete("cascade"))
    .addColumn("idx", "integer", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("start_seconds", "real", (c) => c.notNull())
    .addColumn("end_seconds", "real")
    .addColumn("source", "text", (c) => c.notNull()) // embedded|provider|manual
    .addColumn("locked", "integer", (c) => c.notNull()) // manual lock — provider evidence cannot overwrite
    .addColumn("provenance", "text")
    .addUniqueConstraint("audiobook_chapters_idx_key", ["edition_identity_id", "idx"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["audiobook_chapters", "audiobook_parts", "audiobook_representations", "audiobook_narrators", "audiobook_editions"]) {
    await db.schema.dropTable(t).execute();
  }
}
