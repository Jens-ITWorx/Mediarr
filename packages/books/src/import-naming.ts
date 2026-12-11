import { createHash } from "node:crypto";
import path from "node:path";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { DEFAULT_TEMPLATES, NamingEngine } from "@mediarr/naming";
import { isWithin } from "@mediarr/storage";
import { SUPPORTED_FORMATS } from "./acquire.js";
import type { BookCandidate } from "./matcher.js";

const keys = ["authorFolder", "bookFile"] as const;
export type BookImportTemplates = Record<(typeof keys)[number], string>;

export class BookImportNamingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookImportNamingError";
  }
}

function validTemplate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1000 &&
    Buffer.byteLength(value, "utf8") <= 4000 &&
    !!value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
    NamingEngine.validate(value, "book").valid
  );
}

/** Content CAS for Book's per-domain immutable-plan revision, not canonical identity authority. */
export function bookImportNamingRevision(templates: BookImportTemplates): string {
  if (!templates || !validTemplate(templates.authorFolder) || !validTemplate(templates.bookFile))
    throw new BookImportNamingError("Book naming requires review");
  return `book-naming:v1:${createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        authorFolder: templates.authorFolder,
        bookFile: templates.bookFile,
      })
    )
    .digest("hex")}`;
}

/** Preview and import share the same Book context, sanitizer and full-path budget. */
export function bookImportPath(
  libraryRoot: string,
  candidate: BookCandidate,
  templates: BookImportTemplates,
  naming?: NamingEngine
): string {
  if (!candidate.author?.trim() || !SUPPORTED_FORMATS.some((format) => format === candidate.format))
    throw new BookImportNamingError("Book content naming context requires review");
  const named = (naming ?? new NamingEngine({ templates })).book({
    author: candidate.author,
    title: candidate.title,
    series: candidate.series,
    seriesPosition: candidate.seriesPosition,
    language: candidate.language,
    extension: `.${candidate.format}`,
  });
  const target = named.fullPath(libraryRoot);
  if (!isWithin(path.resolve(libraryRoot), path.resolve(target)))
    throw new BookImportNamingError(
      "Book naming cannot fit the configured library root; review the path budget"
    );
  return target;
}

/** One bounded statement preserves the caller's transaction snapshot. */
export async function readBookImportTemplates(db: Db): Promise<BookImportTemplates> {
  const bytes = isPostgresDb(db) ? sql`octet_length(value)` : sql`length(cast(value as blob))`;
  const rows = await db
    .selectFrom("app_settings")
    .select([
      "key",
      sql<string | null>`case when ${bytes} <= 4000 then value else null end`.as("value"),
    ])
    .where(
      "key",
      "in",
      keys.map((key) => `naming.${key}`)
    )
    .limit(keys.length + 1)
    .execute();
  const result: BookImportTemplates = {
    authorFolder: DEFAULT_TEMPLATES.authorFolder,
    bookFile: DEFAULT_TEMPLATES.bookFile,
  };
  if (rows.length > keys.length) throw new BookImportNamingError("Book naming requires review");
  for (const key of keys) {
    const matches = rows.filter((row) => row.key === `naming.${key}`);
    if (matches.length > 1) throw new BookImportNamingError("Book naming requires review");
    if (matches.length === 0) continue;
    const value: unknown = matches[0]!.value;
    if (!validTemplate(value))
      throw new BookImportNamingError("Stored Book naming template requires review");
    result[key] = value;
  }
  return result;
}

export async function assertBookImportTemplates(
  db: Db,
  expected: BookImportTemplates
): Promise<void> {
  const current = await readBookImportTemplates(db);
  if (keys.some((key) => current[key] !== expected[key]))
    throw new BookImportNamingError("Book naming changed; review the import");
}
