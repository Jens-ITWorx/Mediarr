import { type Kysely, sql } from "kysely";

/**
 * V3-H9 — an external download job may be actively owned by AT MOST ONE acquisition intent. Without
 * this, a title-based (or racy) adoption could bind the same client job to two grabs → double import /
 * double delete. The partial unique index enforces it for active grabs that have a resolved external
 * id; terminal grabs are excluded so the same infohash can legitimately be re-grabbed later.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create unique index if not exists grabs_active_external_job on grabs (download_client_id, external_client_job_id) where external_client_job_id is not null and download_client_id is not null and status in ('pending','dispatching','dispatch_unknown','sent','downloading','completed')`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists grabs_active_external_job`.execute(db);
}
