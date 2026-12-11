import { createHash } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import { ImportExecutor, planImport, statIdentity } from "@mediarr/storage";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";

/**
 * OP098 (owner decision 2026-11-11): undo a video import that MOVED a file into the library by moving
 * that same file back to the exact path it came from. Copy and hardlink imports have no undo, so
 * nothing is ever deleted. This module is the read-only preview: it proves every condition and names
 * the first one that fails.
 */
export type ImportRevertRefusal =
  | "asset_missing"
  | "not_video"
  | "shared"
  | "no_move_import"
  | "file_changed"
  | "original_occupied"
  | "original_folder_missing"
  | "outside_download_root"
  | "download_root_read_only"
  | "cross_device"
  | "seeding";

export interface ImportRevertPreview {
  possible: boolean;
  refusal: ImportRevertRefusal | null;
  fileAssetId: string;
  from: string | null;
  to: string | null;
  planId: string | null;
  grabId: string | null;
  /** hash of every proved value; apply must present the same token */
  token: string | null;
}

interface PlanFile {
  sourcePath?: unknown;
  targetPath?: unknown;
  strategy?: unknown;
  crossDevice?: unknown;
}

const refuse = (fileAssetId: string, refusal: ImportRevertRefusal, extra: Partial<ImportRevertPreview> = {}): ImportRevertPreview => ({
  possible: false,
  refusal,
  fileAssetId,
  from: null,
  to: null,
  planId: null,
  grabId: null,
  token: null,
  ...extra,
});

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The newest completed import plan that moved (same device) a file to `assetPath`, with its source. */
export async function findMoveImport(db: Db, assetPath: string): Promise<{ planId: string; source: string } | null> {
  const ops = await db
    .selectFrom("file_operations as op")
    .innerJoin("import_plans as p", "p.id", "op.plan_id")
    .select(["op.plan_id", "p.plan", "p.completed_at"])
    .where("op.target_path", "=", assetPath)
    .where("op.kind", "=", "place")
    .where("op.state", "=", "done")
    .where("p.status", "=", "completed")
    .orderBy("p.completed_at", "desc")
    .limit(5)
    .execute();
  for (const op of ops) {
    let files: PlanFile[] = [];
    try {
      files = ((JSON.parse(op.plan) as { files?: PlanFile[] }).files ?? []) as PlanFile[];
    } catch {
      continue;
    }
    const file = files.find((entry) => entry.targetPath === assetPath);
    // only a same-device move: a copy or hardlink import left the original in place
    if (!file || file.strategy !== "move" || file.crossDevice !== false || typeof file.sourcePath !== "string") return null;
    return { planId: op.plan_id, source: file.sourcePath };
  }
  return null;
}

export async function previewImportRevert(db: Db, roots: RegisteredRoot[], fileAssetId: string): Promise<ImportRevertPreview> {
  const asset = await db
    .selectFrom("file_assets")
    .select(["id", "path", "size_bytes", "device_id", "inode", "missing_since"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!asset || asset.missing_since !== null) return refuse(fileAssetId, "asset_missing");

  const [editions, episodes, movieReps, episodeReps] = await Promise.all([
    db.selectFrom("movie_edition_files").select("edition_id").where("file_asset_id", "=", fileAssetId).execute(),
    db.selectFrom("episode_file_mappings").select("episode_identity_id").where("file_asset_id", "=", fileAssetId).execute(),
    db.selectFrom("movie_representation_files").select("representation_id").where("file_asset_id", "=", fileAssetId).execute(),
    db.selectFrom("episode_representation_files").select("representation_id").where("file_asset_id", "=", fileAssetId).execute(),
  ]);
  if (editions.length === 0 && episodes.length === 0) return refuse(fileAssetId, "not_video");
  // one owner only: an edition, or the episodes of one multi-episode file, never both or a slot copy
  if (editions.length > 1 || (editions.length > 0 && episodes.length > 0) || movieReps.length + episodeReps.length > 0)
    return refuse(fileAssetId, "shared");

  const move = await findMoveImport(db, asset.path);
  if (!move) return refuse(fileAssetId, "no_move_import");
  const base = { from: asset.path, to: move.source, planId: move.planId };

  let live;
  try {
    live = await statIdentity(asset.path);
  } catch {
    return refuse(fileAssetId, "file_changed", base);
  }
  if (
    live.sizeBytes !== asset.size_bytes ||
    (asset.device_id !== null && live.deviceId !== asset.device_id) ||
    (asset.inode !== null && live.inode !== asset.inode)
  )
    return refuse(fileAssetId, "file_changed", base);

  if (await exists(move.source)) return refuse(fileAssetId, "original_occupied", base);
  let folder;
  try {
    folder = await stat(path.dirname(move.source));
  } catch {
    return refuse(fileAssetId, "original_folder_missing", base);
  }
  if (!folder.isDirectory()) return refuse(fileAssetId, "original_folder_missing", base);

  let contained;
  try {
    contained = await containPath(move.source, roots.filter((root) => root.kind === "downloads"));
  } catch {
    return refuse(fileAssetId, "outside_download_root", base);
  }
  if (!contained.root.writable) return refuse(fileAssetId, "download_root_read_only", base);
  if (String(folder.dev) !== live.deviceId) return refuse(fileAssetId, "cross_device", base);

  const grab = await db.selectFrom("grabs").select(["id"]).where("import_plan_id", "=", move.planId).executeTakeFirst();
  if (grab) {
    const seeding = await db
      .selectFrom("seed_contracts")
      .select("id")
      .where("grab_id", "=", grab.id)
      .where("satisfied_at", "is", null)
      .executeTakeFirst();
    if (seeding) return refuse(fileAssetId, "seeding", { ...base, grabId: grab.id });
  }

  const token = createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        fileAssetId,
        from: asset.path,
        to: move.source,
        planId: move.planId,
        grabId: grab?.id ?? null,
        identity: { device: live.deviceId, inode: live.inode, size: live.sizeBytes },
        owners: { editions: editions.map((row) => row.edition_id), episodes: episodes.map((row) => row.episode_identity_id).sort() },
      })
    )
    .digest("hex");
  return { possible: true, refusal: null, fileAssetId, ...base, grabId: grab?.id ?? null, token };
}

