import type { Kysely } from "kysely";

/**
 * OM038: an author can publish under a pseudonym ("Robert Galbraith" for J.K. Rowling). The operator
 * links the pseudonym author to the primary author, so the author overview shows both names'
 * works as one. Only this link row is stored; works, files and monitoring are untouched.
 * Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("book_author_pseudonyms")
    .addColumn("author_identity_id", "text", (c) =>
      c.notNull().references("authors.identity_id").onDelete("cascade")
    )
    // A pseudonym belongs to one primary author.
    .addColumn("pseudonym_identity_id", "text", (c) =>
      c.notNull().primaryKey().references("authors.identity_id").onDelete("cascade")
    )
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("book_author_pseudonyms_author")
    .on("book_author_pseudonyms")
    .column("author_identity_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("book_author_pseudonyms").execute();
}
