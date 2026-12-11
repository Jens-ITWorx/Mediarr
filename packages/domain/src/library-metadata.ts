import { createHash } from "node:crypto";
import { isPostgresDb, type Db } from "@mediarr/database";
import { MANUAL_PROVIDER, MetadataRepository } from "./metadata.js";
import { hasPendingBookImport } from "./book-import-readiness.js";
import {
  LibraryMetadataError,
  validateLibraryMetadataValue,
  withLibraryMetadataWrite,
  readAlbumMetadataCanonical,
  type LibraryMetadataDomain,
  type AlbumMetadataField,
} from "./library-metadata-write.js";

async function snapshot(db: Db, domain: LibraryMetadataDomain, identityId: string) {
  if (domain === "album") {
    const item = await readAlbumMetadataCanonical(db, identityId);
    const metadata = new MetadataRepository(db);
    const fields = {
      title: await metadata.getAlbumField(identityId, "title"),
      year: await metadata.getAlbumField(identityId, "year"),
      firstReleaseDate: await metadata.getAlbumField(identityId, "firstReleaseDate"),
    };
    const revision = createHash("sha256")
      .update(JSON.stringify({ identityId, domain, item, fields }))
      .digest("hex");
    return { identityId, domain, ...item, fields, revision };
  }
  const item =
    domain === "book"
      ? await db
          .selectFrom("works")
          .selectAll()
          .where("identity_id", "=", identityId)
          .executeTakeFirst()
      : await db
          .selectFrom(domain === "movie" ? "movies" : "series")
          .select(["title", "sort_title", "year"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst();
  if (!item) throw new LibraryMetadataError("Media item not found", 404);
  const metadata = new MetadataRepository(db);
  const fields = {
    title: await metadata.getField(identityId, "title"),
    // Edition publication evidence uses legacy "year"; it is not Work-first-publication authority.
    year: await metadata.getField(identityId, domain === "book" ? "firstPublishedYear" : "year"),
  };
  const revision = createHash("sha256")
    .update(JSON.stringify({ identityId, domain, item, fields }))
    .digest("hex");
  const year = "first_published_year" in item ? item.first_published_year : item.year;
  return { identityId, domain, title: item.title, year, fields, revision };
}

/** Read an internally consistent review snapshot without performing any writes. */
export function getLibraryMetadata(
  db: Db,
  domain: "album",
  identityId: string
): Promise<Extract<Awaited<ReturnType<typeof snapshot>>, { domain: "album" }>>;
export function getLibraryMetadata(
  db: Db,
  domain: LibraryMetadataDomain,
  identityId: string
): ReturnType<typeof snapshot>;
export async function getLibraryMetadata(
  db: Db,
  domain: LibraryMetadataDomain,
  identityId: string
) {
  if (db.isTransaction) return snapshot(db, domain, identityId);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute((trx) =>
    snapshot(trx, domain, identityId)
  );
}

export async function saveLibraryMetadata(
  db: Db,
  domain: LibraryMetadataDomain,
  identityId: string,
  expectedRevision: string,
  changes: { title?: string; year?: number | null; firstReleaseDate?: string | null }
) {
  if (domain !== "album" && changes.firstReleaseDate !== undefined)
    throw new LibraryMetadataError("First release date is only supported for albums");
  const entries = (["title", "year", "firstReleaseDate"] as const).filter(
    (field) => changes[field] !== undefined
  );
  if (entries.length === 0) throw new LibraryMetadataError("Choose at least one metadata field");
  for (const field of entries) validateLibraryMetadataValue(field, changes[field]);
  return withLibraryMetadataWrite(db, identityId, async (trx, actualDomain) => {
    if (actualDomain !== domain) throw new LibraryMetadataError("Media item not found", 404);
    const current = await snapshot(trx, domain, identityId);
    if (current.revision !== expectedRevision)
      throw new LibraryMetadataError(
        "Metadata changed; review the current values before saving",
        409
      );
    const canonicalChanges =
      domain === "book" &&
      ((changes.title !== undefined &&
        validateLibraryMetadataValue("title", changes.title) !== current.title) ||
        (changes.year !== undefined && changes.year !== current.year));
    const assertReady = async () => {
      if (await hasPendingBookImport(trx, { kind: "work", identityId }))
        throw new LibraryMetadataError(
          "A pending Book or Audiobook import requires the original Work metadata; finish or review it before editing.",
          409
        );
    };
    if (canonicalChanges) await assertReady();
    const metadata = new MetadataRepository(trx);
    if (
      domain === "album" &&
      (changes.year !== undefined || changes.firstReleaseDate !== undefined)
    )
      await metadata.setAlbumDateFields(
        identityId,
        {
          ...(changes.year !== undefined ? { year: changes.year } : {}),
          ...(changes.firstReleaseDate !== undefined
            ? { firstReleaseDate: changes.firstReleaseDate }
            : {}),
        },
        { provider: MANUAL_PROVIDER }
      );
    for (const field of entries)
      if (domain !== "album" || field === "title")
        await metadata.setField(
          identityId,
          domain === "book" && field === "year" ? "firstPublishedYear" : field,
          changes[field],
          { provider: MANUAL_PROVIDER }
        );
    if (domain === "book") {
      // Work authority belongs to this explicit reviewed edit, not edition/import provenance.
      await trx
        .updateTable("works")
        .set({
          ...(changes.title !== undefined
            ? { title: validateLibraryMetadataValue("title", changes.title) as string }
            : {}),
          ...(changes.year !== undefined ? { first_published_year: changes.year } : {}),
        })
        .where("identity_id", "=", identityId)
        .execute();
    }
    const result = await snapshot(trx, domain, identityId);
    if (
      domain === "book" &&
      (canonicalChanges || result.title !== current.title || result.year !== current.year)
    )
      await assertReady();
    return result;
  });
}

export async function unlockLibraryMetadata(
  db: Db,
  domain: LibraryMetadataDomain,
  identityId: string,
  expectedRevision: string,
  field: AlbumMetadataField
) {
  if (domain !== "album" && field === "firstReleaseDate")
    throw new LibraryMetadataError("First release date is only supported for albums");
  return withLibraryMetadataWrite(db, identityId, async (trx, actualDomain) => {
    if (actualDomain !== domain) throw new LibraryMetadataError("Media item not found", 404);
    if ((await snapshot(trx, domain, identityId)).revision !== expectedRevision)
      throw new LibraryMetadataError(
        "Metadata changed; review the current values before unlocking",
        409
      );
    await new MetadataRepository(trx).unlockField(
      identityId,
      domain === "book" && field === "year" ? "firstPublishedYear" : field
    );
    return snapshot(trx, domain, identityId);
  });
}

/** Structural lookup only fills an absent year; it does not select a winner over known metadata. */
export async function fillMissingLibraryYear(
  db: Db,
  domain: "movie" | "series",
  identityId: string,
  year: number,
  source: { provider: string; sourceId?: string }
): Promise<{ applied: boolean }> {
  validateLibraryMetadataValue("year", year);
  return withLibraryMetadataWrite(db, identityId, async (trx, actualDomain) => {
    if (actualDomain !== domain) return { applied: false };
    const current = await snapshot(trx, domain, identityId);
    if (current.year !== null) return { applied: false };
    const metadata = new MetadataRepository(trx);
    if (current.fields.year && !current.fields.year.locked && current.fields.year.value !== null) {
      await metadata.recordCandidate(identityId, "year", year, source.provider);
      return { applied: false };
    }
    return metadata.setField(identityId, "year", year, source);
  });
}
