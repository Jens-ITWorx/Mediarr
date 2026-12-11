import { type Kysely } from "kysely";

/**
 * V4-S1 — durable, resumable secret-key rotation. Re-encrypting every stored secret under a new key is
 * a multi-row, multi-store operation; a crash mid-rotation must NOT leave the deployment in a silent
 * mixed-key state. This table records each rotation so a restart can RESUME it and so the key
 * fingerprint is flipped ONLY after every store has been re-encrypted AND verified under the new key.
 *
 *  - from_fingerprint / to_fingerprint: the key identities the rotation moves between (never the keys).
 *  - state: reencrypting → verifying → complete, or failed.
 *  - progress: JSON { doneStores: string[] } so a resume skips stores already re-encrypted (re-running
 *    one is harmless — reencrypt is idempotent — but progress avoids needless work).
 * At most one non-terminal rotation exists at a time (enforced by the service).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("secret_rotations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("from_fingerprint", "text")
    .addColumn("to_fingerprint", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull()) // reencrypting | verifying | complete | failed
    .addColumn("progress", "text", (c) => c.notNull()) // JSON { doneStores: string[] }
    .addColumn("reason", "text")
    .addColumn("started_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .execute();
  await db.schema.createIndex("secret_rotations_state").on("secret_rotations").columns(["state"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("secret_rotations").execute();
}
