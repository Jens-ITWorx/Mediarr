import { sql, type Kysely } from "kysely";

/** Immutable admission/preimage evidence survives generic event/decision/job retention. No media IO. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("video_upgrade_admissions")
    .addColumn("grab_id", "text", column => column.primaryKey())
    .addColumn("record_kind", "text", column => column.notNull().defaultTo("admission"))
    .addColumn("sequence_value", "text")
    .addColumn("resource_ref", "text", column => column.notNull())
    .addColumn("correlation_id", "text", column => column.notNull())
    .addColumn("slot_key", "text")
    .addColumn("captured_at", "text", column => column.notNull())
    .addColumn("witness", "text")
    .addCheckConstraint("video_upgrade_admission_kind", sql`(record_kind='admission' and sequence_value is null) or (record_kind='sequence' and grab_id='@video-history-sequence' and witness is null and sequence_value is not null and length(sequence_value)<=16)`)
    .addCheckConstraint("video_upgrade_admission_lengths", sql`length(grab_id) <= 200 and length(resource_ref) <= 256 and length(slot_key) <= 200 and length(witness) <= 65536`)
    .execute();
  await db.schema.createTable("video_upgrade_history")
    .addColumn("id", "text", column => column.primaryKey())
    .addColumn("grab_id", "text", column => column.notNull())
    .addColumn("plan_id", "text", column => column.notNull())
    .addColumn("target_key", "text", column => column.notNull())
    .addColumn("entry_kind", "text", column => column.notNull())
    .addColumn("kind", "text", column => column.notNull())
    .addColumn("parent_id", "text", column => column.notNull())
    .addColumn("item_id", "text", column => column.notNull())
    .addColumn("edition_id", "text")
    .addColumn("representation_id", "text")
    .addColumn("slot_key", "text", column => column.notNull())
    .addColumn("prepared_at", "text", column => column.notNull())
    .addColumn("completed_at", "text")
    .addColumn("commit_sequence", "bigint")
    .addColumn("state", "text", column => column.notNull().defaultTo("prepared"))
    .addColumn("verdict", "text", column => column.notNull().defaultTo("replacement_unconfirmed"))
    .addColumn("reason", "text", column => column.notNull().defaultTo("classification_unknown"))
    .addColumn("private_scope", "text")
    .addColumn("preimage", "text", column => column.notNull())
    .addColumn("observations", "text", column => column.notNull().defaultTo("{}"))
    .addColumn("completion", "text")
    .addUniqueConstraint("video_upgrade_history_target_unique", ["grab_id", "plan_id", "target_key"])
    .addCheckConstraint("video_upgrade_history_state", sql`entry_kind in ('plan','replacement') and kind in ('movie','series') and state in ('prepared','completed') and verdict in ('upgraded','replacement_unconfirmed','old_retained') and ((state='prepared' and completed_at is null and completion is null and commit_sequence is null) or (state='completed' and completed_at is not null and completion is not null and commit_sequence>0 and commit_sequence<=9007199254740991))`)
    .addCheckConstraint("video_upgrade_history_lengths", sql`length(target_key)=64 and length(preimage)<=262144 and length(observations)<=65536 and length(completion)<=65536`)
    .execute();
  await db.schema.createIndex("video_upgrade_history_parent_idx").on("video_upgrade_history").columns(["kind", "parent_id", "completed_at", "id"]).execute();
  await db.schema.createIndex("video_upgrade_history_recent_idx").on("video_upgrade_history").columns(["kind", "state", "verdict", "completed_at", "parent_id", "id"]).execute();
  await db.schema.createIndex("video_upgrade_history_plan_idx").on("video_upgrade_history").columns(["grab_id", "plan_id", "entry_kind"]).execute();
  await sql`insert into video_upgrade_admissions (grab_id,record_kind,sequence_value,resource_ref,correlation_id,slot_key,captured_at,witness) values ('@video-history-sequence','sequence','0','internal:video-history','internal:video-history',null,${new Date().toISOString()},null)`.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("video_upgrade_history").execute();
  await db.schema.dropTable("video_upgrade_admissions").execute();
}
