import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("staged_derivations")
    .addColumn("retirement_evidence", "text")
    .execute();
  await db.schema
    .createTable("staged_derivation_artifact_holds")
    .addColumn("derivation_id", "text", (c) =>
      c.notNull().references("staged_derivations.id").onDelete("restrict")
    )
    .addColumn("role", "text", (c) => c.notNull())
    .addColumn("path", "text", (c) => c.notNull())
    .addColumn("normalized_path", "text", (c) => c.notNull())
    .addColumn("device_id", "text")
    .addColumn("inode", "text")
    .addPrimaryKeyConstraint("staged_derivation_artifact_holds_pk", ["derivation_id", "role"])
    .addCheckConstraint(
      "staged_derivation_artifact_holds_role",
      sql`role in ('stage', 'partial', 'target')`
    )
    .addCheckConstraint(
      "staged_derivation_artifact_holds_identity",
      sql`(device_id is null and inode is null) or (device_id is not null and inode is not null)`
    )
    .execute();
  await db.schema
    .createIndex("staged_derivation_artifact_holds_path")
    .on("staged_derivation_artifact_holds")
    .column("normalized_path")
    .execute();
  await db.schema
    .createIndex("staged_derivation_artifact_holds_object")
    .on("staged_derivation_artifact_holds")
    .columns(["device_id", "inode"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const retired =
    await sql`select 1 from staged_derivations where retirement_evidence is not null limit 1`.execute(
      db
    );
  const held = await sql`select 1 from staged_derivation_artifact_holds limit 1`.execute(db);
  if (retired.rows.length || held.rows.length)
    throw new Error(
      "Retired staged derivations retain safety evidence; downgrade requires a pre-retirement backup"
    );
  await db.schema.dropTable("staged_derivation_artifact_holds").execute();
  await db.schema.alterTable("staged_derivations").dropColumn("retirement_evidence").execute();
}
