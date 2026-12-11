import { sql, type Kysely } from "kysely";

/** Original import identity survives worker loss and metadata deletion. No file effects. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("domain_import_completions")
    .addColumn("plan_id", "text", c => c.primaryKey())
    .addColumn("domain", "text", c => c.notNull())
    .addColumn("entity_id", "text", c => c.notNull())
    .addColumn("parent_id", "text")
    .addColumn("origin_job_id", "text")
    .addColumn("origin_actor_id", "text")
    .addColumn("operation_ref", "text", c => c.notNull())
    .addColumn("source_key", "text", c => c.notNull())
    .addColumn("payload", "text", c => c.notNull())
    .addColumn("payload_sha256", "text", c => c.notNull())
    .addColumn("status", "text", c => c.notNull())
    .addColumn("result", "text")
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("completed_at", "text")
    .execute();
  await db.schema.createIndex("domain_import_completion_subject")
    .on("domain_import_completions").columns(["domain", "entity_id", "status"]).execute();
  await db.schema.createIndex("domain_import_completion_origin")
    .on("domain_import_completions").columns(["domain", "operation_ref", "source_key"]).unique().execute();
  await db.schema.createIndex("domain_import_completion_parent")
    .on("domain_import_completions").columns(["domain", "parent_id", "status"]).execute();
  await db.schema.createIndex("domain_import_completion_active_subject")
    .on("domain_import_completions").columns(["domain", "entity_id"]).unique()
    .where(sql<boolean>`status <> 'completed'`).execute();
  await db.schema.createTable("domain_import_completion_reviews")
    .addColumn("id", "text", c => c.primaryKey())
    .addColumn("plan_id", "text", c => c.notNull())
    .addColumn("payload_sha256", "text", c => c.notNull())
    .addColumn("review_revision", "text", c => c.notNull())
    .addColumn("evidence_revision", "text", c => c.notNull())
    .addColumn("actor_id", "text", c => c.notNull())
    .addColumn("job_id", "text", c => c.notNull().unique())
    .addColumn("created_at", "text", c => c.notNull()).execute();
  await db.schema.createIndex("domain_import_review_plan").on("domain_import_completion_reviews").column("plan_id").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("domain_import_completion_reviews").execute();
  await db.schema.dropTable("domain_import_completions").execute();
}
