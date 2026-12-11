import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  readAudiobookAcquisitionIntent,
  requireAudiobookMetadata,
  type AuthorizeAudiobookMetadata,
} from "@mediarr/audiobooks";
import { containExistingPath, GeneralUnpackError } from "@mediarr/storage";
import type { PreparedAcquisitionOutput } from "@mediarr/acquisition";

const unavailable = () =>
  new GeneralUnpackError(
    "The original Audio staging evidence changed or is unavailable; retain it for review.",
    "EXTRACTION_FAILED"
  );
const absolute = (value: unknown): value is string =>
  typeof value === "string" &&
  path.isAbsolute(value) &&
  !value.includes("\0") &&
  Buffer.byteLength(value) <= 4096;

/** Complete extraction ownership atomically with the original child and grab, without byte work. */
export async function completeAudiobookStaging(
  transaction: Db,
  input: { grabId: string; planId: string },
  authorize: AuthorizeAudiobookMetadata
): Promise<void> {
  if (!transaction.isTransaction) throw unavailable();
  await requireAudiobookMetadata(authorize, transaction);
  const child = await readAudiobookAcquisitionIntent(transaction, input.grabId);
  if (child?.status !== "completed" || child.planId !== input.planId) throw unavailable();
  await transaction
    .updateTable("unpack_operations")
    .set({ status: sql`status` })
    .where("grab_id", "=", input.grabId)
    .execute();
  const row = await transaction
    .selectFrom("unpack_operations")
    .select(["id", "status"])
    .where("grab_id", "=", input.grabId)
    .executeTakeFirst();
  if (!row) return;
  if (!["staged", "needs_review", "imported"].includes(row.status)) throw unavailable();
  if (row.status !== "imported") {
    const timestamp = nowIso();
    const updated = await transaction
      .updateTable("unpack_operations")
      .set({
        status: "imported",
        error: null,
        released_at: timestamp,
        completed_at: timestamp,
        updated_at: timestamp,
      })
      .where("id", "=", row.id)
      .where("grab_id", "=", input.grabId)
      .where("status", "=", row.status)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) !== 1) throw unavailable();
  }
  await requireAudiobookMetadata(authorize, transaction);
}

/** Reopen only the original completed extraction; never unpack a second copy for an existing plan. */
export async function recoverAudiobookStaging(
  db: Db,
  input: { grabId: string; planId: string; sourcePath: string; stagingRoot: string },
  authorize: AuthorizeAudiobookMetadata,
  assertActive: (transaction?: Db) => Promise<void>
): Promise<PreparedAcquisitionOutput> {
  await assertActive();
  await requireAudiobookMetadata(authorize);
  const child = await readAudiobookAcquisitionIntent(db, input.grabId);
  if (!child || child.planId !== input.planId || child.status === "pending") throw unavailable();
  const bounded = (column: string, max: number) =>
    sql<string | null>`case when ${
      isPostgresDb(db)
        ? sql`octet_length(${sql.ref(column)})`
        : sql`length(cast(${sql.ref(column)} as blob))`
    } <= ${max} then ${sql.ref(column)} else null end`;
  const row = await db
    .selectFrom("unpack_operations")
    .select([
      "id",
      "status",
      "archive_count",
      "entry_count",
      "extracted_bytes",
      "device_id",
      bounded("source_path", 4096).as("sourcePath"),
      bounded("source_identity", 4096).as("sourceIdentity"),
      bounded("staging_path", 4096).as("stagingPath"),
      bounded("manifest", 1_048_576).as("manifest"),
    ])
    .where("grab_id", "=", input.grabId)
    .executeTakeFirst();
  // Direct-file imports have no extraction owner. Their original journal still fences every source.
  if (!row)
    return {
      outputPath: input.sourcePath,
      staged: false,
      archives: 0,
      totalUncompressedBytes: 0,
      cleanup: async () => {},
    };
  if (
    !absolute(input.sourcePath) ||
    !absolute(input.stagingRoot) ||
    row.sourcePath !== input.sourcePath ||
    !row.sourceIdentity ||
    !row.manifest ||
    !absolute(row.stagingPath) ||
    !["staged", "needs_review"].includes(row.status) ||
    !/^[0-9a-zA-Z-]+$/.test(row.id) ||
    path.dirname(path.resolve(row.stagingPath)) !== path.resolve(input.stagingRoot) ||
    !/^mediarr-unpack-[a-zA-Z0-9]{6}$/.test(path.basename(row.stagingPath))
  )
    throw unavailable();
  const [root, stage, source, stageStat] = await Promise.all([
    realpath(input.stagingRoot),
    realpath(row.stagingPath),
    lstat(input.sourcePath, { bigint: true }),
    lstat(row.stagingPath, { bigint: true }),
  ]).catch(() => {
    throw unavailable();
  });
  if (
    !stageStat.isDirectory() ||
    stageStat.isSymbolicLink() ||
    path.dirname(stage) !== root ||
    stage !== path.resolve(row.stagingPath) ||
    String(stageStat.dev) !== row.device_id ||
    source.isSymbolicLink()
  )
    throw unavailable();
  const identity = JSON.parse(row.sourceIdentity) as unknown;
  const currentIdentity = {
    device: String(source.dev),
    inode: String(source.ino),
    size: String(source.size),
    mtimeNs: String(source.mtimeNs),
    type: source.isFile() ? "file" : source.isDirectory() ? "directory" : "other",
  };
  if (JSON.stringify(identity) !== JSON.stringify(currentIdentity)) throw unavailable();
  const manifest = JSON.parse(row.manifest) as {
    sourcePath?: unknown;
    archives?: unknown;
    extractedFiles?: unknown;
  };
  if (
    !manifest ||
    manifest.sourcePath !== input.sourcePath ||
    !Array.isArray(manifest.archives) ||
    !Array.isArray(manifest.extractedFiles) ||
    manifest.archives.length !== row.archive_count ||
    manifest.archives.length > 64 ||
    manifest.extractedFiles.length > 5000 ||
    !Number.isSafeInteger(Number(row.extracted_bytes)) ||
    Number(row.extracted_bytes) < 0
  )
    throw unavailable();
  for (const file of manifest.extractedFiles) {
    if (!absolute(file) || !(await containExistingPath(stage, file))) throw unavailable();
  }
  await assertActive();
  await requireAudiobookMetadata(authorize);
  return {
    outputPath: row.stagingPath,
    staged: true,
    archives: row.archive_count,
    totalUncompressedBytes: Number(row.extracted_bytes),
    // Retained recovery staging is evidence, not a fresh cleanup grant. Preserve its bytes.
    cleanup: async () => {},
  };
}
