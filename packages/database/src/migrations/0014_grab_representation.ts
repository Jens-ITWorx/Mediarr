import { type Kysely } from "kysely";

/**
 * Representation-aware acquisition (M18/R2): a grab records WHICH representation slot it serves
 * so import places the file into that slot's root folder and attaches it to the right
 * representation. Nullable — legacy/single-representation grabs leave it null and behave as before.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").addColumn("representation_slot", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("grabs").dropColumn("representation_slot").execute();
}
