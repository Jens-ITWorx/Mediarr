import type { Kysely } from "kysely";

/** Recorded literal credits, bound to an issue/source revision; never a person identity or retention proof. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("comic_issue_creator_observations")
    .addColumn("issue_identity_id", "text", c => c.notNull().references("comic_issues.identity_id").onDelete("cascade"))
    .addColumn("source_kind", "text", c => c.notNull())
    .addColumn("file_asset_id", "text", c => c.references("file_assets.id").onDelete("cascade"))
    .addColumn("source_revision", "text", c => c.notNull())
    .addColumn("source_binding", "text", c => c.notNull())
    .addColumn("state", "text", c => c.notNull())
    .addColumn("observed_at", "text", c => c.notNull())
    .addPrimaryKeyConstraint("comic_issue_creator_observations_pk", ["issue_identity_id", "source_kind"])
    .execute();
  await db.schema.createTable("comic_issue_creator_labels")
    .addColumn("issue_identity_id", "text", c => c.notNull())
    .addColumn("source_kind", "text", c => c.notNull())
    .addColumn("role", "text", c => c.notNull())
    .addColumn("label_key", "text", c => c.notNull())
    .addColumn("label", "text", c => c.notNull())
    .addPrimaryKeyConstraint("comic_issue_creator_labels_pk", ["issue_identity_id", "source_kind", "role", "label_key"])
    .addForeignKeyConstraint("comic_issue_creator_labels_observation_fk", ["issue_identity_id", "source_kind"], "comic_issue_creator_observations", ["issue_identity_id", "source_kind"], c => c.onDelete("cascade"))
    .execute();
  await db.schema.createIndex("comic_issue_creator_labels_lookup").on("comic_issue_creator_labels").columns(["label_key", "role", "issue_identity_id"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("comic_issue_creator_labels").ifExists().execute();
  await db.schema.dropTable("comic_issue_creator_observations").ifExists().execute();
}
