import { applicationMessage } from "@mediarr/contracts/api-messages";
import { stat } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import { createHash } from "node:crypto";
import {
  RepresentationProfileRepository,
  readVideoRootOverrides,
  resolveVideoSlot,
} from "@mediarr/domain";
import {
  containPath,
  isCopiedMove,
  isWithin,
  realPathAllowingMissing,
  reviewedRelocationSupport,
  type ImportPlan,
  type RegisteredRoot,
} from "@mediarr/storage";
import { ADULT_ROOT_ID } from "./adultScope.js";
import { VideoRootPolicyRefusal } from "./videoRootPolicyError.js";

/**
 * G8 item-level root-folder move. Legacy alignment uses the representation profile's root;
 * explicit item/slot changes stage a typed, revisioned override until every journal settles.
 * Targets use current naming templates and the same effective-root policy as acquisition.
 * The move reuses the rename
 * evidence, the File Operation Journal executor (anchored no-replace relocation)
 * and recovery; this module resolves and re-proves the target root.
 *
 * Acquisition, season packs, new episodes, adoption and compat share the domain resolver.
 * Logical slot bindings remain separate from merged placement's primary physical root.
 */
export type RootMoveDomain = "movie" | "series";
import type { RootOverrideAction } from "@mediarr/contracts/video-root-policy";
export type { RootOverrideAction } from "@mediarr/contracts/video-root-policy";
export interface RootOverrideMoveEvidence extends RootOverrideAction {
  previousRootFolderId: string | null;
  profileId: string;
  profileRevision: string;
  placement: "split" | "merged";
  pendingMoveToken: string;
  fileAssetIds: string[];
  representations: { id: string; slot_key: string; root_folder_id: string | null }[];
  representationFileAssetIds: string[];
}

export interface RootMoveTarget {
  id: string;
  label: string;
  path: string;
  domain: RootMoveDomain;
  /** The writable registered library root that contains the root folder. */
  registeredRootId: string;
}

/** Durable part of a root-move review, stored in the rename payload and bound into its token. */
export interface RootMoveEvidence {
  version: 1;
  targetRootFolderId: string;
  targetRootPath: string;
  registeredRootId: string;
  /** Realized representations of the file; each moves to the target once all its files are there. */
  representationIds: string[];
  override?: RootOverrideMoveEvidence;
}

export async function reviewRootOverride(
  db: Db,
  resourceRef: string,
  target: Pick<RootMoveTarget, "id" | "path">,
  action: RootOverrideAction,
  domainRootPath: string
): Promise<Omit<RootOverrideMoveEvidence, "fileAssetIds">> {
  const domain = rootMoveDomain(resourceRef);
  if (!domain) rootMoveConflict("VIDEO_ROOT_OWNER_UNAVAILABLE");
  const id = resourceRef.slice(domain.length + 1);
  const item = await db
    .selectFrom(domain === "movie" ? "movies" : "series")
    .select("representation_profile_id")
    .where("identity_id", "=", id)
    .executeTakeFirst();
  const profiles = new RepresentationProfileRepository(db);
  const profile = item
    ? item.representation_profile_id !== null
      ? await profiles.get(item.representation_profile_id)
      : await profiles.defaultFor(domain)
    : null;
  if (!profile?.slots.some((slot) => slot.key === action.slotKey))
    rootMoveConflict("VIDEO_ROOT_SLOT_UNAVAILABLE");
  const { roots } = await resolveVideoSlot(db, { domain, id }, profile, action.slotKey);
  if (roots.overrideRevision !== action.expectedRevision)
    rootMoveConflict("VIDEO_ROOT_OVERRIDE_CONFLICT");
  const placement: "split" | "merged" =
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "representation.placement")
        .executeTakeFirst()
    )?.value === "merged"
      ? "merged"
      : "split";
  if (placement === "merged" && action.slotKey !== profile.slots[0]!.key)
    rootMoveConflict("VIDEO_ROOT_SECONDARY_OVERRIDE_REQUIRES_SPLIT");
  const slot = profile.slots.find((entry) => entry.key === action.slotKey)!;
  if (
    action.rootFolderId !== null
      ? action.rootFolderId !== target.id
      : slot.rootFolderId !== null
        ? slot.rootFolderId !== target.id
        : path.resolve(target.path) !== path.resolve(domainRootPath)
  )
    rootMoveConflict("VIDEO_ROOT_OVERRIDE_TARGET_MISMATCH");
  const row = (await readVideoRootOverrides(db, { domain, id })).find(
    (entry) => entry.slot_key === action.slotKey
  );
  const representations =
    domain === "movie"
      ? await db
          .selectFrom("movie_representations")
          .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
          .select(["movie_representations.id", "slot_key", "root_folder_id"])
          .where("movie_editions.movie_identity_id", "=", id)
          .orderBy("movie_representations.id")
          .limit(2001)
          .execute()
      : await db
          .selectFrom("episode_representations")
          .innerJoin(
            "episodes",
            "episodes.identity_id",
            "episode_representations.episode_identity_id"
          )
          .select(["episode_representations.id", "slot_key", "root_folder_id"])
          .where("episodes.series_identity_id", "=", id)
          .orderBy("episode_representations.id")
          .limit(2001)
          .execute();
  if (representations.length > 2000) rootMoveConflict("VIDEO_ROOT_REPRESENTATION_REVIEW_LIMIT");
  const selectedIds = representations
    .filter((row) => placement === "merged" || row.slot_key === action.slotKey)
    .map((row) => row.id);
  const representationFiles = !selectedIds.length
    ? []
    : domain === "movie"
      ? await db
          .selectFrom("movie_representation_files")
          .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
          .select("file_assets.id as file_asset_id")
          .distinct()
          .where("representation_id", "in", selectedIds)
          .where("missing_since", "is", null)
          .orderBy("file_assets.id")
          .limit(251)
          .execute()
      : await db
          .selectFrom("episode_representation_files")
          .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
          .select("file_assets.id as file_asset_id")
          .distinct()
          .where("representation_id", "in", selectedIds)
          .where("missing_since", "is", null)
          .orderBy("file_assets.id")
          .limit(251)
          .execute();
  if (representationFiles.length > 250) rootMoveConflict("VIDEO_ROOT_FILE_REVIEW_LIMIT");
  const representationFileAssetIds = representationFiles.map((row) => row.file_asset_id);
  const state = {
    ...action,
    previousRootFolderId: row?.root_folder_id ?? null,
    profileId: profile.id,
    profileRevision: profile.updatedAt,
    placement,
    representations,
    representationFileAssetIds,
  };
  return {
    ...state,
    pendingMoveToken: createHash("sha256")
      .update(JSON.stringify([resourceRef, target, state]))
      .digest("hex"),
  };
}

