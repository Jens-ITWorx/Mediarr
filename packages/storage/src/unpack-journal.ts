import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { freeBytes } from "./fsops.js";
import {
  GeneralUnpackError,
  type PreparedImportOutput,
  type ResumedUnpackStage,
  type UnpackReservation,
} from "./unpack.js";

interface BeginUnpackInput {
  grabId: string;
  sourcePath: string;
  stagingRoot: string;
  dialect?: "sqlite" | "postgres";
  minFreeBytes?: number;
  freeBytesFn?: (root: string) => Promise<number | null>;
}

/**
 * Durable owner record + capacity reservation for one grab's temporary extraction. The reservation
 * records FUTURE bytes still to be written; live filesystem free space already accounts for bytes
 * reported through progress, preventing double-counting during recursive extraction.
 */
export class UnpackOperationJournal implements UnpackReservation {
  readonly #id: string;
  readonly resumedStage?: ResumedUnpackStage;

  private constructor(
    private readonly db: Db,
    private readonly input: BeginUnpackInput,
    id: string,
    resumedStage?: ResumedUnpackStage
  ) {
    this.#id = id;
    if (resumedStage) this.resumedStage = resumedStage;
  }

  static async begin(db: Db, input: BeginUnpackInput): Promise<UnpackOperationJournal> {
    const sourceIdentity = JSON.stringify(await sourceIdentityFor(input.sourcePath));
    const existing = await db
      .selectFrom("unpack_operations")
      .selectAll()
      .where("grab_id", "=", input.grabId)
      .executeTakeFirst();
    if (existing) {
      if (
        existing.source_identity !== sourceIdentity ||
        existing.source_path !== input.sourcePath
      ) {
        await db
          .updateTable("unpack_operations")
          .set({
            status: "needs_review",
            error: "source identity changed after unpack planning",
            released_at: nowIso(),
            updated_at: nowIso(),
          })
          .where("id", "=", existing.id)
          .execute();
        throw new GeneralUnpackError(
          "archive source changed after the prior unpack attempt; reconciliation is required",
          "EXTRACTION_FAILED"
        );
      }
      if (existing.status === "needs_review") {
        throw new GeneralUnpackError(
          `prior unpack operation requires reconciliation: ${existing.staging_path ?? existing.error ?? "unknown staging state"}`,
          "EXTRACTION_FAILED"
        );
      }
      if (existing.released_at == null && existing.status === "staged") {
        // The same grab was interrupted after its stage completed (a deploy between unpack and
        // import). The source is unchanged, so its own finished stage is reused when still intact.
        const resumed = await intactStage(existing, input);
        if (resumed) return new UnpackOperationJournal(db, input, existing.id, resumed);
      }
      if (existing.released_at == null && existing.status !== "failed") {
        // A prior worker may have left staging output. Never create a second stage or guess whether
        // the first is complete; the exact owned path remains recorded for Attention/reconciliation.
        await db
          .updateTable("unpack_operations")
          .set({
            status: "needs_review",
            error: `stale unpack owner detected in state ${existing.status}`,
            released_at: nowIso(),
            updated_at: nowIso(),
          })
          .where("id", "=", existing.id)
          .execute();
        throw new GeneralUnpackError(
          `prior unpack operation is ${existing.status}; reconcile ${existing.staging_path ?? "its staging reservation"}`,
          "EXTRACTION_FAILED"
        );
      }
      await db
        .updateTable("unpack_operations")
        .set({
          status: "inspecting",
          staging_path: null,
          device_id: null,
          volume_root: null,
          reserved_bytes: 0,
          archive_count: 0,
          entry_count: 0,
          extracted_bytes: 0,
          manifest: null,
          error: null,
          updated_at: nowIso(),
          completed_at: null,
          released_at: null,
        })
        .where("id", "=", existing.id)
        .execute();
      return new UnpackOperationJournal(db, input, existing.id);
    }

    const id = randomUUID();
    const now = nowIso();
    await db
      .insertInto("unpack_operations")
      .values({
        id,
        grab_id: input.grabId,
        source_path: input.sourcePath,
        source_identity: sourceIdentity,
        staging_path: null,
        status: "inspecting",
        device_id: null,
        volume_root: null,
        reserved_bytes: 0,
        archive_count: 0,
        entry_count: 0,
        extracted_bytes: 0,
        manifest: null,
        error: null,
        created_at: now,
        updated_at: now,
        completed_at: null,
        released_at: null,
      })
      .execute();
    return new UnpackOperationJournal(db, input, id);
  }

  /** Release capacity while retaining owned staging evidence for Attention/manual reconciliation. */
  static async retainForReview(db: Db, grabId: string, reason: string): Promise<void> {
    const now = nowIso();
    await db
      .updateTable("unpack_operations")
      .set({
        status: "needs_review",
        error: reason,
        released_at: now,
        completed_at: now,
        updated_at: now,
      })
      .where("grab_id", "=", grabId)
      .where("released_at", "is", null)
      .execute();
  }

