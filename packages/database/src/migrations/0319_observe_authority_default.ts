import { sql, type Kysely } from "kysely";

/** Make the existing normal/non-Observe default explicit for transaction-owned authority fences. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`insert into app_settings (key, value, updated_at)
    values ('runtime.denyAllSideEffects', '0', ${new Date().toISOString()})
    on conflict (key) do nothing`.execute(db);
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // This row is operational state after initialization. Never delete a later operator choice
  // (especially Observe='1') or infer ownership from a value shared with pre-existing settings.
}
