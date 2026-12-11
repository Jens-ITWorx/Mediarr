import { type Kysely, sql } from "kysely";

/** Existing credentials receive a finite grace lifetime instead of remaining valid forever. */
export const LEGACY_TOKEN_LIFETIME_DAYS = 90;

export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("api_tokens").addColumn("expires_at", "text").execute();

  const rows = await sql<{ id: string; created_at: string }>`
    select id, created_at from api_tokens where expires_at is null
  `.execute(db);
  for (const row of rows.rows) {
    const createdAt = new Date(String(row.created_at));
    const base = Number.isFinite(createdAt.getTime()) ? createdAt : new Date();
    const expiresAt = new Date(
      base.getTime() + LEGACY_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1_000
    ).toISOString();
    await sql`update api_tokens set expires_at = ${expiresAt} where id = ${row.id}`.execute(db);
  }

  await db.schema
    .createIndex("api_tokens_expires_at_idx")
    .on("api_tokens")
    .column("expires_at")
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropIndex("api_tokens_expires_at_idx").execute();
  await db.schema.alterTable("api_tokens").dropColumn("expires_at").execute();
}
