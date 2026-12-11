import { sql, type Kysely } from "kysely";

/**
 * Hardening wave 2 (audit D11) — normalise `sort_title` to lower case.
 *
 * Library search matches `lower(sort_title) like <lower-cased pattern>`. Movies and series created
 * by the library reconstruction (and some import paths) stored the display title verbatim, so on
 * PostgreSQL — where LIKE is case sensitive — and on SQLite for non-ASCII letters those rows never
 * matched. The search is now case-insensitive on both dialects; this migration also lower-cases the
 * stored values so sort order is the same regardless of how a row was created.
 *
 * JavaScript `toLowerCase()` is used instead of SQL `lower()` because SQLite's `lower()` only folds
 * ASCII. Rows are rewritten in bounded batches, only when the value actually changes.
 */
const TABLES = ["movies", "series", "media_collections"] as const;
const BATCH = 500;

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of TABLES) {
    let after = "";
    for (;;) {
      const rows = (
        await sql<{
          identity_id: string;
          sort_title: string;
        }>`select identity_id, sort_title from ${sql.table(table)} where identity_id > ${after} order by identity_id limit ${BATCH}`.execute(
          db
        )
      ).rows;
      if (rows.length === 0) break;
      for (const row of rows) {
        const lowered = row.sort_title.toLowerCase();
        if (lowered !== row.sort_title)
          await sql`update ${sql.table(table)} set sort_title = ${lowered} where identity_id = ${row.identity_id}`.execute(
            db
          );
      }
      after = rows[rows.length - 1]!.identity_id;
      if (rows.length < BATCH) break;
    }
  }
}

/** Irreversible data normalisation: the original casing is still in `title`. */
export async function down(): Promise<void> {}
