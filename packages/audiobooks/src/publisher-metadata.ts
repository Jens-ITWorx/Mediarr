import { createHash } from "node:crypto";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { lockAudiobookImportParents } from "./fulfillment.js";
import { assertAudiobookMetadataImportsWritable } from "./metadata-import-readiness.js";

export class AudiobookPublisherError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 409
  ) {
    super(message);
    this.name = "AudiobookPublisherError";
  }
}

export function validateAudiobookPublisher(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.length > 300 ||
    !value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/.test(value)
  )
    throw new AudiobookPublisherError(
      "Choose a nonblank publisher of at most 300 characters without control characters, or explicitly clear it.",
      400
    );
  return value.trim();
}

const LOCKABLE_FIELDS = new Set([
  "title",
  "subtitle",
  "narrators",
  "language",
  "abridged",
  "publisher",
  "publicationDate",
  "isbn",
  "seriesName",
  "seriesPosition",
]);
const unavailable = () =>
  new AudiobookPublisherError(
    "Current Edition metadata or identity is unavailable; reload and review."
  );
const importRecoveryPending = () =>
  new AudiobookPublisherError(
    "Finish or review the Audiobook import recovery evidence before changing publisher metadata."
  );

async function publisherSnapshot(db: Db, editionId: string) {
  const edition = await db
    .selectFrom("audiobook_editions")
    .selectAll()
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (!edition) throw new AudiobookPublisherError("Audiobook Edition not found", 404);
  const work = await db
    .selectFrom("works")
    .select("author_identity_id")
    .where("identity_id", "=", edition.work_identity_id)
    .executeTakeFirst();
  const author = work
    ? await db
        .selectFrom("authors")
        .select("identity_id")
        .where("identity_id", "=", work.author_identity_id)
        .executeTakeFirst()
    : undefined;
  if (!work || !author) throw unavailable();
  const kinds = await db
    .selectFrom("media_identities")
    .select(["id", "kind"])
    .where("id", "in", [editionId, edition.work_identity_id, author.identity_id])
    .orderBy("id")
    .execute();
  if (
    kinds.length !== 3 ||
    !kinds.some((r) => r.id === editionId && r.kind === "audiobook-edition") ||
    !kinds.some((r) => r.id === edition.work_identity_id && r.kind === "work") ||
    !kinds.some((r) => r.id === author.identity_id && r.kind === "author")
  )
    throw unavailable();
  let locks: string[];
  try {
    const parsed: unknown = JSON.parse(edition.manual_locks);
    if (
      !Array.isArray(parsed) ||
      parsed.length > LOCKABLE_FIELDS.size ||
      parsed.some((v) => typeof v !== "string" || !LOCKABLE_FIELDS.has(v)) ||
      new Set(parsed).size !== parsed.length
    )
      throw unavailable();
    locks = parsed;
    if (validateAudiobookPublisher(edition.publisher) !== edition.publisher) throw unavailable();
  } catch {
    throw unavailable();
  }
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        editionId,
        workId: edition.work_identity_id,
        authorId: author.identity_id,
        kinds,
        publisher: edition.publisher,
        manualLocks: edition.manual_locks,
      })
    )
    .digest("hex");
  return {
    editionId,
    workIdentityId: edition.work_identity_id,
    authorId: author.identity_id,
    publisher: edition.publisher,
    locked: locks.includes("publisher"),
    revision,
    locks,
  };
}

function publicSnapshot({
  authorId: _authorId,
  locks: _locks,
  ...snapshot
}: Awaited<ReturnType<typeof publisherSnapshot>>) {
  return snapshot;
}

export async function getAudiobookPublisherMetadata(db: Db, editionId: string) {
  if (db.isTransaction) return publicSnapshot(await publisherSnapshot(db, editionId));
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(async (trx) => publicSnapshot(await publisherSnapshot(trx, editionId)));
}

/** Catalogue publisher only. Existing media and generated sidecars are never rewritten. */
export async function saveAudiobookPublisherMetadata(
  db: Db,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
) {
  const publisher = validateAudiobookPublisher(input);
  if (!/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new AudiobookPublisherError("Invalid publisher revision", 400);
  if (typeof authorize !== "function") throw unavailable();
  const save = async (trx: Db) => {
    // Match the import/recovery lock order. A pending durable binding must survive an editor.
    await lockAudiobookImportParents(trx, editionId);
    const current = await publisherSnapshot(trx, editionId);
    if (current.revision !== expectedRevision)
      throw new AudiobookPublisherError(
        "Publisher or Edition evidence changed; reload and review before saving."
      );
    await authorize(trx);
    if (publisher === current.publisher && current.locked) return publicSnapshot(current);
    await assertAudiobookMetadataImportsWritable(trx, editionId, importRecoveryPending);
    const locks = current.locked ? current.locks : [...current.locks, "publisher"];
    await trx
      .updateTable("audiobook_editions")
      .set({ publisher, manual_locks: JSON.stringify(locks), updated_at: nowIso() })
      .where("identity_id", "=", editionId)
      .where("work_identity_id", "=", current.workIdentityId)
      .execute();
    await authorize(trx);
    const saved = await publisherSnapshot(trx, editionId);
    if (
      saved.workIdentityId !== current.workIdentityId ||
      saved.authorId !== current.authorId ||
      saved.publisher !== publisher ||
      !saved.locked ||
      JSON.stringify(saved.locks) !== JSON.stringify(locks)
    )
      throw unavailable();
    await assertAudiobookMetadataImportsWritable(trx, editionId, importRecoveryPending);
    return publicSnapshot(saved);
  };
  return db.isTransaction ? save(db) : db.transaction().execute(save);
}
