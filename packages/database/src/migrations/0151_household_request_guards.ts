import { sql, type Kysely } from "kysely";

/**
 * Household request hardening (2026-11-06).
 *
 * - At most one OPEN request (pending/approved) per person, media type and TMDB id. Duplicates an
 *   earlier race may have left are closed first (declined as `duplicate_request`, oldest kept) so
 *   the unique index can be built; nothing is deleted.
 * - `user_request_policies.max_auto_per_day`: how many films one person's policy may approve
 *   without an administrator within 24 hours. Null means the server default (5).
 *
 * Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    update media_requests
    set status = 'declined', decision_reason = 'duplicate_request', decided_by = 'auto',
        decided_at = updated_at
    where tmdb_id is not null
      and status in ('pending', 'approved')
      and exists (
        select 1 from media_requests o
        where o.user_id = media_requests.user_id
          and o.domain = media_requests.domain
          and o.tmdb_id = media_requests.tmdb_id
          and o.status in ('pending', 'approved')
          and (o.created_at < media_requests.created_at
               or (o.created_at = media_requests.created_at and o.id < media_requests.id))
      )`.execute(db);
  await db.schema
    .createIndex("media_requests_open_unique")
    .on("media_requests")
    .columns(["user_id", "domain", "tmdb_id"])
    .unique()
    .where(sql<boolean>`tmdb_id is not null and status in ('pending', 'approved')`)
    .execute();
  await db.schema
    .alterTable("user_request_policies")
    .addColumn("max_auto_per_day", "integer")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("user_request_policies").dropColumn("max_auto_per_day").execute();
  await db.schema.dropIndex("media_requests_open_unique").ifExists().execute();
}
