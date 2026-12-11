import { createHash } from "node:crypto";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { lockAudiobookImportParents } from "./fulfillment.js";
import { assertAudiobookMetadataImportsWritable } from "./metadata-import-readiness.js";

export class AudiobookSubtitleError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 409,
    readonly reason?: "import-recovery-pending"
  ) {
    super(message);
    this.name = "AudiobookSubtitleError";
  }
}
export interface AudiobookSubtitleMetadata {
  editionId: string;
  workIdentityId: string;
  subtitle: string | null;
  locked: boolean;
  revision: string;
}
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const controls = /[\u0000-\u001f\u007f-\u009f]/;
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
  new AudiobookSubtitleError(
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

export function validateAudiobookSubtitle(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 500 || controls.test(value) || !value.trim())
    throw new AudiobookSubtitleError(
      "Use a nonblank subtitle of at most 500 characters without control characters, or explicitly clear it.",
      400
    );
  return value.trim();
}

async function subtitleSnapshot(db: Db, editionId: string) {
  const row = await db
    .selectFrom("audiobook_editions")
    .select([
      bounded(db, "identity_id", 36).as("id"),
      bounded(db, "work_identity_id", 36).as("workId"),
      bounded(db, "subtitle", 2000).as("subtitle"),
      bounded(db, "manual_locks", 2048).as("manualLocks"),
      sql<number>`case when ${bytes(db, "subtitle")} <= 2000 and ${bytes(db, "manual_locks")} <= 2048 then 1 else 0 end`.as(
        "withinLimit"
      ),
    ])
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (!row) throw new AudiobookSubtitleError("Audiobook Edition not found", 404);
  if (
    row.id !== editionId ||
    !uuid(row.id) ||
    !uuid(row.workId) ||
    row.withinLimit !== 1 ||
    row.manualLocks === null
  )
    throw unavailable();
  if (
    row.subtitle !== null &&
    (row.subtitle.length > 500 ||
      !row.subtitle.trim() ||
      row.subtitle.trim() !== row.subtitle ||
      controls.test(row.subtitle))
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
    subtitle: row.subtitle,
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
  return { ...evidence, locks, locked: locks.includes("subtitle"), revision: revision(evidence) };
}
const revision = (evidence: unknown) =>
  createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
const publicSnapshot = (
  s: Awaited<ReturnType<typeof subtitleSnapshot>>
): AudiobookSubtitleMetadata => ({
  editionId: s.editionId,
  workIdentityId: s.workIdentityId,
  subtitle: s.subtitle,
  locked: s.locked,
  revision: s.revision,
});

const importRecoveryPending = () =>
  new AudiobookSubtitleError(
    "Finish or review the Audiobook import recovery evidence before changing subtitle metadata.",
    409,
    "import-recovery-pending"
  );

export async function getAudiobookSubtitleMetadata(
  db: Db,
  editionId: string
): Promise<AudiobookSubtitleMetadata> {
  if (db.isTransaction) return publicSnapshot(await subtitleSnapshot(db, editionId));
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(async (trx) => publicSnapshot(await subtitleSnapshot(trx, editionId)));
}

/** Catalogue subtitle only. No media, sidecar, job, journal or historical binding writes. */
export async function saveAudiobookSubtitleMetadata(
  db: Db,
  editionId: string,
  expectedRevision: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
): Promise<AudiobookSubtitleMetadata> {
  const subtitle = validateAudiobookSubtitle(input);
  if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision))
    throw new AudiobookSubtitleError("Invalid subtitle revision", 400);
  if (typeof authorize !== "function") throw unavailable();
  const save = async (trx: Db) => {
    const first = await subtitleSnapshot(trx, editionId);
    if (first.revision !== expectedRevision)
      throw new AudiobookSubtitleError(
        "Subtitle or Edition evidence changed; reload and review before saving."
      );
    // Pin bounded parent IDs before the shared helper hydrates them; preserve its Edition/Work order.
    const editionLock = await trx
      .updateTable("audiobook_editions")
      .set({ updated_at: sql.ref("updated_at") })
      .where("identity_id", "=", editionId)
      .where("work_identity_id", "=", first.workIdentityId)
      .where("manual_locks", "=", first.manualLocks)
      .where("subtitle", first.subtitle === null ? "is" : "=", first.subtitle)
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
    const current = await subtitleSnapshot(trx, editionId);
    if (current.revision !== first.revision) throw unavailable();
    await authorize(trx);
    if ((await subtitleSnapshot(trx, editionId)).revision !== current.revision) throw unavailable();
    const meaningful = subtitle !== current.subtitle || !current.locked;
    const locks = current.locked ? current.locks : [...current.locks, "subtitle"];
    const rawLocks = meaningful ? JSON.stringify(locks) : current.manualLocks;
    if (meaningful) {
      await assertAudiobookMetadataImportsWritable(trx, editionId, importRecoveryPending);
      const updated = await trx
        .updateTable("audiobook_editions")
        .set({ subtitle, manual_locks: rawLocks, updated_at: nowIso() })
        .where("identity_id", "=", editionId)
        .where("work_identity_id", "=", current.workIdentityId)
        .where("subtitle", current.subtitle === null ? "is" : "=", current.subtitle)
        .where("manual_locks", "=", current.manualLocks)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) throw unavailable();
    }
    await authorize(trx);
    const saved = await subtitleSnapshot(trx, editionId);
    if (
      saved.workIdentityId !== current.workIdentityId ||
      saved.authorId !== current.authorId ||
      saved.subtitle !== subtitle ||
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
