import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import {
  AppError,
  ErrorCode,
  LIBRARY_TAG_LIMIT,
  LIBRARY_TAG_LABEL_LIMIT,
  type LibraryTagsSnapshot,
  type LibraryTagCreated,
  type LibraryTagCatalog,
  libraryTagsSaveSchema,
} from "@mediarr/contracts";
import { isPostgresDb, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { createTag, setTags, tagsFor } from "./compat.js";

type Domain = LibraryTagsSnapshot["domain"];

export const addLibraryTagsFields = {
  tagIds: libraryTagsSaveSchema.shape.tagIds.optional(),
  expectedTagCatalogRevision: libraryTagsSaveSchema.shape.expectedRevision.optional(),
};
export interface AddLibraryTagsSelection {
  tagIds?: number[] | undefined;
  expectedTagCatalogRevision?: string | undefined;
}
export function hasReviewedAddTags(value: AddLibraryTagsSelection): boolean {
  return (value.tagIds === undefined) === (value.expectedTagCatalogRevision === undefined);
}
/** Call only inside the existing configuration-fenced Add transaction, before identity creation. */
export async function validateReviewedAddTags(
  db: Db,
  value: AddLibraryTagsSelection
): Promise<void> {
  if (value.tagIds === undefined) return;
  if ((await getLibraryTagCatalog(db)).revision !== value.expectedTagCatalogRevision)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.tag_catalog_changed_review_the_d07dded650"),
      409
    );
}

async function readCatalog(db: Db): Promise<LibraryTagCatalog["catalog"]> {
  const catalog = await db
    .selectFrom("compat_tags")
    .select(["id", "label"])
    .orderBy("id")
    .limit(LIBRARY_TAG_LIMIT + 1)
    .execute();
  if (catalog.length > LIBRARY_TAG_LIMIT)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.tag_catalog_exceeds_the_supported_8c3ebe35f3"),
      409
    );
  if (
    catalog.some(
      (tag) =>
        !Number.isSafeInteger(tag.id) ||
        tag.id <= 0 ||
        !tag.label.trim() ||
        tag.label.length > LIBRARY_TAG_LABEL_LIMIT
    )
  )
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.tag_catalog_contains_invalid_entries_657427b3c5"),
      409
    );
  return catalog;
}

async function catalogSnapshot(db: Db): Promise<LibraryTagCatalog> {
  const catalog = await readCatalog(db);
  return {
    catalog,
    catalogTruncated: false,
    revision: createHash("sha256").update(JSON.stringify({ catalog })).digest("hex"),
  };
}

export async function getLibraryTagCatalog(db: Db): Promise<LibraryTagCatalog> {
  if (db.isTransaction) return catalogSnapshot(db);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(catalogSnapshot);
}

async function snapshot(db: Db, domain: Domain, identityId: string): Promise<LibraryTagsSnapshot> {
  const item = await db
    .selectFrom(domain === "movie" ? "movies" : "series")
    .select("identity_id")
    .where("identity_id", "=", identityId)
    .executeTakeFirst();
  if (!item) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.library_item_not_found_db5279d599"), 404);
  const catalog = await readCatalog(db);
  const selectedTagIds = (await tagsFor(db, `${domain}:${identityId}`)).sort((a, b) => a - b);
  const known = new Set(catalog.map((tag) => tag.id));
  if (selectedTagIds.some((id) => !known.has(id)))
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.tag_selection_contains_unknown_entries_606898c87f"),
      409
    );
  const revision = createHash("sha256")
    .update(JSON.stringify({ domain, identityId, selectedTagIds, catalog }))
    .digest("hex");
  return { domain, identityId, selectedTagIds, catalog, revision, catalogTruncated: false };
}

/** Consistent read-only review snapshot; revision is content CAS, not an ABA-proof counter. */
export async function getLibraryTags(
  db: Db,
  domain: Domain,
  identityId: string
): Promise<LibraryTagsSnapshot> {
  if (db.isTransaction) return snapshot(db, domain, identityId);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute((trx) =>
    snapshot(trx, domain, identityId)
  );
}

async function withReviewedTags<T>(
  db: Db,
  domain: Domain,
  identityId: string,
  expectedRevision: string,
  edit: (trx: Db, current: LibraryTagsSnapshot) => Promise<T>
): Promise<T> {
  return withRepresentationWrite(db, async (trx) => {
    const item = await trx
      .updateTable(domain === "movie" ? "movies" : "series")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (Number(item.numUpdatedRows) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.library_item_not_found_db5279d599"), 404);
    const current = await snapshot(trx, domain, identityId);
    if (current.revision !== expectedRevision)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.tags_or_catalog_changed_review_2d66f1d31e"),
        409
      );
    return edit(trx, current);
  });
}

export async function saveLibraryTags(
  db: Db,
  domain: Domain,
  identityId: string,
  expectedRevision: string,
  tagIds: number[]
): Promise<LibraryTagsSnapshot> {
  return withReviewedTags(db, domain, identityId, expectedRevision, async (trx) => {
    await setTags(trx, `${domain}:${identityId}`, tagIds);
    return snapshot(trx, domain, identityId);
  });
}

/** Creating a catalog entry does not assign it; assignment remains a separately reviewed PUT. */
export async function createLibraryTag(
  db: Db,
  domain: Domain,
  identityId: string,
  expectedRevision: string,
  label: string
): Promise<LibraryTagCreated> {
  return withReviewedTags(db, domain, identityId, expectedRevision, async (trx, current) => {
    if (
      current.catalog.length >= LIBRARY_TAG_LIMIT &&
      !current.catalog.some((tag) => tag.label === label.trim())
    )
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.tag_catalog_is_full_review_b6ce2b30f6"), 409);
    const created = await createTag(trx, label);
    return { ...(await snapshot(trx, domain, identityId)), createdTagId: created.id };
  });
}
