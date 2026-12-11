import type { Kysely } from "kysely";

/**
 * Import Lists as a product (§7–§10), plus the deletion tombstones §10 depends on.
 *
 * The invariant that makes lists safe to leave running: **a deliberate removal must not be undone by
 * the next sync.** A list that still contains something Mediarr was told to remove will otherwise
 * re-add it within the hour, and the operator's decision quietly loses to a remote feed. So a removal
 * records a TOMBSTONE with its reason, and list evaluation consults it.
 *
 * Exclusions are the operator's own "never from this list" (or "never at all") statement, kept
 * separately from tombstones because the two answer different questions: a tombstone says
 * "this was removed and why", an exclusion says "do not bring this in".
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // --- scheduling / targeting / health on the existing list source ---
  for (const [column, type, def] of [
    ["interval_minutes", "integer", 360],
    ["last_run_at", "text", null],
    ["next_run_at", "text", null],
    ["last_error", "text", null],
    ["health", "text", "unknown"],
    ["items_last_run", "integer", 0],
    ["target_root", "text", null],
    ["quality_profile_id", "text", null],
    /** all | future-only | none — what a newly added entity should monitor */
    ["monitor_mode", "text", "all"],
    /** JSON: { minYear, maxYear, includeGenres, excludeGenres, titleContains } */
    ["filters", "text", "{}"],
    ["tags", "text", "[]"],
    ["updated_at", "text", null],
  ] as const) {
    await db.schema
      .alterTable("list_sources")
      .addColumn(column, type as "text", (c) => (def === null ? c : c.defaultTo(def)))
      .execute();
  }

  await db.schema
    .createTable("list_exclusions")
    .addColumn("id", "text", (c) => c.primaryKey())
    /** null = excluded from EVERY list, not just one */
    .addColumn("source_id", "text")
    .addColumn("external_key", "text")
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .execute();
  await db.schema
    .createIndex("list_exclusions_lookup")
    .on("list_exclusions")
    .columns(["source_id", "external_key"])
    .execute();

  /**
   * Why an entity left the library. The reason matters: `manually_deleted` means the operator
   * decided, and a list must not overrule that; `storage_offline` means we simply cannot see it, and
   * re-adding would be wrong for a completely different reason.
   */
  await db.schema
    .createTable("deletion_tombstones")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("resource_ref", "text")
    .addColumn("identity_id", "text")
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("detail", "text")
    /** false = a list may re-add it; true = the removal was deliberate and stands */
    .addColumn("blocks_reacquire", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("cleared_at", "text")
    .execute();
  await db.schema
    .createIndex("deletion_tombstones_active")
    .on("deletion_tombstones")
    .columns(["cleared_at", "blocks_reacquire"])
    .execute();
  await db.schema
    .createIndex("deletion_tombstones_identity")
    .on("deletion_tombstones")
    .columns(["identity_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("deletion_tombstones").execute();
  await db.schema.dropTable("list_exclusions").execute();
  for (const column of [
    "interval_minutes",
    "last_run_at",
    "next_run_at",
    "last_error",
    "health",
    "items_last_run",
    "target_root",
    "quality_profile_id",
    "monitor_mode",
    "filters",
    "tags",
    "updated_at",
  ]) {
    await db.schema.alterTable("list_sources").dropColumn(column).execute();
  }
}
