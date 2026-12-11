import { type Kysely, sql } from "kysely";

/**
 * Dispatch-outcome states (C2/B4). Adds `dispatching` and `dispatch_unknown` to the ACTIVE grab
 * states covered by the idempotency index, so a retry while a dispatch outcome is still unknown (the
 * client may already hold the download) cannot start a duplicate. Terminal states (imported/failed/
 * abandoned) remain outside the index, so a legitimate re-grab after a PROVEN rejection is allowed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists grabs_active_idempotency`.execute(db);
  await sql`create unique index grabs_active_idempotency on grabs (idempotency_key) where idempotency_key is not null and status in ('pending','dispatching','dispatch_unknown','sent','downloading','completed')`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists grabs_active_idempotency`.execute(db);
  await sql`create unique index grabs_active_idempotency on grabs (idempotency_key) where idempotency_key is not null and status in ('pending','sent','downloading','completed')`.execute(db);
}
