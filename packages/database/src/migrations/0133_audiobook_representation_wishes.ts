import { sql, type Kysely } from "kysely";

/**
 * Ledger #286 — Audiobook representation search and automatic upgrade detection.
 *
 * `audiobook_representation_wishes` records ONE wanted extra representation of an audiobook
 * edition beside its current copy:
 *
 * - `purpose = 'alternative'`: an operator asked for a second format/quality (for example a FLAC
 *   copy beside the MP3 one). `audio_target` is the exact rendition goal of that copy.
 * - `purpose = 'upgrade'`: the current copy is below the quality profile cutoff. `audio_target` is
 *   null while wanted (the edition's current profile target applies) and records the acquired
 *   target once filled; `source_representation_id` names the copy the upgrade supersedes. That
 *   copy is never overwritten — it is offered for reviewed retirement once the upgrade is filled.
 *
 * `status` is `wanted` until the wish is closed: `filled` (a completed acquisition imported the
 * representation named in `representation_id`) or `cancelled` (operator, or the cutoff became met
 * again). A partial unique index keeps at most one wanted wish per edition.
 *
 * `audiobook_representation_retirements` is the durable marker of a reviewed retirement of ONE
 * superseded copy. It is written under the edition lock BEFORE the deletion journal runs, so two
 * concurrent retirements can never recycle both copies; `retiring`/`review` rows block further
 * retirements of that edition until settled.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("audiobook_representation_wishes")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("edition_identity_id", "text", (c) =>
      c.notNull().references("audiobook_editions.identity_id").onDelete("cascade")
    )
    .addColumn("purpose", "text", (c) => c.notNull())
    .addColumn("audio_target", "text")
    .addColumn("label", "text", (c) => c.notNull())
    .addColumn("source_representation_id", "text")
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("representation_id", "text")
    .addColumn("reason", "text")
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addCheckConstraint(
      "audiobook_representation_wish_purpose",
      sql`purpose in ('alternative', 'upgrade')`
    )
    .addCheckConstraint(
      "audiobook_representation_wish_status",
      sql`(status = 'wanted' and representation_id is null) or (status = 'filled' and representation_id is not null) or (status = 'cancelled')`
    )
    .addCheckConstraint(
      "audiobook_representation_wish_target",
      sql`purpose = 'upgrade' or audio_target is not null`
    )
    .execute();
  await db.schema
    .createIndex("audiobook_representation_wishes_edition_idx")
    .on("audiobook_representation_wishes")
    .columns(["edition_identity_id", "status"])
    .execute();
  await sql`create unique index audiobook_representation_wishes_open_uq on audiobook_representation_wishes (edition_identity_id) where status = 'wanted'`.execute(
    db
  );

  await db.schema
    .createTable("audiobook_representation_retirements")
    .addColumn("representation_id", "text", (c) => c.primaryKey())
    .addColumn("edition_identity_id", "text", (c) =>
      c.notNull().references("audiobook_editions.identity_id").onDelete("cascade")
    )
    .addColumn("replacement_representation_id", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("plan_id", "text")
    .addColumn("reason", "text")
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addCheckConstraint(
      "audiobook_representation_retirement_state",
      sql`state in ('retiring', 'retired', 'review')`
    )
    .addCheckConstraint(
      "audiobook_representation_retirement_distinct",
      sql`representation_id <> replacement_representation_id`
    )
    .execute();
  // at most one unsettled retirement per edition
  await sql`create unique index audiobook_representation_retirements_open_uq on audiobook_representation_retirements (edition_identity_id) where state in ('retiring', 'review')`.execute(
    db
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // a wanted wish or an unsettled retirement is live operator intent / recovery evidence
  const live =
    await sql`select 1 from audiobook_representation_wishes where status = 'wanted' union all select 1 from audiobook_representation_retirements where state in ('retiring', 'review') limit 1`.execute(
      db
    );
  if (live.rows.length)
    throw new Error(
      "Wanted audiobook representation wishes or unsettled retirements exist; cancel or settle them before downgrading"
    );
  await db.schema.dropTable("audiobook_representation_retirements").ifExists().execute();
  await db.schema.dropTable("audiobook_representation_wishes").ifExists().execute();
}
