import { nowIso, type Db } from "@mediarr/database";
import type { DonorFile, StatResult } from "@mediarr/migration";

const BATCH = 200;

/**
 * Brings the stored evidence of registered files in line with what is on disk now, as the Radarr and
 * Lidarr file checks do: Sonarr replaced the file on the same path, it came back after it was marked
 * missing, or a restart renumbered the mount. Only facts about the file change; its episode links are
 * not touched. Callers pass files whose size on disk equals the size Sonarr reports. Returns how
 * many were brought up to date; a physical file another registered path claims is left alone.
 */
export async function refreshSonarrFileEvidence(
  db: Db,
  files: readonly { path: string; file: DonorFile; evidence: StatResult }[],
  signal?: AbortSignal
): Promise<number> {
  let refreshed = 0;
  for (let offset = 0; offset < files.length; offset += BATCH) {
    signal?.throwIfAborted();
    const chunk = files.slice(offset, offset + BATCH);
    refreshed += await db.transaction().execute(async (trx) => {
      let updated = 0;
      const assets = new Map((await trx.selectFrom("file_assets").selectAll()
        .where("path", "in", chunk.map((row) => row.path)).execute()).map((row) => [row.path, row]));
      for (const { path, file, evidence } of chunk) {
        const asset = assets.get(path);
        if (!asset || asset.post_processing_until || !evidence.mtime || !evidence.deviceId || !evidence.inode) continue;
        const sameBytes = Number(asset.size_bytes) === evidence.sizeBytes &&
          (asset.mtime === null || asset.mtime === evidence.mtime);
        if (sameBytes && !asset.missing_since && asset.mtime === evidence.mtime &&
            asset.device_id === evidence.deviceId && asset.inode === evidence.inode) continue;
        const claimed = await trx.selectFrom("file_assets").select("id")
          .where("device_id", "=", evidence.deviceId).where("inode", "=", evidence.inode)
          .where("id", "!=", asset.id).where("missing_since", "is", null).executeTakeFirst();
        if (claimed) continue;
        const now = nowIso();
        await trx.updateTable("file_assets").set({
          size_bytes: evidence.sizeBytes, mtime: evidence.mtime, device_id: evidence.deviceId,
          inode: evidence.inode, link_count: evidence.linkCount ?? asset.link_count,
          missing_since: null, verified_at: now, updated_at: now,
          // Other bytes: what was measured on, or known about, the old file no longer holds.
          ...(sameBytes ? {} : {
            quick_hash: null, import_revision: null, import_quality: file.quality,
            media_info: file.mediaInfo ? JSON.stringify(file.mediaInfo) : null,
          }),
        }).where("id", "=", asset.id).execute();
        if (!sameBytes)
          await trx.deleteFrom("file_quality_overrides").where("file_asset_id", "=", asset.id).execute();
        updated++;
      }
      return updated;
    });
  }
  return refreshed;
}
