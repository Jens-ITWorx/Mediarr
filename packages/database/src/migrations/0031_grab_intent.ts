import { type Kysely, sql } from "kysely";

/**
 * Durable grab intent + idempotency (R4). A grab is now recorded DURABLY as `pending` BEFORE the
 * external download client is ever touched, so a crash between "start the download" and "persist the
 * record" can never leave an unmanaged download with no Mediarr row. `idempotency_key` (deterministic
 * per resource+representation+release) is guarded by a partial unique index over the ACTIVE grab
 * states, so a retry after a lost `add()` response cannot start a duplicate download — the second
 * insert conflicts and the caller adopts the existing intent. Terminal states (imported/failed/
 * abandoned) drop out of the index so a legitimate re-grab (e.g. after failure) is allowed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").addColumn("idempotency_key", "text").execute();

  await sql`create unique index grabs_active_idempotency on grabs (idempotency_key) where idempotency_key is not null and status in ('pending','sent','downloading','completed')`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists grabs_active_idempotency`.execute(db);
  await db.schema.alterTable("grabs").dropColumn("idempotency_key").execute();
}
