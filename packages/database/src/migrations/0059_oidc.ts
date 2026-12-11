import type { Kysely } from "kysely";

/**
 * OIDC stores only account links and short-lived, single-use authorization state.
 * Access/refresh/id tokens are deliberately never persisted. PKCE verifier and nonce are derived
 * from the opaque state with the deployment secret, so the database never contains either secret.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("oidc_states")
    .addColumn("state_hash", "text", (c) => c.primaryKey())
    .addColumn("purpose", "text", (c) => c.notNull())
    .addColumn("user_id", "text", (c) => c.references("users.id").onDelete("cascade"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("expires_at", "text", (c) => c.notNull())
    .addColumn("consumed_at", "text")
    .execute();
  await db.schema
    .createIndex("oidc_states_expiry")
    .on("oidc_states")
    .columns(["expires_at", "consumed_at"])
    .execute();

  await db.schema
    .createTable("oidc_identities")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("issuer", "text", (c) => c.notNull())
    .addColumn("subject", "text", (c) => c.notNull())
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("email", "text")
    .addColumn("display_name", "text")
    .addColumn("linked_at", "text", (c) => c.notNull())
    .addColumn("last_login_at", "text")
    .execute();
  await db.schema
    .createIndex("oidc_identity_subject_unique")
    .unique()
    .on("oidc_identities")
    .columns(["issuer", "subject"])
    .execute();
  await db.schema
    .createIndex("oidc_identity_user_unique")
    .unique()
    .on("oidc_identities")
    .columns(["issuer", "user_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("oidc_identities").execute();
  await db.schema.dropTable("oidc_states").execute();
}
