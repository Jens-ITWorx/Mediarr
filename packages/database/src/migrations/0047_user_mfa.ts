import type { Kysely } from "kysely";

/**
 * TOTP MFA and recovery codes (§32).
 *
 * `user_mfa.last_used_step` is the replay defence: a TOTP code remains numerically valid for its
 * whole 30-second step (plus skew), so without recording the last accepted step an observed code can
 * be reused inside that window. Recovery codes are stored only as hashes and are single-use.
 *
 * `mfa_challenges` holds the short-lived second-factor challenge issued after a correct password.
 * It exists as a durable row (not a JWT) so it can be revoked, is single-use, and cannot outlive its
 * expiry — a self-contained token would keep working until it expired no matter what the server did.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("user_mfa")
    .addColumn("user_id", "text", (c) => c.primaryKey().references("users.id").onDelete("cascade"))
    /** encrypted at rest when a secrets key is configured */
    .addColumn("secret", "text", (c) => c.notNull())
    .addColumn("confirmed_at", "text")
    .addColumn("last_used_step", "integer")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("mfa_recovery_codes")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("code_hash", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("used_at", "text")
    .execute();
  await db.schema
    .createIndex("mfa_recovery_codes_user")
    .on("mfa_recovery_codes")
    .columns(["user_id", "used_at"])
    .execute();

  await db.schema
    .createTable("mfa_challenges")
    .addColumn("token_hash", "text", (c) => c.primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("expires_at", "text", (c) => c.notNull())
    .addColumn("consumed_at", "text")
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("ip", "text")
    .execute();
  await db.schema
    .createIndex("mfa_challenges_user")
    .on("mfa_challenges")
    .columns(["user_id", "expires_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("mfa_challenges").execute();
  await db.schema.dropTable("mfa_recovery_codes").execute();
  await db.schema.dropTable("user_mfa").execute();
}