export async function rootOverrideBatch(
  db: Db,
  resourceRef: string,
  context: RootOverrideMoveEvidence,
  includeEvidence = false
) {
  const rows = await db
    .selectFrom("rename_operations")
    .select([
      "plan_id",
      "file_asset_id",
      "status",
      includeEvidence ? sql<string>`payload`.as("payload") : sql<string | null>`null`.as("payload"),
    ])
    .where("resource_ref", "=", resourceRef)
    .where("root_move_token", "=", context.pendingMoveToken)
    .orderBy("plan_id")
    .limit(2501)
    .execute();
  if (rows.length > 2500) rootMoveConflict("VIDEO_ROOT_JOURNAL_REVIEW_LIMIT");
  const selected = rows.filter((row) => {
    if (!includeEvidence) return true;
    const value = JSON.parse(row.payload!) as { rootMove?: RootMoveEvidence };
    if (value.rootMove?.override?.pendingMoveToken !== context.pendingMoveToken) return false;
    if (JSON.stringify(value.rootMove.override) !== JSON.stringify(context))
      rootMoveConflict("VIDEO_ROOT_BATCH_CONTEXT_CHANGED");
    return true;
  });
  if (
    selected.length !== context.fileAssetIds.length ||
    new Set(selected.map((row) => row.file_asset_id)).size !== selected.length ||
    selected.some((row) => !context.fileAssetIds.includes(row.file_asset_id))
  )
    rootMoveConflict("VIDEO_ROOT_BATCH_INCOMPLETE");
  return selected;
}

export async function assertRootOverrideCurrent(
  db: Db,
  resourceRef: string,
  context: RootOverrideMoveEvidence,
  allowUnstarted = false
): Promise<void> {
  const domain = rootMoveDomain(resourceRef)!;
  const id = resourceRef.slice(domain.length + 1);
  const row = (await readVideoRootOverrides(db, { domain, id })).find(
    (entry) => entry.slot_key === context.slotKey
  );
  if (
    allowUnstarted &&
    (row?.revision ?? 0) === context.expectedRevision &&
    !row?.pending_move_token &&
    (row?.root_folder_id ?? null) === context.previousRootFolderId
  )
    return;
  if (
    !row ||
    row.pending_move_token !== context.pendingMoveToken ||
    row.revision !== context.expectedRevision + 1 ||
    row.root_folder_id !== context.rootFolderId ||
    row.previous_root_folder_id !== context.previousRootFolderId
  )
    rootMoveConflict("VIDEO_ROOT_OVERRIDE_CONFLICT");
  const item = await db
    .selectFrom(domain === "movie" ? "movies" : "series")
    .select("representation_profile_id")
    .where("identity_id", "=", id)
    .executeTakeFirst();
  const profiles = new RepresentationProfileRepository(db);
  const profile = item
    ? item.representation_profile_id !== null
      ? await profiles.get(item.representation_profile_id)
      : await profiles.defaultFor(domain)
    : null;
  const placement =
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "representation.placement")
        .executeTakeFirst()
    )?.value === "merged"
      ? "merged"
      : "split";
  if (
    profile?.id !== context.profileId ||
    profile.updatedAt !== context.profileRevision ||
    placement !== context.placement
  )
    rootMoveConflict("VIDEO_ROOT_CONFIGURATION_CHANGED");
}

