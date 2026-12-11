import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { Db } from "@mediarr/database";

/**
 * FE080 — why a tracked file vanished and how to get it back. Read-only: it compares the durable
 * evidence Mediarr already keeps (recycle bin, rename journal, Tdarr derivations, record
 * retirements, the inode of other tracked files) with what the filesystem shows now, and names the
 * most likely cause plus safe recovery steps. It never deletes, moves, re-links or re-searches.
 */
export type VanishedCause =
  | "still-present"
  | "recycled"
  | "purged"
  | "renamed-by-mediarr"
  | "replaced-by-tdarr"
  | "moved-in-library"
  | "root-unreachable"
  | "folder-missing"
  | "removed-outside";

export type RecoveryStep =
  | "restore-from-recycle"
  | "reconnect-storage"
  | "open-new-file"
  | "rescan-library"
  | "search-again";

export interface VanishedEvidence {
  missingSince: string | null;
  presentNow: boolean;
  recycle: { deletedAt: string; reason: string; restoredAt: string | null; purgedAt: string | null } | null;
  renamedAt: string | null;
  tdarrReplaced: boolean;
  tdarrReplacedAt: string | null;
  sameInodeElsewhere: boolean;
  /** the registered root that should hold the file is reachable (null: no root holds the path) */
  rootReachable: boolean | null;
  parentExists: boolean;
}

export interface VanishedExplanation {
  cause: VanishedCause;
  missingSince: string | null;
  /** when the evidence names a time (recycled, renamed, replaced) */
  at: string | null;
  recovery: RecoveryStep[];
}

/** Pure: the most specific cause the evidence supports, strongest evidence first. */
export function explainVanished(evidence: VanishedEvidence): VanishedExplanation {
  const result = (cause: VanishedCause, recovery: RecoveryStep[], at: string | null = null) => ({
    cause,
    missingSince: evidence.missingSince,
    at,
    recovery,
  });
  if (evidence.presentNow) return result("still-present", ["rescan-library"]);
  if (evidence.recycle && !evidence.recycle.restoredAt)
    return evidence.recycle.purgedAt
      ? result("purged", ["search-again"], evidence.recycle.purgedAt)
      : result("recycled", ["restore-from-recycle", "search-again"], evidence.recycle.deletedAt);
  if (evidence.renamedAt) return result("renamed-by-mediarr", ["open-new-file", "rescan-library"], evidence.renamedAt);
  if (evidence.tdarrReplaced) return result("replaced-by-tdarr", ["open-new-file"], evidence.tdarrReplacedAt);
  if (evidence.sameInodeElsewhere) return result("moved-in-library", ["rescan-library"]);
  if (evidence.rootReachable === false) return result("root-unreachable", ["reconnect-storage", "rescan-library"]);
  if (!evidence.parentExists) return result("folder-missing", ["rescan-library", "search-again"]);
  return result("removed-outside", ["search-again", "rescan-library"]);
}

const reachable = async (dir: string) =>
  (await stat(dir).then((info) => info.isDirectory()).catch(() => false)) &&
  (await access(dir, constants.R_OK).then(
    () => true,
    () => false
  ));

const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

/** Gather the evidence for one file asset; null when the asset does not exist. */
export async function vanishedEvidence(
  db: Db,
  fileAssetId: string,
  rootPaths: string[]
): Promise<VanishedEvidence | null> {
  const file = await db
    .selectFrom("file_assets")
    .select(["id", "path", "missing_since", "device_id", "inode"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!file) return null;
  const presentNow = await stat(file.path).then((info) => info.isFile()).catch(() => false);
  const recycle = await db
    .selectFrom("recycle_items")
    .select(["deleted_at", "reason", "restored_at", "purged_at"])
    .where("original_path", "=", file.path)
    .orderBy("deleted_at", "desc")
    .limit(1)
    .executeTakeFirst();
  const renamed = await db
    .selectFrom("rename_operations")
    .select("updated_at")
    .where("file_asset_id", "=", file.id)
    .where("status", "=", "completed")
    .orderBy("updated_at", "desc")
    .limit(1)
    .executeTakeFirst();
  const tdarr = await db
    .selectFrom("tdarr_derivations")
    .select(["output_seen_at"])
    .where("source_file_asset_id", "=", file.id)
    .where("state", "=", "imported")
    .limit(1)
    .executeTakeFirst();
  const sameInode =
    file.device_id && file.inode
      ? await db
          .selectFrom("file_assets")
          .select("id")
          .where("device_id", "=", file.device_id)
          .where("inode", "=", file.inode)
          .where("id", "<>", file.id)
          .where("missing_since", "is", null)
          .limit(1)
          .executeTakeFirst()
      : undefined;
  const target = norm(file.path);
  const root = rootPaths
    .map(norm)
    .filter((candidate) => candidate && (target === candidate || target.startsWith(`${candidate}/`)))
    .sort((a, b) => b.length - a.length)[0];
  return {
    missingSince: file.missing_since,
    presentNow,
    recycle: recycle
      ? {
          deletedAt: recycle.deleted_at,
          reason: recycle.reason,
          restoredAt: recycle.restored_at,
          purgedAt: recycle.purged_at,
        }
      : null,
    renamedAt: renamed?.updated_at ?? null,
    tdarrReplaced: Boolean(tdarr),
    tdarrReplacedAt: tdarr?.output_seen_at ?? null,
    sameInodeElsewhere: Boolean(sameInode),
    rootReachable: root ? await reachable(root) : null,
    parentExists: await reachable(path.dirname(file.path)),
  };
}
