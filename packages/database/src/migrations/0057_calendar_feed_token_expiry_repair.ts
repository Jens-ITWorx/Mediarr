import { type Kysely, sql } from "kysely";

/**
 * Repairs credentials issued by the legacy calendar route after migration 0054 had already run.
 * Invalid creation evidence receives no renewed grace period and is expired at migration time.
 */
export const CALENDAR_TOKEN_LIFETIME_DAYS = 90;

export async function up<DB>(db: Kysely<DB>): Promise<void> {
  const migratedAt = new Date();
  const rows = await sql<{ id: string; created_at: string }>`
    select id, created_at from api_tokens where expires_at is null
  `.execute(db);
  for (const row of rows.rows) {
    const createdAt = new Date(String(row.created_at));
    const expiresAt = Number.isFinite(createdAt.getTime())
      ? new Date(
          createdAt.getTime() + CALENDAR_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1_000
        ).toISOString()
      : migratedAt.toISOString();
    await sql`
      update api_tokens set expires_at = ${expiresAt}
      where id = ${row.id} and expires_at is null
    `.execute(db);
  }
}

/** Repair data cannot be safely distinguished from pre-existing expiry evidence. */
export async function down<DB>(_db: Kysely<DB>): Promise<void> {}