export const ROOT_MOVE_WARNINGS = {
  unbound: "Bind this file to a representation before moving it to another root folder.",
  otherSlotRoot:
    "The representation profile chooses a different root folder for this file's slot; change the profile to move it there.",
  otherOverrideSlot: "This representation slot is not selected for this item root change.",
  nested:
    "The target root folder is nested with this file's current root folder; nested moves are refused.",
} as const;

export function rootMoveRowSelected(row: { warnings: readonly string[] }): boolean {
  return (
    !row.warnings.includes(ROOT_MOVE_WARNINGS.otherSlotRoot) &&
    !row.warnings.includes(ROOT_MOVE_WARNINGS.otherOverrideSlot)
  );
}

export function rootMoveConflict(message: ConstructorParameters<typeof AppError>[1]): never {
  if (typeof message === "string" && /^VIDEO_ROOT_[A-Z_]+$/.test(message)) throw new VideoRootPolicyRefusal(message);
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

export function rootMoveDomain(resourceRef: string): RootMoveDomain | null {
  const [kind, id, extra] = resourceRef.split(":");
  if (!id || extra !== undefined) return null;
  return kind === "movie" || kind === "series" ? kind : null;
}

const registeredDomains: Record<RootMoveDomain, string[]> = {
  movie: ["movie"],
  series: ["series", "episode"],
};

/** Writable registered library roots that may receive a root move for this domain. */
export function rootMoveRegisteredRoots(
  roots: readonly RegisteredRoot[],
  domain: RootMoveDomain,
  requireWritable = true
): RegisteredRoot[] {
  return roots.filter(
    (root) =>
      root.kind === "library" &&
      (!requireWritable || root.writable) &&
      root.id !== ADULT_ROOT_ID &&
      root.domain !== undefined &&
      registeredDomains[domain].includes(root.domain)
  );
}

/**
 * Cross-device relocation requires descriptor-bound creation, placement and source retirement.
 */
export function assertRootMoveExecutionSupported(plan: Pick<ImportPlan, "files">): void {
  if (
    plan.files.some(
      (file) => file.strategy !== "move" || (isCopiedMove(file) && process.platform !== "linux")
    )
  )
    rootMoveConflict(applicationMessage("apiMessage.root_moves_require_the_move_03b1d1ef36"));
}

export async function assertRootMoveFilesystemsSupported(
  plan: Pick<ImportPlan, "files">
): Promise<void> {
  const refusal = await reviewedRelocationSupport(plan.files.filter(isCopiedMove));
  if (refusal)
    rootMoveConflict(
      applicationMessage("apiMessage.cross_device_root_moves_require_8d2a6e495d", {
        apiValue0: `${refusal}`,
      })
    );
}

/** True when two existing-or-missing paths nest (one inside the other) but are not the same. */
export async function rootsNest(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([realPathAllowingMissing(left), realPathAllowingMissing(right)]);
  return a !== b && (isWithin(a, b) || isWithin(b, a));
}

/**
 * Resolve a root folder as a move target. It must be a `root_folders` row of the item's domain,
 * an existing directory, and contained (real-path) in a writable registered library root of that
 * domain. An adult root, a read-only root or a root of another domain is refused.
 */
export async function resolveRootMoveTarget(
  db: Db,
  roots: readonly RegisteredRoot[],
  domain: RootMoveDomain,
  rootFolderId: string,
  options: { metadataOnly?: true } = {}
): Promise<RootMoveTarget> {
  const row = await db
    .selectFrom("root_folders")
    .selectAll()
    .where("id", "=", rootFolderId)
    .executeTakeFirst();
  if (!row)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.root_folder_was_not_found_56a72b5251"),
      404
    );
  if (row.domain !== domain)
    rootMoveConflict(applicationMessage("apiMessage.the_target_root_folder_belongs_b64ceac591"));
  const real = await realPathAllowingMissing(row.path);
  for (const root of roots)
    if (root.id === ADULT_ROOT_ID || root.domain === "adult") {
      const adult = await realPathAllowingMissing(root.path);
      if (isWithin(adult, real) || isWithin(real, adult))
        rootMoveConflict(applicationMessage("apiMessage.the_adult_library_root_cannot_4382ca23dc"));
    }
  const eligible = rootMoveRegisteredRoots(roots, domain, !options.metadataOnly);
  let registered: RegisteredRoot;
  try {
    registered = (await containPath(row.path, eligible)).root;
  } catch {
    rootMoveConflict(applicationMessage("apiMessage.the_target_root_folder_is_92738a5c03"));
  }
  try {
    if (!(await stat(row.path)).isDirectory()) throw new Error("not a directory");
  } catch {
    rootMoveConflict(applicationMessage("apiMessage.the_target_root_folder_is_ab940b6a02"));
  }
  return {
    id: row.id,
    label: row.label,
    path: row.path,
    domain,
    registeredRootId: registered.id,
  };
}

