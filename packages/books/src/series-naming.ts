import { createHash } from "node:crypto";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { BookWorkSeriesMetadataError, getBookWorkSeriesMetadata } from "@mediarr/domain";
import type { BookCandidate } from "./matcher.js";
import { lookupBookIdentity } from "./identity-lookup.js";
import {
  BookImportNamingError,
  bookImportNamingRevision,
  type BookImportTemplates,
} from "./import-naming.js";

export interface BookSeriesNamingContext {
  workIdentityId: string | null;
  authorityRevision: string | null;
  /** Transient canonical dependency fence; never serialized into historical intent or plan recipes. */
  canonicalRevision: string | null;
  seriesName: string | null;
  seriesPosition: number | null;
  manual: boolean;
  /** Canonical spelling after a unique exact normalized match. */
  canonicalAuthor?: string;
  canonicalTitle?: string;
}
export type BookSeriesNamingLookup = Pick<BookCandidate, "author" | "title">;

/** Resolve the same exact author/title match used by import, never a fuzzy identity guess. */
export async function readBookSeriesNamingContext(
  db: Db,
  lookup: BookSeriesNamingLookup,
  explicitWorkId?: string
): Promise<BookSeriesNamingContext> {
  const read = async (trx: Db) => {
    let workId = explicitWorkId;
    let resolved: Awaited<ReturnType<typeof lookupBookIdentity>> | null = null;
    if (!workId && lookup.author) {
      resolved = await lookupBookIdentity(trx, lookup.author, lookup.title);
      workId = resolved.work?.id;
    }
    if (!workId)
      return {
        workIdentityId: null,
        authorityRevision: null,
        canonicalRevision: resolved?.author ? createHash("sha256").update(JSON.stringify(resolved.author)).digest("hex") : null,
        seriesName: null,
        seriesPosition: null,
        manual: false,
        ...(resolved?.author ? { canonicalAuthor: resolved.author.name } : {}),
      };
    const snapshot = await getBookWorkSeriesMetadata(trx, workId);
    const bounded = (column: "w.title" | "a.name") =>
      sql<string | null>`case when ${
        isPostgresDb(trx)
          ? sql`octet_length(${sql.ref(column)})`
          : sql`length(cast(${sql.ref(column)} as blob))`
      } <= 4000 then ${sql.ref(column)} else null end`;
    const canonical = await trx
      .selectFrom("works as w")
      .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
      .select([
        bounded("w.title").as("title"),
        bounded("a.name").as("author"),
        "w.first_published_year as year",
      ])
      .where("w.identity_id", "=", snapshot.workIdentityId)
      .where("a.identity_id", "=", snapshot.authorIdentityId)
      .executeTakeFirst();
    const validText = (value: unknown): value is string =>
      typeof value === "string" &&
      value.length <= 1000 &&
      !!value.trim() &&
      !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
    if (
      !canonical ||
      !validText(canonical.title) ||
      !validText(canonical.author) ||
      (canonical.year !== null && !Number.isSafeInteger(canonical.year))
    )
      throw new BookImportNamingError("Canonical Book naming metadata requires review.");
    if (explicitWorkId && (canonical.author !== lookup.author || canonical.title !== lookup.title))
      throw new BookImportNamingError(
        "Canonical Book description changed; review the current Work before importing."
      );
    return {
      workIdentityId: snapshot.workIdentityId,
      authorityRevision: snapshot.revision,
      canonicalRevision: createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
      seriesName: snapshot.seriesName,
      seriesPosition: snapshot.seriesPosition,
      manual: snapshot.field.locked,
      canonicalAuthor: canonical.author,
      canonicalTitle: canonical.title,
    };
  };
  try {
    if (db.isTransaction) return await read(db);
    const tx = db.transaction();
    return await (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(read);
  } catch (error) {
    if (error instanceof BookWorkSeriesMetadataError)
      throw new BookImportNamingError("Book series authority requires review before naming.");
    throw error;
  }
}

export function applyBookSeriesNamingContext(
  candidate: BookCandidate,
  context: BookSeriesNamingContext
): BookCandidate {
  const canonical = { ...candidate, ...(context.canonicalAuthor ? { author: context.canonicalAuthor } : {}),
    ...(context.canonicalTitle ? { title: context.canonicalTitle } : {}) };
  return context.manual
    ? {
        ...canonical,
        series: context.seriesName,
        seriesPosition: context.seriesPosition,
      }
    : canonical;
}

/** Reuse the existing v3 plan witness slot without changing its hash serialization. */
export function bookSeriesNamingRevision(
  templates: BookImportTemplates,
  context: BookSeriesNamingContext
): string {
  const naming = bookImportNamingRevision(templates);
  return context.workIdentityId === null
    ? naming
    : `book-context:v1:${createHash("sha256")
        .update(
          JSON.stringify({
            version: 1,
            naming,
            workIdentityId: context.workIdentityId,
            authorityRevision: context.authorityRevision,
          })
        )
        .digest("hex")}`;
}

export async function assertBookSeriesNamingContext(
  db: Db,
  expected: BookSeriesNamingContext,
  lookup: BookSeriesNamingLookup,
  explicitWorkId?: string
) {
  const current = await readBookSeriesNamingContext(db, lookup, explicitWorkId);
  if (JSON.stringify(current) !== JSON.stringify(expected))
    throw new BookImportNamingError(
      "Book series authority changed; re-analyze and review before importing."
    );
}
