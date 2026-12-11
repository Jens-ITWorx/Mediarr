import { randomUUID } from "node:crypto";
import type { Db, FileAssetsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

/**
 * File inventory primitive. One row per known physical file; domain aggregates reference assets
 * through mapping tables. Paths are stored exactly as given (normalization policy belongs to the
 * storage layer, M04). Deleting an asset row is not a file deletion — file mutations go through
 * the File Operation Journal (M04); this table records what is known to exist.
 */
export class FileAssetRepository {
  constructor(private readonly db: Db) {}

  async upsertByPath(
    input: {
      path: string;
      sizeBytes: number;
      mtime?: string;
      mediaInfo?: unknown;
      deviceId?: string;
      inode?: string;
      linkCount?: number;
      quickHash?: string;
      importQuality?: string;
    },
    options: { requireFresh?: boolean } = {}
  ): Promise<FileAssetsTable> {
    const now = nowIso();
    const existing = await this.db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", input.path)
      .executeTakeFirst();

    if (existing) {
      if (options.requireFresh) throw new Error("File inventory path is already registered");
      const updated = {
        size_bytes: input.sizeBytes,
        mtime: input.mtime ?? existing.mtime,
        media_info:
          input.mediaInfo !== undefined ? JSON.stringify(input.mediaInfo) : existing.media_info,
        verified_at: now,
        missing_since: null,
        updated_at: now,
        device_id: input.deviceId ?? existing.device_id,
        inode: input.inode ?? existing.inode,
        link_count: input.linkCount ?? existing.link_count,
        quick_hash: input.quickHash ?? existing.quick_hash,
        import_quality: input.importQuality ?? existing.import_quality,
        // Generic inventory upserts cannot attest that the bytes still belong to the old grab.
        import_revision: null,
      };
      await this.db.updateTable("file_assets").set(updated).where("id", "=", existing.id).execute();
      // A new import quality supersedes an operator correction of the previous bytes.
      if (input.importQuality != null)
        await this.db
          .deleteFrom("file_quality_overrides")
          .where("file_asset_id", "=", existing.id)
          .execute();
      return { ...existing, ...updated };
    }

    const row: FileAssetsTable = {
      id: randomUUID(),
      path: input.path,
      size_bytes: input.sizeBytes,
      mtime: input.mtime ?? null,
      media_info: input.mediaInfo !== undefined ? JSON.stringify(input.mediaInfo) : null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: input.deviceId ?? null,
      inode: input.inode ?? null,
      link_count: input.linkCount ?? null,
      quick_hash: input.quickHash ?? null,
      import_quality: input.importQuality ?? null,
      import_revision: null,
      post_processing_until: null,
    };
    await this.db.insertInto("file_assets").values(row).execute();
    return row;
  }

  async get(id: string): Promise<FileAssetsTable | undefined> {
    return this.db.selectFrom("file_assets").selectAll().where("id", "=", id).executeTakeFirst();
  }

  async getByPath(path: string): Promise<FileAssetsTable | undefined> {
    return this.db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", path)
      .executeTakeFirst();
  }

  /** Marks an asset as missing on disk without destroying inventory knowledge. */
  async markMissing(id: string): Promise<void> {
    await this.db
      .updateTable("file_assets")
      .set({ missing_since: nowIso(), updated_at: nowIso() })
      .where("id", "=", id)
      .execute();
  }
}