export class ImportRevertError extends Error {
  constructor(
    readonly code: "stale" | "refused" | "denied" | "failed",
    message: string
  ) {
    super(message);
    this.name = "ImportRevertError";
  }
}

/**
 * Apply a previewed move-back. The preview is proved again and must carry the same token; the write
 * capability comes from the EffectBroker (Observe and Safe Mode refuse); the move runs as a
 * same-device rename through the journaled ImportExecutor; only after it completed does one
 * transaction detach the asset from its title, retire the library ownership claim, mark the
 * library asset missing and set the grab back to downloaded.
 */
export async function applyImportRevert(deps: {
  db: Db;
  roots: RegisteredRoot[];
  authorizeWrite: () => Promise<EffectCapability | null>;
  appendEvent: (type: string, input: { correlationId: string; resourceRef?: string; payload: Record<string, unknown> }) => Promise<unknown>;
  fileAssetId: string;
  token: string;
  actorId: string;
  correlationId: string;
}): Promise<{ reverted: true; from: string; to: string }> {
  const { db } = deps;
  const preview = await previewImportRevert(db, deps.roots, deps.fileAssetId);
  if (!preview.possible || !preview.from || !preview.to) throw new ImportRevertError("refused", preview.refusal ?? "refused");
  if (preview.token !== deps.token) throw new ImportRevertError("stale", "The file changed since the review. Review again.");
  if (!(await deps.authorizeWrite())) throw new ImportRevertError("denied", "File changes are disabled in the current runtime mode.");
  const plan = await planImport({
    authorizeProbe: deps.authorizeWrite,
    files: [{ sourcePath: preview.from, targetPath: preview.to, role: "media" }],
    policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    probeCapabilities: false,
  });
  if (plan.collisions.length || plan.files.length !== 1 || plan.files[0]!.strategy !== "move" || plan.files[0]!.crossDevice)
    throw new ImportRevertError("refused", "The original path is not free or not on the same filesystem.");
  plan.correlationId = deps.correlationId;
  plan.files[0]!.sourceLinkCount = 1;
  const executor = new ImportExecutor(db, { authorizeWrite: deps.authorizeWrite });
  await executor.createPlan(plan);
  const report = await executor.execute(plan.id);
  if (report.status !== "completed") {
    await deps.appendEvent("import.revert.failed", {
      correlationId: deps.correlationId,
      payload: { fileAssetId: deps.fileAssetId, planId: plan.id, status: report.status },
    });
    throw new ImportRevertError("failed", `The move back did not complete (${report.status}).`);
  }
  const now = new Date().toISOString();
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("movie_edition_files").where("file_asset_id", "=", deps.fileAssetId).execute();
    await trx.deleteFrom("episode_file_mappings").where("file_asset_id", "=", deps.fileAssetId).execute();
    await trx
      .updateTable("ownership_claims")
      .set({ active: 0, removed_at: now })
      .where("owner_ref", "=", deps.fileAssetId)
      .where("owner_kind", "=", "library")
      .where("active", "=", 1)
      .execute();
    await trx.updateTable("file_assets").set({ missing_since: now, updated_at: now }).where("id", "=", deps.fileAssetId).execute();
    if (preview.grabId)
      await trx.updateTable("grabs").set({ status: "completed" }).where("id", "=", preview.grabId).where("status", "=", "imported").execute();
  });
  await deps.appendEvent("import.reverted", {
    correlationId: deps.correlationId,
    payload: {
      fileAssetId: deps.fileAssetId,
      from: preview.from,
      to: preview.to,
      importPlanId: preview.planId,
      revertPlanId: plan.id,
      grabId: preview.grabId,
      actorUserId: deps.actorId,
    },
  });
  return { reverted: true, from: preview.from, to: preview.to };
}