/** Re-prove at admission and execution that the reviewed target root is unchanged. */
export async function assertRootMoveTargetCurrent(
  db: Db,
  roots: readonly RegisteredRoot[],
  resourceRef: string,
  evidence: RootMoveEvidence
): Promise<void> {
  const domain = rootMoveDomain(resourceRef);
  if (!domain)
    rootMoveConflict(applicationMessage("apiMessage.root_moves_apply_only_to_f710333fbf"));
  const current = await resolveRootMoveTarget(db, roots, domain, evidence.targetRootFolderId).catch(
    () => null
  );
  if (
    !current ||
    current.path !== evidence.targetRootPath ||
    current.registeredRootId !== evidence.registeredRootId
  )
    rootMoveConflict(applicationMessage("apiMessage.the_target_root_folder_changed_6e4d77ec7b"));
}

const OUTSTANDING = ["planned", "executing", "metadata_pending", "needs_review"] as const;

/** An outstanding (not completed or cancelled) rename plan of this item, of any kind. */
export async function outstandingRenamePlan(db: Db, resourceRef: string): Promise<boolean> {
  return Boolean(
    await db
      .selectFrom("rename_operations")
      .select("plan_id")
      .where("resource_ref", "=", resourceRef)
      .where("status", "in", [...OUTSTANDING])
      .limit(1)
      .executeTakeFirst()
  );
}

/** An outstanding root-move plan of this item. */
export async function outstandingRootMovePlan(db: Db, resourceRef: string): Promise<boolean> {
  const rows = await db
    .selectFrom("rename_operations")
    .select("payload")
    .where("resource_ref", "=", resourceRef)
    .where("status", "in", [...OUTSTANDING])
    .limit(250)
    .execute();
  return rows.some((row) => {
    try {
      return Boolean((JSON.parse(row.payload) as { rootMove?: unknown }).rootMove);
    } catch {
      return true;
    }
  });
}

/**
 * Where a completed root move landed each file whose representation root has not followed yet
 * (a sibling plan is still pending or was cancelled). Only the file's latest completed plan counts,
 * and only while its target root folder is unchanged and still contains the file.
 */
export async function rootMoveLandingRoots(
  db: Db,
  files: readonly { id: string; path: string }[]
): Promise<Map<string, string>> {
  const landed = new Map<string, string>();
  if (!files.length) return landed;
  const rows = await db
    .selectFrom("rename_operations")
    .select(["file_asset_id", "payload"])
    .where(
      "file_asset_id",
      "in",
      files.map((file) => file.id)
    )
    .where("status", "=", "completed")
    .orderBy("updated_at", "desc")
    .orderBy("plan_id", "desc")
    .limit(2500)
    .execute();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.file_asset_id)) continue;
    seen.add(row.file_asset_id);
    let move: RootMoveEvidence | undefined;
    try {
      move = (JSON.parse(row.payload) as { rootMove?: RootMoveEvidence }).rootMove;
    } catch {
      continue;
    }
    if (!move) continue;
    const file = files.find((candidate) => candidate.id === row.file_asset_id);
    const root = await db
      .selectFrom("root_folders")
      .select(["id", "path"])
      .where("id", "=", move.targetRootFolderId)
      .executeTakeFirst();
    if (
      file &&
      root &&
      root.path === move.targetRootPath &&
      isWithin(path.resolve(root.path), path.resolve(file.path))
    )
      landed.set(file.id, root.id);
  }
  return landed;
}
