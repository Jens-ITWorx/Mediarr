import type { Kysely } from "kysely";

/**
 * Historical decisions keep the exact effective policy, its full version digest, the ranking
 * rationale (winner versus second choice) and the bounded release input needed for replay.
 * Every column is nullable: pre-existing snapshots stay readable and are reported as legacy.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const column of ["policy", "policy_version", "ranking", "inputs"])
    await db.schema.alterTable("decision_snapshots").addColumn(column, "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const column of ["inputs", "ranking", "policy_version", "policy"])
    await db.schema.alterTable("decision_snapshots").dropColumn(column).execute();
}
