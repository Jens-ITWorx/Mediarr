import { sql, type Kysely } from "kysely";

/** Advisory pair decisions only. No cascading asset/user FK can erase the review history. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("integrity_duplicate_assessments")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("low_asset_id", "text", (c) => c.notNull())
    .addColumn("high_asset_id", "text", (c) => c.notNull())
    .addColumn("generation", "integer", (c) => c.notNull())
    .addColumn("current_event_id", "text", (c) => c.notNull())
    .addColumn("privacy_scope", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("integrity_duplicate_assessments_pair", ["low_asset_id", "high_asset_id"])
    .addCheckConstraint("integrity_duplicate_assessments_order", sql`low_asset_id < high_asset_id`)
    .addCheckConstraint(
      "integrity_duplicate_assessments_generation",
      sql`generation >= 1 and generation <= 2147483647`
    )
    .addCheckConstraint(
      "integrity_duplicate_assessments_privacy",
      sql`privacy_scope in ('public', 'adult')`
    )
    .execute();
  await db.schema
    .createTable("integrity_duplicate_assessment_events")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("assessment_id", "text", (c) =>
      c.notNull().references("integrity_duplicate_assessments.id")
    )
    .addColumn("generation", "integer", (c) => c.notNull())
    .addColumn("classification", "text", (c) => c.notNull())
    .addColumn("reason_code", "text", (c) => c.notNull())
    .addColumn("actor_id", "text", (c) => c.notNull())
    .addColumn("reviewed_at", "text", (c) => c.notNull())
    .addColumn("evidence_schema_version", "integer", (c) => c.notNull())
    .addColumn("evidence_hash", "text", (c) => c.notNull())
    .addColumn("evidence_snapshot", "text", (c) => c.notNull())
    .addColumn("request_id", "text", (c) => c.notNull())
    .addColumn("request_hash", "text", (c) => c.notNull())
    .addColumn("previous_event_id", "text")
    .addUniqueConstraint("integrity_duplicate_assessment_generation", [
      "assessment_id",
      "generation",
    ])
    .addUniqueConstraint("integrity_duplicate_assessment_request", ["actor_id", "request_id"])
    .addCheckConstraint(
      "integrity_duplicate_event_generation",
      sql`generation >= 1 and generation <= 2147483647`
    )
    .addCheckConstraint(
      "integrity_duplicate_event_decision",
      sql`(
      (classification = 'keep_distinct' and reason_code in ('declared_variant', 'different_edition', 'different_rendition', 'different_recording_context', 'intentional_separate_copy')) or
      (classification = 'review_redundant_copy' and reason_code = 'possible_redundant_copy') or
      (classification = 'unresolved' and reason_code in ('insufficient_evidence', 'conflicting_evidence')) or
      (classification = 'reopened' and reason_code = 'reopened')
    )`
    )
    .execute();
}
export async function down<DB>(db: Kysely<DB>): Promise<void> {
  const [heads, events] = await Promise.all([
    sql<{
      count: number | string;
    }>`select count(*) as count from integrity_duplicate_assessments`.execute(db),
    sql<{
      count: number | string;
    }>`select count(*) as count from integrity_duplicate_assessment_events`.execute(db),
  ]);
  if (Number(heads.rows[0]?.count) > 0 || Number(events.rows[0]?.count) > 0)
    throw new Error(
      "Cannot roll back durable duplicate assessment history; retain the audit tables"
    );
  await db.schema.dropTable("integrity_duplicate_assessment_events").execute();
  await db.schema.dropTable("integrity_duplicate_assessments").execute();
}
