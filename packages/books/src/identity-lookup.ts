import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { BookImportNamingError } from "./import-naming.js";

const SCAN_LIMIT = 2000;
/** Punctuation/spacing equivalence only; no accent removal, transliteration or fuzzy names. */
export const bookIdentityKey = (value: string): string => value.normalize("NFC").toLowerCase().replace(/[.\s]+/gu, " ").trim();

const bytes = (db: Db, column: string) => isPostgresDb(db)
  ? sql<number>`octet_length(${sql.ref(column)})` : sql<number>`length(cast(${sql.ref(column)} as blob))`;
const text = (db: Db, column: string, maximum: number) =>
  sql<string | null>`case when ${bytes(db, column)} <= ${maximum} then ${sql.ref(column)} else null end`;

/** ASCII words survive our punctuation/spacing normalization. Include EVERY non-ASCII row as
 * well: NFC/Unicode case folding (e.g. Kelvin K) is not portable through SQL lower()/LIKE.
 * Bounded refusal is safer than hiding a second normalized match behind a raw-token prefilter.
 */
function coarseName(db: Db, column: string, wanted: string) {
  const token = bookIdentityKey(wanted).split(" ").filter((part) => /^[a-z0-9]+$/.test(part)).sort((a, b) => b.length - a.length)[0];
  if (!token) return sql<boolean>`1 = 1`;
  const ascii = isPostgresDb(db)
    ? sql<string>`translate(${sql.ref(column)}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`
    : sql<string>`lower(${sql.ref(column)})`;
  return sql<boolean>`(${ascii} like ${`%${token}%`} or ${bytes(db, column)} <> length(${sql.ref(column)}))`;
}

export async function lookupBookIdentity(db: Db, author: string, title: string): Promise<{
  author: { id: string; name: string } | null; work: { id: string; title: string } | null;
}> {
  const valid = (value: unknown): value is string => typeof value === "string" && value.length <= 1000 && !!value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
  if (!valid(author) || !valid(title)) throw new BookImportNamingError("Book identity evidence requires review.");
  const authors = await db.selectFrom("authors").select([
    text(db, "identity_id", 256).as("id"), text(db, "name", 4000).as("name"),
  ]).where(coarseName(db, "name", author)).orderBy("identity_id").limit(SCAN_LIMIT + 1).execute();
  if (authors.length > SCAN_LIMIT || authors.some((row) => !row.id || !valid(row.name)))
    throw new BookImportNamingError("Book author identity exceeds its bounded evidence scan; review before importing.");
  const matchingAuthors = authors.filter((row) => bookIdentityKey(row.name!) === bookIdentityKey(author));
  if (!matchingAuthors.length) return { author: null, work: null };
  const works = await db.selectFrom("works").select([
    text(db, "identity_id", 256).as("id"), text(db, "title", 4000).as("title"), "author_identity_id",
  ]).where("author_identity_id", "in", matchingAuthors.map((row) => row.id!)).where(coarseName(db, "title", title))
    .orderBy("identity_id").limit(SCAN_LIMIT + 1).execute();
  if (works.length > SCAN_LIMIT || works.some((row) => !row.id || !valid(row.title)))
    throw new BookImportNamingError("Book Work identity exceeds its bounded evidence scan; review before importing.");
  const matchingWorks = works.filter((row) => bookIdentityKey(row.title!) === bookIdentityKey(title));
  if (matchingWorks.length > 1) throw new BookImportNamingError("Book series identity is ambiguous; review the matching Works.");
  if (!matchingWorks.length && matchingAuthors.length > 1)
    throw new BookImportNamingError("Book author identity is ambiguous; review before importing.");
  const selected = matchingWorks[0]
    ? matchingAuthors.find((row) => row.id === matchingWorks[0]!.author_identity_id)!
    : matchingAuthors[0]!;
  return { author: { id: selected.id!, name: selected.name! },
    work: matchingWorks[0] ? { id: matchingWorks[0].id!, title: matchingWorks[0].title! } : null };
}
