import { integrityFindingDetailMessage } from "./integrityPresentation.js";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Outbox } from "@mediarr/jobs";
import { caseFoldKey } from "@mediarr/naming";
import { containPath, isWithin, type RegisteredRoot } from "@mediarr/workbench";
import { isAdultFile, isAdultRootId } from "./adultScope.js";
import { assertIntegrityRepairActive } from "./integrityRepairAuthority.js";
import {
  readCorruptionRepair,
  recycleReviewedCorruptFile,
  type CorruptionRepairRuntime,
} from "./corruptionRepair.js";
import {
  MEDIA_SERVER_REFRESH_OP,
  enqueueMediaServerRefresh,
  reviewMediaServerRefresh,
} from "./mediaServerRefreshRepair.js";
import type { AttentionInbox } from "./operations.js";
import {
  RepairStepBlockedError,
  RepairStepRefusedError,
  evidenceDigest,
  type IntegrityRepairClass,
  type IntegrityRepairExecutor,
  type RepairFindingView,
  type RepairStepCheck,
} from "./integrityRepairExecutor.js";

/**
 * The registered Library Integrity finding classes (master TODO 340). Each class is a thin binding of
 * the generic executor contract onto an EXISTING evidence reader and effect path:
 *
 *  - `corruption.recycle` (migrated): fresh full-decode corruption evidence → recycle exactly that file
 *    through the guarded command boundary, monitoring kept. Same evidence/effect functions as the
 *    legacy `/library/integrity/corruption/:assetId/repair` endpoint.
 *  - `media-server.not-listed` (migrated): files the media server does not list → a targeted rescan
 *    through the durable `mediaserver.refresh` outbox. Same functions as the legacy drift refresh.
 *  - `case-fold-collision.review` (new): two library paths that differ only by letter case → one
 *    durable review item in the Attention inbox. Which name is canonical is ambiguous, so the only safe
 *    repair is review work; nothing is renamed, moved or deleted.
 */

export interface IntegrityRepairClassDeps {
  corruption: CorruptionRepairRuntime;
  roots: () => RegisteredRoot[];
  outbox: Pick<Outbox, "enqueue">;
  attention: Pick<AttentionInbox, "raise">;
  secretBox?: SecretBox;
}

const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const refusedFrom = (error: unknown, fallback: string): RepairStepCheck => ({
  state: "refused",
  reason: error instanceof AppError ? error.message : fallback,
});

// ---- corruption.recycle (migrated) ----------------------------------------------------------------

const corruptionTarget = z.object({ assetId: z.string().uuid() }).strict();
type CorruptionTarget = z.infer<typeof corruptionTarget>;

