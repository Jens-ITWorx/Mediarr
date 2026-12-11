import type { Kysely } from "kysely";
/** Supports the bounded global recent-ID window without reading/sorting historical JSON blobs. */
export async function up(db:Kysely<unknown>):Promise<void>{
  await db.schema.createIndex("decision_snapshots_recent_idx").on("decision_snapshots").columns(["decided_at","id"]).execute();
}
export async function down(db:Kysely<unknown>):Promise<void>{
  await db.schema.dropIndex("decision_snapshots_recent_idx").execute();
}
