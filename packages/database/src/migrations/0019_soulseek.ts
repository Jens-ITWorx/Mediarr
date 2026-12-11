import { type Kysely } from "kysely";

/**
 * Soulseek / slskd acquisition (M22). Soulseek peer folders are MUTABLE, so every evaluation/grab
 * persists an IMMUTABLE candidate snapshot — a historical Decision Inspector record must never
 * change because a peer later modified a folder. Peer reliability history informs (never overrides)
 * scoring. slskd itself is an external service configured as a normal Mediarr integration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("soulseek_candidate_snapshots")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("search_id", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("candidate", "text", (c) => c.notNull()) // JSON PeerCandidate (peer + file listing + sizes)
    .addColumn("completeness", "text") // JSON CompletenessEvidence
    .addColumn("match_evidence", "text", (c) => c.notNull()) // JSON identity/matching evidence
    .addColumn("peer_score", "integer", (c) => c.notNull())
    .addColumn("decision", "text", (c) => c.notNull()) // selected|rejected|pending
    .addColumn("reason", "text")
    .addColumn("captured_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("soulseek_snapshots_ref_idx")
    .on("soulseek_candidate_snapshots")
    .columns(["resource_ref", "captured_at"])
    .execute();

  await db.schema
    .createTable("soulseek_peer_history")
    .addColumn("username", "text", (c) => c.primaryKey())
    .addColumn("successes", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("failures", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("last_result", "text") // success|failure|offline
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("soulseek_peer_history").execute();
  await db.schema.dropTable("soulseek_candidate_snapshots").execute();
}