export function corruptionRecycleClass(
  deps: IntegrityRepairClassDeps
): IntegrityRepairClass<CorruptionTarget> {
  const evidence = (db: Db, assetId: string, actorUserId: string | null) =>
    readCorruptionRepair(db, deps.corruption, assetId, actorUserId ?? "");
  return {
    id: "corruption.recycle",
    label: "Corrupt file",
    description:
      "A file with fresh full-decode corruption evidence is recycled on its own; its Movie or episode stays monitored so the Hunt re-acquires it.",
    effect: "recycle",
    targetSchema: corruptionTarget,
    isAdult: (target, db) => isAdultFile(db, target.assetId),
    async plan(target, { db, actorUserId }) {
      const { review } = await evidence(db, target.assetId, actorUserId);
      const owner = review.owner.episode
        ? `${review.owner.title} S${String(review.owner.episode.seasonNumber).padStart(2, "0")}E${String(review.owner.episode.episodeNumber).padStart(2, "0")}`
        : `${review.owner.title}${review.owner.year ? ` (${review.owner.year})` : ""}`;
      return {
        revision: review.revision,
        resourceRef: `${review.owner.kind}:${review.owner.identityId}`,
        title: `Recycle corrupt file of ${owner}`,
        summary: {
          owner,
          file: review.file,
          recycleRetentionDays: review.recycleRetentionDays,
          filesPlanOnly: review.runtime.filesPlanOnly,
        },
        mutationOp: `${review.owner.kind}.delete`,
        blockedReason: review.runtime.filesPlanOnly
          ? "Safe Mode: this repair would be planned only; nothing would be recycled"
          : null,
        steps: [
          {
            kind: "recycle-corrupt-file",
            description: `Recycle ${review.file.relativePath} (recoverable for ${review.recycleRetentionDays} days); ${owner} stays monitored for re-acquisition`,
            params: { assetId: target.assetId },
            preconditions: {
              revision: review.revision,
              relativePath: review.file.relativePath,
              sizeBytes: review.file.sizeBytes,
              owner: review.owner.kind,
              freshFullDecodeCorruption: true,
              singleOwner: true,
            },
          },
        ],
      };
    },
    async check({ db, target, step, actorUserId, correlationId }) {
      // Attributed by the deletion journal: the recycle runs under this plan's correlation id, so a
      // completed journal recycle of this exact asset under that correlation is this step's effect
      // (crash after the recycle, before the step was recorded). An unfinished journal for it is
      // left to the recycle bin's own interrupted-recycle recovery and refuses here.
      const journal = await db
        .selectFrom("file_operations as op")
        .innerJoin("import_plans as plan", "plan.id", "op.plan_id")
        .select(["op.state"])
        .where("plan.correlation_id", "=", correlationId)
        .where("op.kind", "=", "recycle")
        .where("op.expected", "like", `%"fileAssetId":"${target.assetId}"%`)
        .execute();
      if (journal.some((row) => row.state === "done"))
        return { state: "already_done", result: { status: "removed", filesRecycled: 1 } };
      if (journal.some((row) => row.state === "in_progress" || row.state === "needs_review"))
        return {
          state: "refused",
          reason: "An earlier recycle of this file did not finish; review it in the recycle bin",
        };
      try {
        const { review } = await evidence(db, target.assetId, actorUserId);
        if (review.revision !== step.preconditions.revision)
          return {
            state: "refused",
            reason: "The file or its evidence changed; review the repair again",
          };
        // Observe / Safe Mode: not now, but not refused — the step resumes once the mode allows it.
        if (!review.runtime.canMutate || review.runtime.filesPlanOnly)
          return {
            state: "blocked",
            reason: review.runtime.reason ?? "Library changes are disabled",
          };
        return { state: "ready" };
      } catch (error) {
        return refusedFrom(error, "The corruption evidence could not be re-verified");
      }
    },
    async execute(ctx) {
      const { db, target, step, actorUserId, correlationId } = ctx;
      const { review, evidenceSource } = await evidence(db, target.assetId, actorUserId);
      if (review.revision !== step.preconditions.revision)
        throw new RepairStepRefusedError(
          "The file or its evidence changed; review the repair again"
        );
      const result = await recycleReviewedCorruptFile(
        deps.corruption,
        review,
        evidenceSource,
        correlationId,
        async (connection) => assertIntegrityRepairActive(ctx, connection, await isAdultFile(connection, target.assetId))
      );
      if (result.status === "plan_only")
        throw new RepairStepBlockedError(
          "Safe Mode: the repair was planned only; nothing was recycled"
        );
      if (result.status !== "removed")
        throw new RepairStepRefusedError(
          "The file changed, is shared or could not be recycled safely; review it again"
        );
      return {
        status: result.status,
        filesRecycled: result.filesRecycled,
        filesStillOnDisk: result.stillOnDisk.length,
      };
    },
  };
}

// ---- media-server.not-listed (migrated) ------------------------------------------------------------

const mediaServerTarget = z
  .object({
    integrationId: z.string().min(1).max(200),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(50),
  })
  .strict();
type MediaServerTarget = z.infer<typeof mediaServerTarget>;

const adultRootPathsOf = (deps: IntegrityRepairClassDeps) =>
  deps
    .roots()
    .filter((root) => isAdultRootId(root.id))
    .map((root) => root.path);

