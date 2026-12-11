import type { Kysely } from "kysely";

/**
 * Desired-state management for policy sources (§26–§33).
 *
 * The Config Studio already versions a desired document and can roll back to one. What it could not
 * answer is the question an operator actually has after a week of use: "is what is running still
 * what I asked for, and if not, who changed it?"
 *
 * `policy_sources` pins WHERE a managed set comes from and at WHICH revision. Pinning is what makes
 * a sync reproducible: re-running it applies the same thing, and moving to a newer upstream is a
 * deliberate act with a visible diff rather than something that happens because a guide changed.
 *
 * `managed_items` records what each source owns, plus the operator's decision when they disagree
 * with it. An override is FIRST CLASS: a sync must never quietly overwrite a deliberate local edit,
 * and equally must never pretend the difference is not there.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("policy_sources")
    .addColumn("id", "text", (c) => c.primaryKey())
    /** which managed set this source feeds; `custom-formats` is the first */
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull())
    /** where the definitions come from; null for a source populated by hand/import */
    .addColumn("url", "text")
    /**
     * The revision the operator has DECIDED to run. Sync applies this revision, not "latest": an
     * upstream edit must never change a live library's behaviour on its own.
     */
    .addColumn("pinned_revision", "text")
    /** what the last successful sync actually applied — may lag the pin if a sync failed */
    .addColumn("last_synced_revision", "text")
    .addColumn("last_synced_at", "text")
    .addColumn("last_error", "text")
    .addColumn("enabled", "integer", (c) => c.notNull().defaultTo(1))
    /**
     * Whether an unmanaged local item with the same identity is ADOPTED by this source instead of
     * being duplicated. Off by default: adopting silently changes who owns an operator's own work.
     */
    .addColumn("auto_adopt", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("managed_items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("source_id", "text", (c) =>
      c.notNull().references("policy_sources.id").onDelete("cascade")
    )
    .addColumn("kind", "text", (c) => c.notNull())
    /** the source's own identifier (a TRaSH id, for example) — stable across renames */
    .addColumn("external_id", "text")
    /** the local name this maps to */
    .addColumn("name", "text", (c) => c.notNull())
    /** hash of the desired content at the applied revision — the baseline drift is measured from */
    .addColumn("desired_hash", "text", (c) => c.notNull())
    /** the revision this item's desired content came from */
    .addColumn("revision", "text")
    /**
     * managed  — the source owns it; a sync updates it
     * override — the operator changed it deliberately; a sync reports the difference and leaves it
     * ignored  — the operator does not want this item at all; a sync does not re-add it
     */
    .addColumn("mode", "text", (c) => c.notNull().defaultTo("managed"))
    .addColumn("override_reason", "text")
    .addColumn("adopted_at", "text")
    /** set when the SOURCE stopped shipping it; the local item is kept until a human decides */
    .addColumn("deprecated_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("managed_items_source_name_key", ["source_id", "kind", "name"])
    .execute();

  await db.schema
    .createIndex("managed_items_lookup")
    .on("managed_items")
    .columns(["kind", "name"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("managed_items").execute();
  await db.schema.dropTable("policy_sources").execute();
}
