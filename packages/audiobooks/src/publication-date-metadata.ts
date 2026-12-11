import { createHash } from "node:crypto";
import { isPartialCalendarDate } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { lockAudiobookImportParents } from "./fulfillment.js";
import { assertAudiobookMetadataImportsWritable } from "./metadata-import-readiness.js";

export class AudiobookPublicationDateError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 409,
    readonly reason?: "import-recovery-pending"
  ) {
    super(message);
    this.name = "AudiobookPublicationDateError";
  }
}
export interface AudiobookPublicationDateMetadata {
  editionId: string;
  workIdentityId: string;
  publicationDate: string | null;
  locked: boolean;
  revision: string;
}
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const fields = new Set([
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
  new AudiobookPublicationDateError(
    "Current Edition metadata or identity is unavailable; reload and review."
  );
const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const bounded = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${bytes(db, column)} <= ${max} then ${sql.ref(column)} else null end`;

export function validateAudiobookPublicationDate(value: unknown): string | null {
  if (value === null) return null;
  if (!isPartialCalendarDate(value))
    throw new AudiobookPublicationDateError(
      "Use a real YYYY, YYYY-MM or YYYY-MM-DD date, or explicitly clear it.",
      400
    );
  return value;
}

async function publicationDateSnapshot(db: Db, editionId: string) {
  const row = await db
    .selectFrom("audiobook_editions")
    .select([
      bounded(db, "identity_id", 36).as("id"),
      bounded(db, "work_identity_id", 36).as("workId"),
      bounded(db, "publication_date", 8192).as("publicationDate"),
      bounded(db, "manual_locks", 2048).as("manualLocks"),
      sql<number>`case when ${bytes(db, "publication_date")} <= 8192 and ${bytes(db, "manual_locks")} <= 2048 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (!row) throw new AudiobookPublicationDateError("Audiobook Edition not found", 404);
  if (
    row.id !== editionId ||
    !uuid(row.id) ||
    !uuid(row.workId) ||
    row.withinLimit !== 1 ||
    row.manualLocks === null
  )
    throw unavailable();
  let locks: string[];
  try {
    const value: unknown = JSON.parse(row.manualLocks);
    if (
      !Array.isArray(value) ||
      value.length > fields.size ||
      value.some((v) => typeof v !== "string" || !fields.has(v)) ||
      new Set(value).size !== value.length
    )
      throw unavailable();
    locks = value;
  } catch {
    throw unavailable();
  }
  const work = await db
    .selectFrom("works")
    .select([
      bounded(db, "author_identity_id", 36).as("authorId"),
      bounded(db, "title", 8192).as("title"),
      bounded(db, "series_name", 8192).as("seriesName"),
      "series_position",
      "first_published_year",
      sql<number>`case when ${bytes(db, "title")} <= 8192 and ${bytes(db, "series_name")} <= 8192 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", row.workId)
    .executeTakeFirst();
  if (!work || !uuid(work.authorId) || work.title === null || work.withinLimit !== 1)
    throw unavailable();
  const author = await db
    .selectFrom("authors")
    .select([
      bounded(db, "name", 8192).as("name"),
      bounded(db, "sort_name", 8192).as("sortName"),
      sql<number>`case when ${bytes(db, "name")} <= 8192 and ${bytes(db, "sort_name")} <= 8192 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", work.authorId)
    .executeTakeFirst();
  if (!author || author.name === null || author.withinLimit !== 1) throw unavailable();
  const kinds = await db
    .selectFrom("media_identities")
    .select(["id", bounded(db, "kind", 32).as("kind")])
    .where("id", "in", [editionId, row.workId, work.authorId])
    .orderBy("id")
    .execute();
  if (
    kinds.length !== 3 ||
    !kinds.some((r) => r.id === editionId && r.kind === "audiobook-edition") ||
    !kinds.some((r) => r.id === row.workId && r.kind === "work") ||
    !kinds.some((r) => r.id === work.authorId && r.kind === "author")
  )
    throw unavailable();
  const evidence = {
    editionId,
    workIdentityId: row.workId,
    authorId: work.authorId,
    publicationDate: row.publicationDate,
    manualLocks: row.manualLocks,
    canonical: {
      title: work.title,
      seriesName: work.seriesName,
      seriesPosition: work.series_position,
      firstPublishedYear: work.first_published_year,
      author: author.name,
      authorSortName: author.sortName,
    },
    kinds,
  };
  return {
    ...evidence,
    locks,
    locked: locks.includes("publicationDate"),
    revision: revision(evidence),
  };
}
const revision = (evidence: unknown) =>
  createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
const publicSnapshot = (
  s: Awaited<ReturnType<typeof publicationDateSnapshot>>
): AudiobookPublicationDateMetadata => ({
  editionId: s.editionId,
  workIdentityId: s.workIdentityId,
  publicationDate: s.publicationDate,
  locked: s.locked,
  revision: s.revision,
});

const importRecoveryPending = () =>
  new AudiobookPublicationDateError(
    "Finish or review the Audiobook import recovery evidence before changing publication date metadata.",
    409,
    "import-recovery-pending"
  );

export async function getAudiobookPublicationDateMetadata(
  db: Db,
  editionId: string
): Promise<AudiobookPublicationDateMetadata> {
  if (db.isTransaction) return publicSnapshot(await publicationDateSnapshot(db, editionId));
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(async (trx) => publicSnapshot(await publicationDateSnapshot(trx, editionId)));
}

/** Catalogue publication date only. No media, sidecar, job, journal or historical binding writes. */
export async function saveAudiobookPublicationDateMetadata(
  db: Db,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
): Promise<AudiobookPublicationDateMetadata> {
  const publicationDate = validateAudiobookPublicationDate(input);
  if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new AudiobookPublicationDateError("Invalid publicationDate revision", 400);
  if (typeof authorize !== "function") throw unavailable();
  const save = async (trx: Db) => {
    const first = await publicationDateSnapshot(trx, editionId);
    if (first.revision !== expectedRevision)
      throw new AudiobookPublicationDateError(
        "Publication date or Edition evidence changed; reload and review before saving."
      );
    // Pin bounded parent IDs before the shared helper hydrates them; preserve its Edition/Work order.
    const editionLock = await trx
      .updateTable("audiobook_editions")
      .set({ updated_at: sql.ref("updated_at") })
      .where("identity_id", "=", editionId)
      .where("work_identity_id", "=", first.workIdentityId)
      .where("manual_locks", "=", first.manualLocks)
      .where("publication_date", first.publicationDate === null ? "is" : "=", first.publicationDate)
      .executeTakeFirst();
    if (Number(editionLock.numUpdatedRows) !== 1) throw unavailable();
    const workLock = await trx
      .updateTable("works")
      .set({ title: sql.ref("title") })
      .where("identity_id", "=", first.workIdentityId)
      .where("author_identity_id", "=", first.authorId)
      .executeTakeFirst();
    if (Number(workLock.numUpdatedRows) !== 1) throw unavailable();
    try {
      await lockAudiobookImportParents(trx, editionId);
    } catch {
      throw unavailable();
    }
    const current = await publicationDateSnapshot(trx, editionId);
    if (current.revision !== first.revision) throw unavailable();
    await authorize(trx);
    if ((await publicationDateSnapshot(trx, editionId)).revision !== current.revision)
      throw unavailable();
    const meaningful = publicationDate !== current.publicationDate || !current.locked;
    const locks = current.locked ? current.locks : [...current.locks, "publicationDate"];
    const rawLocks = meaningful ? JSON.stringify(locks) : current.manualLocks;
    if (meaningful) {
      await assertAudiobookMetadataImportsWritable(trx, editionId, importRecoveryPending);
      const updated = await trx
        .updateTable("audiobook_editions")
        .set({ publication_date: publicationDate, manual_locks: rawLocks, updated_at: nowIso() })
        .where("identity_id", "=", editionId)
        .where("work_identity_id", "=", current.workIdentityId)
        .where(
          "publication_date",
          current.publicationDate === null ? "is" : "=",
          current.publicationDate
        )
        .where("manual_locks", "=", current.manualLocks)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) throw unavailable();
    }
    await authorize(trx);
    const saved = await publicationDateSnapshot(trx, editionId);
    if (
      saved.workIdentityId !== current.workIdentityId ||
      saved.authorId !== current.authorId ||
      saved.publicationDate !== publicationDate ||
      saved.manualLocks !== rawLocks ||
      JSON.stringify(saved.canonical) !== JSON.stringify(current.canonical) ||
      !saved.locked
    )
      throw unavailable();
    if (meaningful)
      await assertAudiobookMetadataImportsWritable(trx, editionId, importRecoveryPending);
    return publicSnapshot(saved);
  };
  return db.isTransaction ? save(db) : db.transaction().execute(save);
}
