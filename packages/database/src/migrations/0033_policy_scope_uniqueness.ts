import { type Kysely, sql } from "kysely";

/**
 * Policy scope uniqueness (R8). Exactly ONE policy assignment may exist per scope. Without this, two
 * concurrent first-time `setFields` for the same scope both see "no existing row" and both INSERT,
 * producing duplicate assignments the resolver would double-count non-deterministically. `scope_id`
 * is nullable (the global scope), and a standard UNIQUE treats NULLs as distinct, so two partial
 * unique indexes are used — one for scoped assignments, one for the single global row per scope_type.
 * Both index forms are supported on SQLite and PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create unique index policy_assignments_scoped_uq on policy_assignments (scope_type, scope_id) where scope_id is not null`.execute(db);
  await sql`create unique index policy_assignments_global_uq on policy_assignments (scope_type) where scope_id is null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists policy_assignments_scoped_uq`.execute(db);
  await sql`drop index if exists policy_assignments_global_uq`.execute(db);
}
