import { createHash } from "node:crypto";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { applyChapterEvidence, validateChapters, type ChapterInput, type ChapterRecord } from "./chapters.js";
import { AudiobookRepository } from "./repository.js";
import { lockAudiobookImportParents } from "./fulfillment.js";

export class AudiobookChapterMetadataError extends Error {
  constructor(
    message: string,
    readonly statusCode: 404 | 409 = 409
  ) {
    super(message);
    this.name = "AudiobookChapterMetadataError";
  }
}

export interface AudiobookChapterMetadata {
  editionId: string;
  totalDurationSeconds: number | null;
  chapters: ChapterRecord[];
  revision: string;
}

/** Under the Edition lock, check before writing and after the final grant. Original imports may
 * recover from corrected chapters; generated output remains tied to its admitted timeline. */
export async function assertAudiobookChapterMetadataWritable(
  db: Db,
  editionId: string
): Promise<void> {
  let cursor: string | undefined;
  for (let count = 0; count <= 32; count++) {
    const bytes = (column: string) =>
      isPostgresDb(db)
        ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
        : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
    let query = db
      .selectFrom("audiobook_import_fulfillments")
      .select([
        sql<string | null>`case when ${bytes("plan_id")} <= 256 then plan_id else null end`.as(
          "id"
        ),
        sql<string | null>`case when ${bytes("payload")} <= 262144 then payload else null end`.as(
          "payload"
        ),
      ])
      .where("edition_identity_id", "=", editionId)
      .where("status", "=", "pending")
      .orderBy("plan_id")
      .limit(1);
    if (cursor !== undefined) query = query.where("plan_id", ">", cursor);
    const row = await query.executeTakeFirst();
    if (!row) return;
    try {
      if (count === 32 || !row.id || !row.payload) throw new Error();
      const payload: unknown = JSON.parse(row.payload);
      if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        Object.hasOwn(payload, "purpose") ||
        Object.hasOwn(payload, "generation")
      )
        throw new Error();
    } catch {
      throw new AudiobookChapterMetadataError(
        "Recover the pending generated import before editing chapters."
      );
    }
    cursor = row.id!;
  }
}

async function chapterMetadata(db: Db, editionId: string): Promise<AudiobookChapterMetadata> {
  const edition = await db
    .selectFrom("audiobook_editions as edition")
    .innerJoin("media_identities as identity", "identity.id", "edition.identity_id")
    .select([
      "edition.identity_id",
      "edition.work_identity_id",
      "edition.total_duration_seconds",
      "identity.kind",
    ])
    .where("edition.identity_id", "=", editionId)
    .executeTakeFirst();
  if (!edition) throw new AudiobookChapterMetadataError("Audiobook Edition not found", 404);
  if (
    edition.kind !== "audiobook-edition" ||
    (edition.total_duration_seconds !== null &&
      (!Number.isFinite(edition.total_duration_seconds) || edition.total_duration_seconds < 0))
  )
    throw new AudiobookChapterMetadataError("Current Edition timeline evidence is unavailable.");
  const chapters: ChapterRecord[] = [];
  let after: string | null = null;
  let bytes = 0;
  while (true) {
    let query = db
      .selectFrom("audiobook_chapters")
      .select([
        "idx",
        "start_seconds",
        "end_seconds",
        "locked",
        sql<
          string | null
        >`case when length(cast(id as text)) <= 64 then cast(id as text) else null end`.as("id"),
        sql<
          ChapterRecord["source"] | null
        >`case when length(source) <= 16 then source else null end`.as("source"),
        sql<string | null>`case when length(title) <= 4096 then title else null end`.as("title"),
        sql<string | null>`case when length(provenance) <= 4096 then provenance else null end`.as(
          "provenance"
        ),
        sql<number>`case when length(title) > 4096 or length(provenance) > 4096 then 1 else 0 end`.as(
          "oversized"
        ),
      ])
      .where("edition_identity_id", "=", edition.identity_id)
      .orderBy("id")
      .limit(250);
    if (after !== null) query = query.where("id", ">", after);
    const rows = await query.execute();
    for (const row of rows) {
      if (
        row.oversized !== 0 ||
        typeof row.id !== "string" ||
        typeof row.source !== "string" ||
        (row.provenance !== null && typeof row.provenance !== "string") ||
        typeof row.title !== "string" ||
        !Number.isSafeInteger(row.idx) ||
        !Number.isFinite(row.start_seconds) ||
        (row.end_seconds !== null && !Number.isFinite(row.end_seconds)) ||
        (row.locked !== 0 && row.locked !== 1) ||
        !["manual", "embedded", "provider"].includes(row.source)
      )
        throw new AudiobookChapterMetadataError(
          "Current chapter evidence is invalid or exceeds the safe editing limit."
        );
      const chapter: ChapterRecord = {
        idx: row.idx,
        title: row.title,
        startSeconds: row.start_seconds,
        endSeconds: row.end_seconds,
        source: row.source,
        locked: row.locked === 1,
        provenance: row.provenance,
      };
      bytes += Buffer.byteLength(JSON.stringify(chapter));
      if (chapters.length >= 10_000 || bytes > 4 * 1024 * 1024)
        throw new AudiobookChapterMetadataError(
          "The current chapter list exceeds the safe editing limit."
        );
      chapters.push(chapter);
    }
    if (rows.length < 250) break;
    after = rows.at(-1)!.id;
  }
  chapters.sort((a, b) => a.idx - b.idx);
  if (new Set(chapters.map((chapter) => chapter.idx)).size !== chapters.length)
    throw new AudiobookChapterMetadataError("Current chapter positions are ambiguous.");
  const snapshot = {
    editionId: edition.identity_id,
    totalDurationSeconds: edition.total_duration_seconds,
    chapters,
  };
  return {
    ...snapshot,
    revision: createHash("sha256")
      .update(JSON.stringify({ ...snapshot, workIdentityId: edition.work_identity_id }))
      .digest("hex"),
  };
}

