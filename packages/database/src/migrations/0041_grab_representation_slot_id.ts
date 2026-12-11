import { type Kysely } from "kysely";

/**
 * V4-C3 — durable canonical representation identity on the grab. Previously a grab carried only
 * `representation_slot` = `clientTag ?? key`, a MUTABLE, profile-derived tag; import re-resolved it
 * against the CURRENT representation profile. Editing the profile's clientTag (or renaming a slot key)
 * between dispatch and import therefore broke the mapping — the file could miss its slot and fall back
 * to edition-level placement, potentially recycling the OTHER representation's file.
 *
 * These two columns carry an identity that does NOT require re-consulting the (possibly-edited)
 * profile at import time:
 *  - `representation_slot_id`  — the realized representation row's immutable UUID
 *    (movie_representations.id / episode_representations.id), minted by ensureSlot at dispatch. That
 *    row stores its OWN root_folder_id / quality_profile_id / slot_key, so placement is fully
 *    profile-independent. Set for movie and single-episode grabs; null for season packs (which fan out
 *    to many per-episode reps) and non-representation grabs.
 *  - `representation_slot_key` — the canonical, stable slot KEY. Set for every representation-scoped
 *    grab (movie / episode / season). It is the durable key season-pack import ensures each episode's
 *    rep against, WITHOUT re-deriving it from the current profile's clientTag.
 *
 * `representation_slot` is retained as the CURRENT client-routing/category/idempotency tag — a role for
 * which the live tag is correct — but is NO LONGER the identity import resolves against. Existing rows
 * keep NULLs for the new columns; the import resolver treats a grab as representation-scoped iff one of
 * the new columns is set, and legacy tag-only grabs keep legacy edition-level behavior (they predate
 * the realized-rep model and have no per-slot rows to fail closed against).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").addColumn("representation_slot_id", "text").execute();
  await db.schema.alterTable("grabs").addColumn("representation_slot_key", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").dropColumn("representation_slot_key").execute();
  await db.schema.alterTable("grabs").dropColumn("representation_slot_id").execute();
}
