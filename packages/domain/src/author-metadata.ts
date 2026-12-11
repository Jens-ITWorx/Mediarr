import { createHash } from "node:crypto";
import { isPostgresDb, type Db } from "@mediarr/database";
import { MANUAL_PROVIDER, MetadataRepository, type ResolvedField } from "./metadata.js";
import { withAuthorMetadataWrite } from "./author-metadata-write.js";
import { hasPendingAudiobookImport, hasPendingBookImport } from "./book-import-readiness.js";

export class AuthorMetadataError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 400
  ) {
    super(message);
    this.name = "AuthorMetadataError";
  }
}

export function validateAuthorMetadataValue(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 300 ||
    !value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/.test(value)
  )
    throw new AuthorMetadataError(
      "Author names must contain 1–300 characters without control characters"
    );
  return value.trim();
}

async function snapshot(db: Db, identityId: string) {
  const author = await db
    .selectFrom("authors")
    .selectAll()
    .where("identity_id", "=", identityId)
    .executeTakeFirst();
  if (!author) throw new AuthorMetadataError("Author not found", 404);
  const identity = await db
    .selectFrom("media_identities")
    .select("kind")
    .where("id", "=", identityId)
    .executeTakeFirst();
  if (identity?.kind !== "author")
    throw new AuthorMetadataError("Author identity is unavailable; review its identity first", 409);
  const metadata = new MetadataRepository(db);
  const rows = await db
    .selectFrom("metadata_fields")
    .selectAll()
    .where("identity_id", "=", identityId)
    .where("field", "in", ["name", "sortName"])
    .orderBy("field")
    .execute();
  let fields: { name: ResolvedField<string> | null; sortName: ResolvedField<string> | null };
  try {
    if (
      rows.some(
        (row) =>
          ![0, 1].includes(row.locked) ||
          ![0, 1].includes(row.stale) ||
          !Number.isFinite(row.confidence) ||
          row.confidence < 0 ||
          row.confidence > 1
      )
    )
      throw new Error("invalid_author_evidence");
    fields = {
      name: await metadata.getField<string>(identityId, "name"),
      sortName: await metadata.getField<string>(identityId, "sortName"),
    };
    for (const field of Object.values(fields)) {
      if (field && typeof field.value !== "string") throw new Error("invalid_author_evidence");
    }
  } catch {
    throw new AuthorMetadataError("Author metadata is unavailable; review its evidence first", 409);
  }
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        identityId,
        author,
        // Hash raw authority, including lock timestamps. Staleness and candidates
        // are independent observations; this is content CAS, not an epoch.
        fields: rows.map(({ stale: _stale, ...authority }) => authority),
      })
    )
    .digest("hex");
  return { identityId, name: author.name, sortName: author.sort_name, fields, revision };
}

export async function getAuthorMetadata(db: Db, identityId: string) {
  if (db.isTransaction) return snapshot(db, identityId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => snapshot(trx, identityId));
}

export async function saveAuthorMetadata(
  db: Db,
  identityId: string,
  expectedRevision: string,
  changes: { name?: string; sortName?: string }
) {
  const entries = (["name", "sortName"] as const).filter((field) => changes[field] !== undefined);
  if (!entries.length) throw new AuthorMetadataError("Choose at least one Author field");
  const values = Object.fromEntries(
    entries.map((field) => [field, validateAuthorMetadataValue(changes[field])])
  ) as typeof changes;
  return withAuthorMetadataWrite(db, identityId, async (trx) => {
    // Pin identity kind during the canonical edit as well as its Author row.
    let identity = trx.selectFrom("media_identities").select("kind").where("id", "=", identityId);
    if (isPostgresDb(trx)) identity = identity.forUpdate();
    await identity.executeTakeFirst();
    const current = await snapshot(trx, identityId);
    if (current.revision !== expectedRevision)
      throw new AuthorMetadataError(
        "Author metadata changed; reload and review before saving",
        409
      );
    const nameChanges = values.name !== undefined && values.name !== current.name;
    const sortChanges = values.sortName !== undefined && values.sortName !== current.sortName;
    const assertReady = async (includeBooks: boolean) => {
      const pending = includeBooks ? hasPendingBookImport : hasPendingAudiobookImport;
      if (await pending(trx, { kind: "author", identityId }))
        throw new AuthorMetadataError(
          "A pending Book or Audiobook import requires the original Author metadata; finish or review it before editing.",
          409
        );
    };
    if (nameChanges || sortChanges) await assertReady(nameChanges);
    const metadata = new MetadataRepository(trx);
    for (const field of entries)
      await metadata.setField(identityId, field, values[field], { provider: MANUAL_PROVIDER });
    await trx
      .updateTable("authors")
      .set({
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.sortName !== undefined ? { sort_name: values.sortName } : {}),
      })
      .where("identity_id", "=", identityId)
      .execute();
    const result = await snapshot(trx, identityId);
    const changedName = nameChanges || result.name !== current.name;
    if (changedName || sortChanges || result.sortName !== current.sortName)
      await assertReady(changedName);
    return result;
  });
}
