import { type Kysely, sql } from "kysely";

/**
 * V4-J1 — fail-closed invalidation of legacy File Operation Journal plans. Two hazards predate later
 * hardening and, left executable, could operate on the WRONG object:
 *  - NULL op_count (pre-0030): a plan's completeness is unprovable, so a partial plan a crash left
 *    behind is indistinguishable from a complete one;
 *  - a source-consuming operation (hardlink/reflink/copy/unlink, or a rename-source place) whose
 *    captured `expected` JSON has no `sourceInode` (pre-H8): the pre-syscall source-object fence cannot
 *    verify the source is still the object the operator reviewed.
 *
 * Any NON-terminal plan (still planned/executing/needs_review) exhibiting either hazard is moved to the
 * terminal `invalidated` status with an INVALIDATED_REPLAN_REQUIRED error, so it is never executed and
 * must be replanned. We NEVER guess a missing op_count or source inode. Already-terminal plans
 * (completed/failed/cancelled) are left untouched — they mutate nothing further. The executor enforces
 * the same refusal at run time (#legacyPlanRefusal), so a row that somehow escapes this sweep is still
 * refused; this migration is the durable cleanup of existing rows.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const now = new Date().toISOString();

  // Hazard 1: NULL op_count on a non-terminal plan.
  await sql`
    update import_plans
    set status = 'invalidated',
        error = 'INVALIDATED_REPLAN_REQUIRED: op_count missing — legacy plan predates atomic materialization; completeness unprovable',
        updated_at = ${now}
    where op_count is null
      and status in ('planned', 'executing', 'needs_review')
  `.execute(db);

  // Hazard 2: a non-terminal plan with a source-consuming op that has no captured source identity.
  // `expected` is JSON text; a pre-H8 op simply has no "sourceInode" key. Detected portably with a
  // LIKE probe (the key is absent from the serialized object), scoped to source-consuming kinds.
  await sql`
    update import_plans
    set status = 'invalidated',
        error = 'INVALIDATED_REPLAN_REQUIRED: a source-consuming operation has no captured source identity — legacy plan predates the H8 source-object fence',
        updated_at = ${now}
    where status in ('planned', 'executing', 'needs_review')
      and id in (
        select distinct plan_id from file_operations
        where kind in ('hardlink', 'reflink', 'copy', 'unlink')
          and source_path is not null
          and expected not like '%"sourceInode"%'
      )
  `.execute(db);

  // rename-source `place` ops consume the source too; a partial-mode place does not.
  await sql`
    update import_plans
    set status = 'invalidated',
        error = 'INVALIDATED_REPLAN_REQUIRED: a rename-source place operation has no captured source identity — legacy plan predates the H8 source-object fence',
        updated_at = ${now}
    where status in ('planned', 'executing', 'needs_review')
      and id in (
        select distinct plan_id from file_operations
        where kind = 'place'
          and source_path is not null
          and expected like '%"placeMode":"rename-source"%'
          and expected not like '%"sourceInode"%'
      )
  `.execute(db);
}

export async function down(): Promise<void> {
  // Irreversible by design: invalidation is a safety decision. Re-executing an invalidated legacy plan
  // is never desired, and the original (planned/needs_review) status is not recoverable without
  // re-introducing the hazard. A no-op down keeps the safety property across a rollback.
}
