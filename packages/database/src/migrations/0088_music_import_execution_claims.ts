import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const column of ["execution_token", "execution_owner", "execution_phase"]) {
    await db.schema.alterTable("music_import_fulfillments").addColumn(column, "text").execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const column of ["execution_phase", "execution_owner", "execution_token"]) {
    await db.schema.alterTable("music_import_fulfillments").dropColumn(column).execute();
  }
}