export function mediaServerNotListedClass(
  deps: IntegrityRepairClassDeps,
  db: Db
): IntegrityRepairClass<MediaServerTarget> {
  const revisionOf = (evidence: Awaited<ReturnType<typeof reviewMediaServerRefresh>>) =>
    evidenceDigest({ integration: evidence.integration, assets: evidence.assets, mapped: false });
  const dedupeKey = (planId: string, ordinal: number) => `integrity-repair:${planId}:${ordinal}`;
  const adultRootPaths = () => adultRootPathsOf(deps);
  return {
    id: "media-server.not-listed",
    label: "Not listed by the media server",
    description:
      "Present library files a Plex, Jellyfin or Emby server does not list are queued for a targeted rescan through the durable media-server refresh outbox.",
    effect: "external-refresh",
    targetSchema: mediaServerTarget,
    // Out of scope, an adult path must answer exactly like a path that is not present (409).
    concealsOutOfScopeAdult: true,
    async isAdult(target) {
      const adultRoots = deps.roots().filter((root) => isAdultRootId(root.id));
      if (
        target.paths.some((p) =>
          adultRoots.some((root) => isWithin(path.resolve(root.path), path.resolve(p)))
        )
      )
        return true;
      const assets = await db
        .selectFrom("file_assets")
        .select("id")
        .where("path", "in", [...new Set(target.paths)])
        .execute();
      for (const asset of assets) if (await isAdultFile(db, asset.id)) return true;
      return false;
    },
    async plan(target, ctx) {
      const evidence = await reviewMediaServerRefresh(
        ctx.db,
        deps.secretBox,
        target.integrationId,
        target.paths,
        ctx.scope.adult ? {} : { hideAdult: { adultRoots: adultRootPaths() } }
      );
      const revision = revisionOf(evidence);
      return {
        revision,
        resourceRef: null,
        title: `Rescan ${evidence.paths.length} file${evidence.paths.length === 1 ? "" : "s"} on ${evidence.integration.name}`,
        summary: {
          integration: { name: evidence.integration.name, kind: evidence.integration.kind },
          fileCount: evidence.paths.length,
        },
        mutationOp: MEDIA_SERVER_REFRESH_OP,
        steps: [
          {
            kind: "queue-media-server-rescan",
            description: `Ask ${evidence.integration.name} (${evidence.integration.kind}) to rescan ${evidence.paths.length} present library file${evidence.paths.length === 1 ? "" : "s"} through the durable refresh outbox`,
            params: { integrationId: evidence.integration.id, paths: evidence.paths },
            preconditions: {
              revision,
              integration: evidence.integration.name,
              fileCount: evidence.paths.length,
              filesPresent: true,
              serverSeesMediarrPaths: true,
            },
          },
        ],
      };
    },
    async check({ db: reader, planId, step, target }) {
      const queued = await reader
        .selectFrom("outbox")
        .select("id")
        .where("kind", "=", "mediaserver.refresh")
        .where("dedupe_key", "=", dedupeKey(planId, step.ordinal))
        .executeTakeFirst();
      if (queued) return { state: "already_done", result: { outboxId: queued.id } };
      try {
        const evidence = await reviewMediaServerRefresh(
          reader,
          deps.secretBox,
          target.integrationId,
          target.paths
        );
        return revisionOf(evidence) === step.preconditions.revision
          ? { state: "ready" }
          : {
              state: "refused",
              reason: "The files or the media server changed; run the drift check again",
            };
      } catch (error) {
        return refusedFrom(error, "The media-server evidence could not be re-verified");
      }
    },
    async execute({ planId, step }) {
      const params = step.params as { integrationId: string; paths: string[] };
      const outboxId = await enqueueMediaServerRefresh(
        deps.outbox,
        params.integrationId,
        params.paths,
        dedupeKey(planId, step.ordinal)
      );
      return { outboxId, queued: params.paths.length };
    },
  };
}

// ---- case-fold-collision.review (new) --------------------------------------------------------------