export async function getAudiobookChapterMetadata(
  db: Db,
  editionId: string
): Promise<AudiobookChapterMetadata> {
  if (db.isTransaction) return chapterMetadata(db, editionId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => chapterMetadata(trx, editionId));
}

/** Same manual chapter evidence and generated-import guard as the editor; media bytes stay intact. */
export async function saveAudiobookChapterMetadata(
  db: Db,
  editionId: string,
  expectedRevision: string,
  chapters: ChapterInput[],
  authorize: (db: Db) => Promise<void>,
  assertCurrent: (db: Db) => Promise<void> = async () => undefined,
  provenance = "api:reviewed-embedded-titles"
) {
  const save = async (trx: Db) => {
    await lockAudiobookImportParents(trx, editionId);
    await authorize(trx);
    const current = await chapterMetadata(trx, editionId);
    if (current.revision !== expectedRevision) throw new AudiobookChapterMetadataError("Chapter metadata changed; refresh and review again.");
    if (chapters.length > 10000 || new Set(chapters.map(chapter => chapter.idx)).size !== chapters.length || chapters.some(chapter => !Number.isSafeInteger(chapter.idx) || chapter.idx < 0 || !Number.isFinite(chapter.startSeconds) || chapter.endSeconds != null && !Number.isFinite(chapter.endSeconds) || typeof chapter.title !== "string" || chapter.title.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(chapter.title)) || validateChapters(chapters, current.totalDurationSeconds).length)
      throw new AudiobookChapterMetadataError("The proposed chapter timeline is invalid or exceeds the safe editing limit.");
    await assertAudiobookChapterMetadataWritable(trx, editionId);
    await assertCurrent(trx);
    const merged = applyChapterEvidence(current.chapters, chapters, "manual", { provenance });
    await new AudiobookRepository(trx).setChapters(editionId, merged.result);
    const written = await chapterMetadata(trx, editionId);
    await authorize(trx);
    await assertAudiobookChapterMetadataWritable(trx, editionId);
    await assertCurrent(trx);
    const final = await chapterMetadata(trx, editionId);
    if (final.revision !== written.revision) throw new AudiobookChapterMetadataError("Chapter evidence changed while saving.");
    return { ...final, locked: true };
  };
  return db.isTransaction ? save(db) : db.transaction().execute(save);
}
