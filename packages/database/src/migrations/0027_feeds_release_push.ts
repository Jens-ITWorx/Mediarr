import { type Kysely } from "kysely";

/**
 * Durable Feed Catch-up + Release Push (M32). Feed cursors make indexer/RSS ingestion restart-safe and
 * gap-aware (bounded downtime catch-up), with a durable seen-ledger for cross-run/cross-indexer
 * deduplication by canonical candidate identity. The Release Push boundary lets external tools
 * (autobrr) submit candidate EVIDENCE that flows through validate → identify → Decision Engine →
 * policy → accept/reject — never a trusted download instruction. Every ingress is audited + explainable.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("feed_cursors")
    .addColumn("id", "text", (c) => c.primaryKey()) // feed identity (e.g. "indexer:<id>")
    .addColumn("last_seen_key", "text") // canonical identity of the newest processed item
    .addColumn("last_pub_at", "text") // newest observed publication time
    .addColumn("last_poll_at", "text")
    .addColumn("last_success_at", "text")
    .addColumn("gap_detected", "integer", (c) => c.notNull())
    .addColumn("catchup_state", "text") // JSON {pagesRemaining, sinceKey, ...} while catching up
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // durable dedupe ledger: canonical candidate key → first seen (per feed), so overlapping pages /
  // multiple indexers / feed+push never acquire twice
  await db.schema
    .createTable("feed_seen")
    .addColumn("feed_id", "text", (c) => c.notNull())
    .addColumn("candidate_key", "text", (c) => c.notNull())
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("feed_seen_pk", ["feed_id", "candidate_key"])
    .execute();

  await db.schema
    .createTable("release_push_events")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("token_id", "text")
    .addColumn("source", "text", (c) => c.notNull())
    .addColumn("received_at", "text", (c) => c.notNull())
    .addColumn("candidate", "text", (c) => c.notNull()) // JSON of the submitted candidate
    .addColumn("candidate_key", "text", (c) => c.notNull())
    .addColumn("validation", "text", (c) => c.notNull()) // ok | reason
    .addColumn("identity_result", "text") // matched resourceRef | null
    .addColumn("policy_result", "text") // JSON {score, decision}
    .addColumn("accepted", "integer", (c) => c.notNull())
    .addColumn("reason", "text")
    .addColumn("acquisition_result", "text")
    .addColumn("dry_run", "integer", (c) => c.notNull())
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .addColumn("idempotency_key", "text")
    .execute();

  // replay/idempotency protection — a repeated push with the same key is deduped
  await db.schema.createIndex("release_push_idempotency").on("release_push_events").columns(["idempotency_key"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["release_push_events", "feed_seen", "feed_cursors"]) {
    await db.schema.dropTable(t).execute();
  }
}
