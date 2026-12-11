import { lstat } from "node:fs/promises";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { analyzeFile, type FfprobeRunner } from "@mediarr/storage";
import type { JobContext } from "@mediarr/jobs";
import { analysisPlacementIdentity, evaluateAudioLanguageClaim } from "./videoAudioLanguageClaim.js";

function changed(): never { throw new AppError(ErrorCode.CONFLICT, "Media source or analysis ownership changed; inspect it again", 409); }
async function witness(file: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || !Number.isSafeInteger(Number(stat.size))) changed();
  return { deviceId: String(stat.dev), inode: String(stat.ino), sizeBytes: Number(stat.size),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), mtime: new Date(Number(stat.mtimeMs)).toISOString() };
}
/** A completed probe cannot certify a replaced file, clear a new processing hold, or overwrite a concurrent observation. */
export async function analyzeCurrentMediaAsset(db: Db, selected: { id: string; path: string }, ctx: Pick<JobContext, "signal" | "assertActive">,
  runner?: FfprobeRunner) {
  ctx.signal.throwIfAborted();
  const asset = await db.selectFrom("file_assets").selectAll().where("id", "=", selected.id).executeTakeFirst();
  if (!asset || asset.path !== selected.path || asset.missing_since !== null ||
    asset.post_processing_until && asset.post_processing_until > nowIso()) changed();
  const before = await witness(asset.path);
  if (before.sizeBytes !== asset.size_bytes || asset.device_id !== null && before.deviceId !== asset.device_id ||
    asset.inode !== null && before.inode !== asset.inode || asset.mtime !== null && before.mtime !== asset.mtime) changed();
  const info = await analyzeFile(asset.path, runner, ctx.signal);
  if (JSON.stringify(await witness(asset.path)) !== JSON.stringify(before)) changed();
  if (!ctx.assertActive) throw new Error("Media analysis requires a current execution fence");
  const assertActive = ctx.assertActive;
  await db.transaction().execute(async (trx) => {
    await assertActive(trx); ctx.signal.throwIfAborted();
    if (JSON.stringify(await witness(asset.path)) !== JSON.stringify(before)) changed();
    const identity = analysisPlacementIdentity(before);
    const audioLanguageClaim = info.video && identity ? await evaluateAudioLanguageClaim(trx, asset.id, identity, info) : undefined;
    if (audioLanguageClaim && JSON.stringify(await witness(asset.path)) !== JSON.stringify(before)) changed();
    const result = await trx.updateTable("file_assets").set({ media_info: JSON.stringify({ ...info, sourceIdentity: before,
      ...(audioLanguageClaim ? { audioLanguageClaim } : {}) }), post_processing_until: null })
      .where("id", "=", asset.id).where("path", "=", asset.path).where("size_bytes", "=", asset.size_bytes)
      .where("device_id", asset.device_id === null ? "is" : "=", asset.device_id)
      .where("inode", asset.inode === null ? "is" : "=", asset.inode)
      .where("mtime", asset.mtime === null ? "is" : "=", asset.mtime)
      .where("media_info", asset.media_info === null ? "is" : "=", asset.media_info)
      .where("post_processing_until", asset.post_processing_until === null ? "is" : "=", asset.post_processing_until)
      .where("missing_since", "is", null).executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) changed();
    await trx.deleteFrom("media_analysis_failures").where("file_asset_id", "=", asset.id).execute();
    await assertActive(trx); ctx.signal.throwIfAborted();
  });
  return { path: asset.path };
}