  async reserve(totalBytes: number, volumeRoot: string): Promise<void> {
    const stagingRoot = path.resolve(this.input.stagingRoot);
    const resolvedVolume = path.resolve(volumeRoot);
    if (!resolvedVolume.startsWith(stagingRoot + path.sep)) {
      throw new GeneralUnpackError(
        "staging reservation escaped its configured root",
        "INSUFFICIENT_STAGING_SPACE"
      );
    }
    const stat = await fsp.stat(volumeRoot, { bigint: true });
    const deviceId = String(stat.dev);
    const free = await (this.input.freeBytesFn ?? freeBytes)(volumeRoot);
    const stagingPath = path.dirname(volumeRoot);
    await this.db.transaction().execute(async (trx) => {
      if ((this.input.dialect ?? "sqlite") === "postgres") {
        await sql`select pg_advisory_xact_lock(920185)`.execute(trx);
      }
      const current = await trx
        .selectFrom("unpack_operations")
        .select(["extracted_bytes", "device_id"])
        .where("id", "=", this.#id)
        .executeTakeFirstOrThrow();
      if (current.device_id != null && current.device_id !== deviceId) {
        throw new GeneralUnpackError(
          "one unpack operation cannot span staging filesystems",
          "INSUFFICIENT_STAGING_SPACE"
        );
      }
      const others = await trx
        .selectFrom("unpack_operations")
        .select(["reserved_bytes", "extracted_bytes"])
        .where("device_id", "=", deviceId)
        .where("released_at", "is", null)
        .where("id", "!=", this.#id)
        .execute();
      const otherOutstanding = others.reduce(
        (sum, row) => sum + Math.max(0, Number(row.reserved_bytes) - Number(row.extracted_bytes)),
        0
      );
      const ownOutstanding = Math.max(0, totalBytes - Number(current.extracted_bytes));
      const required =
        otherOutstanding + ownOutstanding + (this.input.minFreeBytes ?? 5 * 1024 ** 3);
      if (free !== null && free < required) {
        throw new GeneralUnpackError(
          `staging reservation refused: ${free} bytes free, ${required} required including active reservations`,
          "INSUFFICIENT_STAGING_SPACE"
        );
      }
      await trx
        .updateTable("unpack_operations")
        .set({
          status: "extracting",
          device_id: deviceId,
          volume_root: volumeRoot,
          staging_path: stagingPath,
          reserved_bytes: totalBytes,
          updated_at: nowIso(),
        })
        .where("id", "=", this.#id)
        .execute();
    });
  }

  async progress(entryCount: number, extractedBytes: number): Promise<void> {
    const current = await this.db
      .selectFrom("unpack_operations")
      .select(["entry_count", "extracted_bytes"])
      .where("id", "=", this.#id)
      .executeTakeFirstOrThrow();
    await this.db
      .updateTable("unpack_operations")
      .set({
        entry_count: Math.max(current.entry_count, entryCount),
        extracted_bytes: Math.max(Number(current.extracted_bytes), extractedBytes),
        updated_at: nowIso(),
      })
      .where("id", "=", this.#id)
      .where("released_at", "is", null)
      .execute();
  }

  async staged(result: {
    stagingPath: string;
    archiveCount: number;
    entryCount: number;
    extractedBytes: number;
    manifest: unknown;
  }): Promise<void> {
    await this.db
      .updateTable("unpack_operations")
      .set({
        status: "staged",
        staging_path: result.stagingPath,
        archive_count: result.archiveCount,
        entry_count: result.entryCount,
        extracted_bytes: result.extractedBytes,
        manifest: JSON.stringify(result.manifest),
        updated_at: nowIso(),
      })
      .where("id", "=", this.#id)
      .where("released_at", "is", null)
      .execute();
  }

  async failed(error: string): Promise<void> {
    await this.db
      .updateTable("unpack_operations")
      .set({ status: "failed", error, updated_at: nowIso(), completed_at: nowIso() })
      .where("id", "=", this.#id)
      .execute();
  }

  async release(finalStatus: "imported" | "failed" | "needs_review"): Promise<void> {
    const now = nowIso();
    await this.db
      .updateTable("unpack_operations")
      .set({ status: finalStatus, released_at: now, completed_at: now, updated_at: now })
      .where("id", "=", this.#id)
      .where("released_at", "is", null)
      .execute();
  }
}

/** The recorded stage, only when it is inside the staging root and every staged file is present. */
async function intactStage(
  row: { staging_path: string | null; manifest: string | null; extracted_bytes: number },
  input: BeginUnpackInput
): Promise<ResumedUnpackStage | null> {
  if (!row.staging_path || !row.manifest) return null;
  const stagingPath = path.resolve(row.staging_path);
  if (!stagingPath.startsWith(path.resolve(input.stagingRoot) + path.sep)) return null;
  if (!(await fsp.lstat(stagingPath).catch(() => null))?.isDirectory()) return null;
  let manifest: {
    sourcePath?: unknown;
    archives?: PreparedImportOutput["archives"];
    extractedFiles?: unknown;
  };
  try {
    manifest = JSON.parse(row.manifest) as typeof manifest;
  } catch {
    return null;
  }
  if (manifest.sourcePath !== input.sourcePath || !Array.isArray(manifest.archives)) return null;
  const files = manifest.extractedFiles;
  if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) return null;
  for (const file of files as string[]) {
    if (!path.resolve(file).startsWith(stagingPath + path.sep)) return null;
    const stat = await fsp.lstat(file).catch(() => null);
    if (!stat?.isFile()) return null;
  }
  return {
    stagingPath: row.staging_path,
    archives: manifest.archives,
    extractedFiles: files as string[],
    extractedBytes: Number(row.extracted_bytes),
  };
}

async function sourceIdentityFor(sourcePath: string): Promise<Record<string, string | number>> {
  const stat = await fsp.lstat(sourcePath, { bigint: true });
  return {
    device: String(stat.dev),
    inode: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
  };
}