const collisionTarget = z.object({ collisionId: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
type CollisionTarget = z.infer<typeof collisionTarget>;
const collisionId = (a: string, b: string) =>
  createHash("sha256").update(`${a}\u0000${b}`).digest("hex");
export const CASE_FOLD_REVIEW_OP = "integrity.case-fold.review-item";

async function storedCollisions(db: Db): Promise<{ a: string; b: string }[]> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "integrity.lastReport")
    .executeTakeFirst();
  if (!row) return [];
  try {
    const report = JSON.parse(row.value) as { caseFoldCollisions?: unknown };
    return Array.isArray(report.caseFoldCollisions)
      ? report.caseFoldCollisions.filter(
          (entry): entry is { a: string; b: string } =>
            Boolean(entry) &&
            typeof (entry as { a?: unknown }).a === "string" &&
            typeof (entry as { b?: unknown }).b === "string"
        )
      : [];
  } catch {
    return [];
  }
}

export function caseFoldCollisionReviewClass(
  deps: IntegrityRepairClassDeps
): IntegrityRepairClass<CollisionTarget> {
  // The public report never contains the adult root; the adult root is excluded here as well.
  const libraryRoots = () =>
    deps.roots().filter((root) => root.kind === "library" && !isAdultRootId(root.id));
  const relative = (value: string) => {
    const owner = libraryRoots()
      .filter((root) => isWithin(path.resolve(root.path), path.resolve(value)))
      .sort((x, y) => y.path.length - x.path.length)[0];
    if (!owner) return null;
    return {
      rootId: owner.id,
      domain: owner.domain ?? null,
      relativePath: path
        .relative(path.resolve(owner.path), path.resolve(value))
        .split(path.sep)
        .join("/"),
    };
  };
  const identity = async (value: string) => {
    try {
      const stat = await lstat(value, { bigint: true });
      return {
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
        size: stat.size.toString(),
        mtimeNs: stat.mtimeNs.toString(),
        dir: stat.isDirectory(),
      };
    } catch {
      return null;
    }
  };
  /** Read-only current evidence for one stored collision. */
  const evidence = async (db: Db, id: string) => {
    const collision = (await storedCollisions(db)).find(
      (entry) => collisionId(entry.a, entry.b) === id
    );
    if (!collision)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.this_collision_is_not_in_74f4a851fc"),
        404
      );
    for (const value of [collision.a, collision.b]) {
      try {
        await containPath(value, libraryRoots());
      } catch {
        throw conflict(applicationMessage("apiMessage.a_colliding_path_is_not_f2b1f7dba6"));
      }
    }
    const a = relative(collision.a);
    const b = relative(collision.b);
    if (!a || !b) throw conflict(applicationMessage("apiMessage.a_colliding_path_is_not_f2b1f7dba6"));
    if (collision.a === collision.b || caseFoldKey(collision.a) !== caseFoldKey(collision.b))
      throw conflict(applicationMessage("apiMessage.the_paths_no_longer_differ_df6e7e5dd9"));
    const [ia, ib] = await Promise.all([identity(collision.a), identity(collision.b)]);
    if (!ia || !ib)
      throw conflict(applicationMessage("apiMessage.a_colliding_path_is_no_fe4ce40636"));
    if (ia.dev === ib.dev && ia.ino === ib.ino)
      throw conflict(applicationMessage("apiMessage.both_names_resolve_to_the_5d365bc4ca"));
    return { collision, a, b, revision: evidenceDigest({ collision, ia, ib }) };
  };
  const fingerprint = (id: string) => `integrity.case-fold:${id}`;
  return {
    id: "case-fold-collision.review",
    label: "Case-fold collision",
    description:
      "Two library paths that differ only by letter case break on case-insensitive filesystems and SMB clients. Which name is right is ambiguous, so the repair opens one durable review item; nothing is renamed or deleted.",
    effect: "review-item",
    targetSchema: collisionTarget,
    isAdult: async () => false,
    async findings(_scope, db): Promise<RepairFindingView[]> {
      return (await storedCollisions(db)).slice(0, 100).flatMap((entry) => {
        const a = relative(entry.a);
        const b = relative(entry.b);
        if (!a || !b) return [];
        const detailMessage = integrityFindingDetailMessage(a.domain ?? null);
        return [
          {
            target: { collisionId: collisionId(entry.a, entry.b) },
            title: `${a.relativePath} ↔ ${b.relativePath}`,
            detail: a.domain ? `${a.domain} library` : "library",
            ...(detailMessage ? { detailMessage } : {}),
          },
        ];
      });
    },
    async plan(target, { db }) {
      const current = await evidence(db, target.collisionId);
      return {
        revision: current.revision,
        resourceRef: null,
        title: `Review case-fold collision ${current.a.relativePath} ↔ ${current.b.relativePath}`,
        summary: {
          rootId: current.a.rootId,
          domain: current.a.domain,
          paths: [current.a.relativePath, current.b.relativePath],
        },
        mutationOp: CASE_FOLD_REVIEW_OP,
        steps: [
          {
            kind: "open-review-item",
            description: `Open one Attention review item for ${current.a.relativePath} and ${current.b.relativePath}; no file is renamed, moved or deleted`,
            params: { collisionId: target.collisionId },
            preconditions: {
              revision: current.revision,
              bothPresent: true,
              distinctFiles: true,
              differOnlyByCase: true,
              insideLibraryRoot: current.a.rootId,
            },
          },
        ],
      };
    },
    async check({ db, target, step }) {
      const open = await db
        .selectFrom("attention_incidents")
        .select("id")
        .where("fingerprint", "=", fingerprint(target.collisionId))
        // A snoozed review item is still the operator's open work: never raise a duplicate.
        .where("state", "in", ["open", "snoozed"])
        .executeTakeFirst();
      if (open) return { state: "already_done", result: { incidentId: open.id } };
      try {
        const current = await evidence(db, target.collisionId);
        return current.revision === step.preconditions.revision
          ? { state: "ready" }
          : { state: "refused", reason: "A colliding file changed; run the integrity scan again" };
      } catch (error) {
        return refusedFrom(error, "The collision could not be re-verified");
      }
    },
    async execute({ db, target, correlationId }) {
      const current = await evidence(db, target.collisionId);
      const incidentId = await deps.attention.raise({
        fingerprint: fingerprint(target.collisionId),
        kind: "integrity-case-fold-collision",
        severity: "warning",
        title: "Two library paths differ only by letter case",
        detail: `${current.a.relativePath} and ${current.b.relativePath}`,
        source: "integrity",
        correlationId,
        affected: {
          rootId: current.a.rootId,
          domain: current.a.domain,
          paths: [current.a.relativePath, current.b.relativePath],
        },
        actions: [
          "Open the Workbench",
          "Rename one of the paths outside Mediarr, then run the integrity scan",
        ],
        explanation: {
          what: "Two files or folders in the library have names that differ only by upper/lower case.",
          why: "Case-insensitive filesystems, SMB/Windows clients and some media servers treat them as the same name.",
          impact:
            "One of the two may be hidden, overwritten by a copy or matched to the wrong item on such clients.",
          dataSafety: "Nothing was renamed, moved or deleted; both paths are unchanged.",
          attempted:
            "Mediarr verified that both paths exist, are distinct files and sit inside a registered library root.",
          recommended:
            "Decide which name is right, rename or merge the other through the Workbench or on the server, then rescan.",
        },
      });
      return { incidentId };
    },
  };
}

/** Register every built-in finding class on the executor. */
export function registerIntegrityRepairClasses(
  executor: IntegrityRepairExecutor,
  db: Db,
  deps: IntegrityRepairClassDeps
): void {
  executor.register(corruptionRecycleClass(deps));
  executor.register(mediaServerNotListedClass(deps, db));
  executor.register(caseFoldCollisionReviewClass(deps));
}
