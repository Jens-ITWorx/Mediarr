import { type Kysely } from "kysely";

/**
 * Durable Soulseek transfer records (M22). A transfer survives process restarts: its state, the
 * (immutable) candidate it is downloading, the target album and completed path are persisted, so a
 * `soulseek.poll` job can resume polling/importing after a restart without state loss. The final
 * import itself is crash-safe via the File Operation Journal; this record is the durable outer loop.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("soulseek_transfers")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("album_identity_id", "text", (c) => c.notNull())
    .addColumn("snapshot_id", "text") // the selected candidate's immutable snapshot
    .addColumn("username", "text", (c) => c.notNull())
    .addColumn("candidate", "text", (c) => c.notNull()) // JSON PeerCandidate
    .addColumn("state", "text", (c) => c.notNull()) // queued|downloading|completed|imported|failed
    .addColumn("completed_path", "text")
    .addColumn("error", "text")
    .addColumn("correlation_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("soulseek_transfers_state_idx").on("soulseek_transfers").column("state").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("soulseek_transfers").execute();
}
