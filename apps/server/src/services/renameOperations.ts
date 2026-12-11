import { applicationMessage } from "@mediarr/contracts/api-messages";
import { recordRenameConfigurationContext } from "./configRestorePoints.js";
import { randomUUID } from "node:crypto";
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { caseFoldKey } from "@mediarr/naming";
import {
  AppError,
  ErrorCode,
  musicRenditionOrganizationTargetSchema,
  type MusicRenditionOrganizationTarget,
} from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  LibraryMetadataError,
  withRepresentationWrite,
  withLibraryMetadataWrite,
  withMusicEditionWrite,
  withMusicFileWrite,
  withMusicRepresentationFileWrite,
  hasMusicRepresentationFileWriteAdmission,
  withRepresentationWrite as withVideoRootWrite,
  readVideoRootOverrides,
  settleVideoRootOverride,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { JobDeferredError, registerPrivacyCorrelation, type JobContext } from "@mediarr/jobs";
import {
  ImportExecutor,
  isCopiedMove,
  OwnershipGraph,
  isWithin,
  sourceContentSnapshot,
  statIdentity,
  caseFoldSibling,
  lstatSourceIdentity,
  planRenameCompanions,
  verifyTargetContainment,
  type ExecutorOptions,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import type { MusicOrganizationReviewContext } from "./renamePreview.js";
import {
  assertMusicRenameDirectory,
  musicRenameEditionId,
  readMusicRenameFile,
  readMusicRenditionRenameBindings,
  assertMusicRenditionOrganizationWritable,
} from "./musicRename.js";
import {
  assertMusicRenameStatus,
  boundedMusicRenameText,
  boundedMusicRenameEnum,
  MUSIC_RENAME_STATES,
  MUSIC_JOURNAL_STATES,
  MUSIC_RENAME_PAYLOAD_LIMIT,
  parseMusicRenameEvidence,
  readMusicRenameJournal,
  parseStoredMusicBindings,
  renditionRenameTarget,
} from "./musicRenameEvidence.js";
import {
  RenameEvidenceService,
  assertRenameTorrentOwnership,
  renameBindings,
  renameOwnershipBindings,
  renameConflict,
  type RenameEvidence,
} from "./renameEvidence.js";
import { isAdultRenameRef } from "./adultRename.js";
import { ADULT_ROOT_ID, adultEnabled } from "./adultScope.js";
import {
  isPeriodicalArchiveRef,
  parsePeriodicalArchiveWitness,
  assertPeriodicalArchiveTarget,
  recordPeriodicalArchive,
  assertPeriodicalArchivePolicy,
  assertPeriodicalArchiveSource,
} from "./periodicalArchive.js";
import {
  assertRootMoveTargetCurrent,
  outstandingRootMovePlan,
  rootMoveConflict,
  rootMoveDomain,
  assertRootOverrideCurrent,
  rootOverrideBatch,
  type RootOverrideAction,
} from "./rootMove.js";

type RenameRuntime = Pick<
  Runtime,
  "libraryRoots" | "workbench" | "effectBroker" | "authorizeDatabaseMutation"
>;
type RenameJobContext = Pick<JobContext, "signal" | "assertActive"> &
  Partial<Pick<JobContext, "jobId">>;

const organizesFolders = (evidence: RenameEvidence) =>
  evidence.resourceRef.startsWith("album:") &&
  parseStoredMusicBindings(evidence.bindings).organization !== undefined;
const actorBoundRename = (evidence: RenameEvidence) =>
  evidence.resourceRef.startsWith("album:") || Boolean(evidence.periodicalArchive);
const reviewedRelocation = (evidence: RenameEvidence) =>
  Boolean(evidence.rootMove || evidence.periodicalArchive);

const operationStatus = () =>
  sql<string>`case when substr(resource_ref, 1, 6) = 'album:' then ${boundedMusicRenameEnum("status", MUSIC_RENAME_STATES)} else status end`.as(
    "status"
  );

export class RenameOperationsService {
  readonly evidence: RenameEvidenceService;

  constructor(
    private readonly db: Db,
    private readonly runtime: RenameRuntime,
    private readonly testOptions: Pick<ExecutorOptions, "failpoint" | "beforeMoveRename"> & {
      afterJournal?: () => Promise<void>;
    } = {}
  ) {
    this.evidence = new RenameEvidenceService(db, runtime, () => runtime.workbench.roots());
  }

  async list(resourceRef: string) {
    const query = this.db
      .selectFrom("rename_operations")
      .select([
        "plan_id as planId",
        "file_asset_id as fileAssetId",
        operationStatus(),
        boundedMusicRenameText(this.db, "error", 2000).as("error"),
        "created_at as createdAt",
        "updated_at as updatedAt",
        sql<string>`case when substr(resource_ref, 1, 6) = 'album:' then coalesce(${boundedMusicRenameText(this.db, "payload", MUSIC_RENAME_PAYLOAD_LIMIT)}, '{}') else payload end`.as(
          "payload"
        ),
      ])
      .where("resource_ref", "=", resourceRef)
      .orderBy("created_at", "desc")
      .orderBy("plan_id", "desc")
      .limit(100);
    type Row = Omit<Awaited<ReturnType<typeof query.execute>>[number], "payload">;
    const operations: (Row & {
      files: Pick<
        RenameEvidence["files"][number],
        "sourcePath" | "targetPath" | "sha256" | "sizeBytes"
      >[];
    })[] = [];
    let cursor: { createdAt: string; planId: string } | null = null;
    // Apply the public limit after strategy dispatch, without retaining unbounded private rows.
    while (operations.length < 100) {
      const page: typeof query = cursor
        ? query.where((eb) =>
            eb.or([
              eb("created_at", "<", cursor!.createdAt),
              eb.and([
                eb("created_at", "=", cursor!.createdAt),
                eb("plan_id", "<", cursor!.planId),
              ]),
            ])
          )
        : query;
      const rows: Awaited<ReturnType<typeof query.execute>> = await page.execute();
      for (const { payload, ...row } of rows) {
        if (resourceRef.startsWith("album:")) assertMusicRenameStatus(row.status);
        const evidence = resourceRef.startsWith("album:")
          ? parseMusicRenameEvidence(payload)
          : (JSON.parse(payload) as RenameEvidence);
        if (
          resourceRef.startsWith("album:") &&
          (evidence.plan.id !== row.planId ||
            evidence.fileAsset.id !== row.fileAssetId ||
            evidence.resourceRef !== resourceRef)
        )
          renameConflict(
            applicationMessage("apiMessage.stored_music_rename_operation_does_bc09937a23")
          );
        if (renditionRenameTarget(evidence)) continue;
        operations.push({
          ...row,
          files: evidence.files.map(({ sourcePath, targetPath, sha256, sizeBytes }) => ({
            sourcePath,
            targetPath,
            sha256,
            sizeBytes,
          })),
          ...(evidence.rootMove
            ? {
                rootMove: {
                  targetRootFolderId: evidence.rootMove.targetRootFolderId,
                  targetRootPath: evidence.rootMove.targetRootPath,
                },
              }
            : {}),
        });
        if (operations.length === 100) break;
      }
      if (rows.length < 100) break;
      const last = rows[rows.length - 1]!;
      cursor = { createdAt: last.createdAt, planId: last.planId };
    }
    return { operations };
  }

  /** Private history; scoped routes project relative paths and public errors. */
  async listRendition(rawTarget: MusicRenditionOrganizationTarget) {
    const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
    const rows = await this.db
      .selectFrom("rename_operations")
      .select([
        "plan_id as planId",
        "file_asset_id as fileAssetId",
        operationStatus(),
        "created_at as createdAt",
        "updated_at as updatedAt",
        boundedMusicRenameText(this.db, "payload", MUSIC_RENAME_PAYLOAD_LIMIT).as("payload"),
      ])
      .where("resource_ref", "=", `album:${target.albumIdentityId}`)
      .where("file_asset_id", "=", target.fileAssetId)
      .orderBy("created_at", "desc")
      .limit(100)
      .execute();
    return {
      operations: rows.flatMap(({ payload, ...row }) => {
        assertMusicRenameStatus(row.status);
        if (!payload)
          renameConflict(
            applicationMessage("apiMessage.stored_rendition_history_requires_review_dff2d62cbb")
          );
        const evidence = parseMusicRenameEvidence(payload);
        if (
          evidence.plan.id !== row.planId ||
          evidence.fileAsset.id !== row.fileAssetId ||
          evidence.resourceRef !== `album:${target.albumIdentityId}`
        )
          renameConflict(
            applicationMessage("apiMessage.stored_rendition_history_changed_d14b8cf3b0")
          );
        const stored = renditionRenameTarget(evidence);
        if (!stored || JSON.stringify(stored) !== JSON.stringify(target)) return [];
        return [
          {
            ...row,
            error:
              row.status === "needs_review" ? "The organization journal requires review." : null,
            rootPath: parseStoredMusicBindings(evidence.bindings).root.path,
            files: evidence.files.map(({ sourcePath, targetPath, sha256, sizeBytes }) => ({
              sourcePath,
              targetPath,
              sha256,
              sizeBytes,
            })),
          },
        ];
      }),
    };
  }

  async resource(planId: string): Promise<string> {
    return (await this.load(planId)).operation.resource_ref;
  }

  async cancel(
    planId: string,
    actorId?: string,
    expectedTarget?: MusicRenditionOrganizationTarget
  ) {
    await this.authorize();
    const { operation, evidence } = await this.load(planId);
    const rendition = renditionRenameTarget(evidence);
    if (
      expectedTarget &&
      JSON.stringify(rendition) !==
        JSON.stringify(musicRenditionOrganizationTargetSchema.parse(expectedTarget))
    )
      renameConflict(
        applicationMessage("apiMessage.rendition_cancellation_scope_changed_3219ba9006")
      );
    if (actorBoundRename(evidence))
      await this.musicAuthority(this.db, actorId ?? operation.actor_id, false);
    if (operation.status === "cancelled") {
      await this.finishRootCancellation(evidence);
      return { planId, status: "cancelled" };
    }
    if (!["planned", "needs_review"].includes(operation.status))
      renameConflict(applicationMessage("apiMessage.an_active_or_physically_completed_0baa1a9c41"));
    for (const file of evidence.files) {
      const source = await sourceContentSnapshot(file.sourcePath);
      if (
        source.identity.deviceId !== file.deviceId ||
        source.identity.inode !== file.inode ||
        source.sha256 !== file.sha256
      )
        renameConflict(applicationMessage("apiMessage.the_source_is_no_longer_57d0213b76"));
      const target = await lstat(file.targetPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (target)
        renameConflict(
          applicationMessage("apiMessage.a_rename_destination_is_occupied_a760c59b88")
        );
    }
    await this.db.transaction().execute(async (transaction) =>
      this.admitted(evidence, transaction, async (trx) => {
        await this.authorize(trx);
        if (actorBoundRename(evidence))
          await this.musicAuthority(trx, actorId ?? operation.actor_id, false);
        if (evidence.rootMove?.override) {
          const context = evidence.rootMove.override;
          await assertRootOverrideCurrent(trx, evidence.resourceRef, context);
          const siblings = await rootOverrideBatch(trx, evidence.resourceRef, context, true);
          if (
            siblings.some((row) =>
              ["executing", "metadata_pending", "completed"].includes(row.status)
            )
          )
            renameConflict("VIDEO_ROOT_BATCH_ALREADY_MOVING");
          for (const sibling of siblings) {
            const reviewed = JSON.parse(sibling.payload!) as RenameEvidence;
            for (const file of reviewed.files) {
              const source = await lstatSourceIdentity(file.sourcePath).catch(() => null);
              const target = await lstat(file.targetPath).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return null;
                throw error;
              });
              if (
                !source ||
                source.deviceId !== file.deviceId ||
                source.inode !== file.inode ||
                source.sizeBytes !== file.sizeBytes ||
                source.type !== "file" ||
                target
              )
                renameConflict("VIDEO_ROOT_BATCH_REQUIRES_REVIEW");
            }
          }
        }
        const claimed = await trx
          .updateTable("rename_operations")
          .set({ status: "cancelled", active_file_asset_id: null, updated_at: nowIso() })
          .where("plan_id", "=", planId)
          .where("payload", "=", operation.payload!)
          .where("file_asset_id", "=", evidence.fileAsset.id)
          .where("resource_ref", "=", evidence.resourceRef)
          .where("status", "in", ["planned", "needs_review"])
          .executeTakeFirst();
        if (Number(claimed.numUpdatedRows) !== 1)
          renameConflict(
            applicationMessage("apiMessage.rename_execution_already_started_68b042b8b4")
          );
        await trx
          .updateTable("import_plans")
          .set({
            status: "invalidated",
            updated_at: nowIso(),
            error: "Cancelled before any source movement.",
          })
          .where("id", "=", planId)
          .execute();
        if (rendition) {
          await trx
            .insertInto("events")
            .values({
              id: randomUUID(),
              type: "library.rename_cancelled",
              occurred_at: nowIso(),
              correlation_id: planId,
              resource_ref: evidence.resourceRef,
              job_id: null,
              payload: JSON.stringify({
                planId,
                target: rendition,
                actorUserId: actorId ?? operation.actor_id,
              }),
            })
            .execute();
          await this.authorize(trx);
        }
        if (actorBoundRename(evidence))
          await this.musicAuthority(trx, actorId ?? operation.actor_id, false);
      })
    );
    await this.finishRootCancellation(evidence);
    return { planId, status: "cancelled" };
  }

  private async finishRootCancellation(evidence: RenameEvidence): Promise<void> {
    if (reviewedRelocation(evidence) && evidence.plan.files.some((file) => isCopiedMove(file)))
      await this.executor(evidence).cleanupReviewedCopyPartials(evidence.plan.id);
    const context = evidence.rootMove?.override;
    if (!context) return;
    const cancelledBatch = await rootOverrideBatch(this.db, evidence.resourceRef, context, true);
    if (cancelledBatch.every((entry) => entry.status === "cancelled")) {
      // A prior sibling may have persisted cancellation and then failed partial
      // cleanup. Retry every cancelled journal before releasing the item hold.
      // Cleanup writes its artifact receipts outside the configuration transaction.
      for (const entry of cancelledBatch) {
        if (entry.plan_id === evidence.plan.id) continue;
        const sibling = (await this.load(entry.plan_id)).evidence;
        if (sibling.plan.files.some((file) => isCopiedMove(file)))
          await this.executor(sibling).cleanupReviewedCopyPartials(entry.plan_id);
      }
    }
    await withVideoRootWrite(this.db, async (trx) => {
      const domain = rootMoveDomain(evidence.resourceRef)!,
        owner = { domain, id: evidence.resourceRef.slice(domain.length + 1) };
      const row = (await readVideoRootOverrides(trx, owner)).find(
        (entry) => entry.slot_key === context.slotKey
      );
      if (
        row?.pending_move_token === null &&
        row.revision === context.expectedRevision + 2 &&
        row.root_folder_id === context.previousRootFolderId
      )
        return;
      await assertRootOverrideCurrent(trx, evidence.resourceRef, context);
      if (
        (await rootOverrideBatch(trx, evidence.resourceRef, context)).every(
          (entry) => entry.status === "cancelled"
        )
      ) {
        await settleVideoRootOverride(trx, owner, context.slotKey, context.pendingMoveToken, true);
        await trx
          .insertInto("events")
          .values({
            id: randomUUID(),
            type: "library.root_override_cancelled",
            occurred_at: nowIso(),
            correlation_id: context.pendingMoveToken,
            resource_ref: evidence.resourceRef,
            job_id: null,
            payload: JSON.stringify({
              slotKey: context.slotKey,
              rootFolderId: context.previousRootFolderId,
              revision: context.expectedRevision + 2,
            }),
          })
          .execute();
      }
    });
  }

  async recoverInterrupted(): Promise<void> {
    const rows = await this.db
      .selectFrom("rename_operations")
      .select("plan_id")
      .where("status", "in", ["executing", "metadata_pending"])
      .where("resource_ref", "not like", "book-edition:%")
      .limit(100)
      .execute();
    for (const row of rows) {
      try {
        await this.recover(row.plan_id);
      } catch {
        try {
          await this.authorize();
          await this.reconcileLeases(row.plan_id);
        } catch {
          /* Observe or unavailable evidence retains the durable intent unchanged. */
        }
      }
    }
  }

  /** Lightweight periodic recovery after a crashed worker's lease expires; never moves bytes. */
  async reconcileLeases(planId?: string): Promise<void> {
    await this.authorize();
    let query = this.db
      .selectFrom("rename_operations")
      .select(["plan_id", "resource_ref"])
      .where("status", "=", "executing")
      .where("resource_ref", "not like", "book-edition:%");
    if (planId) query = query.where("plan_id", "=", planId);
    for (const row of await query.orderBy("updated_at").limit(100).execute()) {
      await this.db.transaction().execute(async (trx) => {
        await this.authorize(trx);
        const journal = await trx
          .selectFrom("import_plans")
          .select(
            row.resource_ref.startsWith("album:")
              ? boundedMusicRenameEnum("status", MUSIC_JOURNAL_STATES).as("status")
              : sql<string>`status`.as("status")
          )
          .where("id", "=", row.plan_id)
          .executeTakeFirst();
        const completedMoves = journal?.status === "completed";
        await trx
          .updateTable("rename_operations")
          .set({
            status: completedMoves ? "metadata_pending" : "needs_review",
            error: completedMoves
              ? "Interrupted rename. Recover metadata from the completed file journal."
              : "Interrupted rename. Review the original targets before resuming.",
            updated_at: nowIso(),
          })
          .where("plan_id", "=", row.plan_id)
          .where("status", "=", "executing")
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("jobs")
                  .select("id")
                  .where("correlation_id", "=", row.plan_id)
                  .where("type", "in", ["library.rename", "library.rename-resume"])
                  .where("status", "=", "running")
                  .where("lease_expires_at", ">", nowIso())
              )
            )
          )
          .execute();
      });
    }
  }

  private async authorize(db = this.db): Promise<void> {
    if (!(await this.runtime.authorizeDatabaseMutation(db, "library.rename")))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.rename_metadata_updates_are_currently_05c1ff2a75"),
        503
      );
  }

  private async musicAuthority(db: Db, actorId: string | null, physical: boolean): Promise<void> {
    if (!actorId)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.a_current_administrator_is_required_d49d356ce7"),
        403
      );
    let actor = db
      .selectFrom("users")
      .select([
        boundedMusicRenameEnum("role", ["admin", "user"]).as("role"),
        sql<number>`case when disabled_at is null then 0 else 1 end`.as("disabled_at"),
      ])
      .where("id", "=", actorId);
    if (isPostgresDb(db) && db.isTransaction) actor = actor.forShare();
    const verify = async () => {
      const row = await actor.executeTakeFirst();
      if (!row || row.role !== "admin" || row.disabled_at)
        throw new AppError(
          ErrorCode.FORBIDDEN,
          applicationMessage("apiMessage.administrator_access_is_required_2066937118"),
          403
        );
    };
    await verify();
    if (isPostgresDb(db) && db.isTransaction)
      await db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
        .onConflict((conflict) => conflict.column("key").doNothing())
        .execute();
    let settings = db
      .selectFrom("app_settings")
      .select([
        "key",
        sql<string | null>`case when length(value) <= 32 then value else null end`.as("value"),
      ])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"])
      .orderBy("key");
    if (isPostgresDb(db) && db.isTransaction) settings = settings.forShare();
    const rows = await settings.execute();
    const mode = rows.find((row) => row.key === "runtime.mode")?.value;
    const observe = rows.find((row) => row.key === "runtime.denyAllSideEffects");
    if (
      (observe && observe.value !== "0") ||
      (physical && !["normal", "paused", "maintenance", "drain"].includes(mode ?? ""))
    )
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_rename_is_disabled_in_10b1016fc9"),
        503
      );
    const grant = await this.runtime.authorizeDatabaseMutation(db, "library.rename");
    if (!grant)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_rename_metadata_is_disabled_9a89dd6dd3"),
        503
      );
    assertCapability(grant, "DB_MUTATE", "library.rename");
    await verify();
    const fresh = await settings.execute();
    if (JSON.stringify(fresh) !== JSON.stringify(rows))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_rename_authority_changed_review_3872fbf1b7"),
        503
      );
  }

  private async admitted<T>(
    evidence: RenameEvidence,
    db: Db,
    work: (trx: Db) => Promise<T>
  ): Promise<T> {
    if (evidence.periodicalArchive) {
      const workArchive = async (trx: Db) => {
        const locked = await trx
          .updateTable("periodical_issues")
          .set((eb) => ({ file_asset_id: eb.ref("file_asset_id") }))
          .where("identity_id", "=", evidence.periodicalArchive!.issueIdentityId)
          .where("file_asset_id", "=", evidence.fileAsset.id)
          .executeTakeFirst();
        if (Number(locked.numUpdatedRows) !== 1)
          renameConflict("The periodical archive owner changed.");
        return work(trx);
      };
      return db.isTransaction ? workArchive(db) : db.transaction().execute(workArchive);
    }
    if (evidence.rootMove?.override)
      return withVideoRootWrite(db, async (trx) => {
        const domain = rootMoveDomain(evidence.resourceRef)!;
        await trx
          .updateTable(domain === "movie" ? "movies" : "series")
          .set((eb) => ({ updated_at: eb.ref("updated_at") }))
          .where("identity_id", "=", evidence.resourceRef.slice(domain.length + 1))
          .execute();
        return work(trx);
      });
    if (!evidence.resourceRef.startsWith("album:")) return work(db);
    const target = renditionRenameTarget(evidence);
    if (target) {
      const fileScope = {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
        fileAssetId: target.fileAssetId,
      };
      return hasMusicRepresentationFileWriteAdmission(db, fileScope)
        ? work(db)
        : withMusicRepresentationFileWrite(db, fileScope, work);
    }
    return withMusicFileWrite(db, evidence.fileAsset.id, (fileDb) =>
      withLibraryMetadataWrite(fileDb, evidence.resourceRef.slice(6), (albumDb, domain) => {
        if (domain !== "album")
          renameConflict(
            applicationMessage("apiMessage.the_music_album_is_unavailable_80e03989b2")
          );
        return withMusicEditionWrite(albumDb, musicRenameEditionId(evidence.bindings), work);
      })
    );
  }

  private async currentBindings(db: Db, evidence: RenameEvidence, excludePlanId?: string) {
    const target = renditionRenameTarget(evidence);
    const binding = await (target
      ? readMusicRenditionRenameBindings(db, target, excludePlanId)
      : renameBindings(
          db,
          evidence.fileAsset.id,
          evidence.resourceRef,
          this.runtime,
          excludePlanId,
          organizesFolders(evidence)
        ));
    if (!evidence.rootMove?.override) return binding;
    await assertRootOverrideCurrent(db, evidence.resourceRef, evidence.rootMove.override, true);
    const current = JSON.parse(binding),
      reviewed = JSON.parse(evidence.bindings);
    const slotKey = evidence.rootMove.override.slotKey;
    const otherOverrides = (value: {
      rootOverrides?: Awaited<ReturnType<typeof readVideoRootOverrides>>;
    }) => (value.rootOverrides ?? []).filter((row) => row.slot_key !== slotKey);
    // Only the selected row's exact authorised transition may be normalised. Any
    // other slot/revision change still invalidates the reviewed binding snapshot.
    if (JSON.stringify(otherOverrides(current)) !== JSON.stringify(otherOverrides(reviewed)))
      renameConflict("VIDEO_ROOT_OVERRIDE_CONFLICT");
    if (reviewed.rootOverrides === undefined) delete current.rootOverrides;
    else current.rootOverrides = reviewed.rootOverrides;
    return JSON.stringify(current);
  }

  private async reviewedRoots(evidence: RenameEvidence, db: Db) {
    const target = renditionRenameTarget(evidence);
    if (!target)
      return this.runtime.workbench
        .roots()
        .filter(
          (root) =>
            root.kind === "library" &&
            root.writable &&
            (!isAdultRenameRef(evidence.resourceRef) ||
              (root.id === ADULT_ROOT_ID && root.domain === "adult"))
        );
    assertMusicRenditionOrganizationWritable(this.runtime);
    const binding = parseStoredMusicBindings(evidence.bindings);
    const root = await db
      .selectFrom("root_folders")
      .select(["id", "domain", "path"])
      .where("id", "=", binding.root.id)
      .where(sql<number>`length(path)`, "<=", 8192)
      .executeTakeFirst();
    if (
      !root ||
      root.domain !== "music" ||
      path.resolve(root.path) !== path.resolve(binding.root.path)
    )
      renameConflict(applicationMessage("apiMessage.the_rendition_root_changed_cca1c03b5a"));
    return [{ ...binding.root, path: root.path }];
  }

  async prepareRendition(
    rawTarget: MusicRenditionOrganizationTarget,
    privateToken: string,
    actorId: string,
    reviewed?: RenameEvidence
  ): Promise<string> {
    const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
    assertMusicRenditionOrganizationWritable(this.runtime);
    if (process.platform !== "linux")
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_folder_organization_requires_the_581948150d"),
        503
      );
    await this.runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
    await this.authorize();
    await this.musicAuthority(this.db, actorId, true);
    const evidence = reviewed
      ? parseMusicRenameEvidence(JSON.stringify(reviewed))
      : await this.evidence.reviewRendition(target);
    if (
      evidence.token !== privateToken ||
      !z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .safeParse(privateToken).success ||
      JSON.stringify(renditionRenameTarget(evidence)) !== JSON.stringify(target) ||
      !organizesFolders(evidence)
    )
      renameConflict(
        applicationMessage("apiMessage.the_rendition_organization_review_changed_6797590d1b")
      );
    const fileScope = {
      albumId: target.albumIdentityId,
      editionId: target.editionId,
      representationId: target.representationId,
      trackId: target.trackId,
      fileAssetId: target.fileAssetId,
    };
    if (this.db.isTransaction && !hasMusicRepresentationFileWriteAdmission(this.db, fileScope))
      renameConflict(applicationMessage("apiMessage.exact_rendition_file_admission_is_1c72b7bd0d"));
    const existing = await this.db
      .selectFrom("rename_operations")
      .select([operationStatus(), "actor_id"])
      .where("plan_id", "=", evidence.plan.id)
      .executeTakeFirst();
    if (existing) {
      const stored = (await this.load(evidence.plan.id)).evidence;
      if (
        existing.actor_id !== actorId ||
        !["planned", "executing"].includes(existing.status) ||
        JSON.stringify(stored) !== JSON.stringify(evidence)
      )
        renameConflict(
          applicationMessage("apiMessage.the_rendition_organization_operation_requires_dcc118210e")
        );
      await this.admitted(evidence, this.db, async (trx) => {
        await this.musicAuthority(trx, actorId, true);
        if ((await this.currentBindings(trx, evidence, evidence.plan.id)) !== evidence.bindings)
          renameConflict(
            applicationMessage("apiMessage.the_rendition_organization_binding_changed_0cb1afe96a")
          );
      });
      return evidence.plan.id;
    }
    await this.executor(evidence).createPlan(evidence.plan, async (transaction) =>
      this.admitted(evidence, transaction, async (trx) => {
        await this.musicAuthority(trx, actorId, true);
        await recordRenameConfigurationContext(trx);
        await trx
          .insertInto("rename_operations")
          .values({
            plan_id: evidence.plan.id,
            resource_ref: evidence.resourceRef,
            file_asset_id: target.fileAssetId,
            active_file_asset_id: target.fileAssetId,
            payload: JSON.stringify(evidence),
            status: "planned",
            actor_id: actorId,
            error: null,
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
        await this.verifyMetadata(evidence, trx);
        await this.musicAuthority(trx, actorId, true);
        if ((await this.currentBindings(trx, evidence, evidence.plan.id)) !== evidence.bindings)
          renameConflict(
            applicationMessage("apiMessage.the_rendition_receipt_changed_during_de7dbcd39c")
          );
      })
    );
    return evidence.plan.id;
  }

  private async transition<T>(
    evidence: RenameEvidence,
    context: RenameJobContext | undefined,
    actorId: string | null,
    work: (trx: Db) => Promise<T>
  ): Promise<T> {
    if (!actorBoundRename(evidence)) return work(this.db);
    return this.db.transaction().execute((transaction) =>
      this.admitted(evidence, transaction, async (trx) => {
        await this.assertExecution(context, trx, evidence);
        await this.musicAuthority(trx, actorId, true);
        const result = await work(trx);
        await this.assertExecution(context, trx, evidence);
        await this.musicAuthority(trx, actorId, true);
        return result;
      })
    );
  }

  /** Server-generated review only: hashing precedes the owning job/policy transaction. */
  async admitPeriodicalArchive(evidence: RenameEvidence, actorId: string): Promise<string> {
    if (
      !evidence.periodicalArchive ||
      !isPeriodicalArchiveRef(evidence.resourceRef) ||
      evidence.plan.id !== `rename-${evidence.token}` ||
      !/^[a-f0-9]{64}$/.test(evidence.token) ||
      evidence.files.length !== 1 ||
      evidence.plan.files.length !== 1 ||
      evidence.rootMove ||
      (evidence.periodicalArchive.policy && evidence.periodicalArchive.policy.actorId !== actorId)
    )
      renameConflict("The server-reviewed periodical archive is inconsistent.");
    await this.runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
    await this.musicAuthority(this.db, actorId, true);
    await assertPeriodicalArchiveSource(evidence);
    await this.verifyMetadata(evidence);
    const existing = await this.db
      .selectFrom("rename_operations")
      .select(["payload", "actor_id", "status"])
      .where("plan_id", "=", evidence.plan.id)
      .executeTakeFirst();
    if (existing) {
      if (
        existing.payload !== JSON.stringify(evidence) ||
        existing.actor_id !== actorId ||
        !["planned", "executing"].includes(existing.status)
      )
        renameConflict("The reviewed periodical archive intent changed.");
      return evidence.plan.id;
    }
    await this.executor(evidence).createPlan(evidence.plan, (trx) =>
      this.admitted(evidence, trx, async (connection) => {
        await this.musicAuthority(connection, actorId, true);
        await recordRenameConfigurationContext(connection);
        await assertPeriodicalArchiveSource(evidence);
        await this.verifyMetadata(evidence, connection);
        await connection
          .insertInto("rename_operations")
          .values({
            plan_id: evidence.plan.id,
            resource_ref: evidence.resourceRef,
            file_asset_id: evidence.fileAsset.id,
            active_file_asset_id: evidence.fileAsset.id,
            payload: JSON.stringify(evidence),
            status: "planned",
            actor_id: actorId,
            error: null,
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
        await this.musicAuthority(connection, actorId, true);
        await assertPeriodicalArchiveSource(evidence);
      })
    );
    return evidence.plan.id;
  }

  async prepare(
    resourceRef: string,
    fileAssetId: string,
    token: string,
    actorId: string | null,
    organize = false,
    organizationContext?: MusicOrganizationReviewContext,
    /** G8: review and admit this file as a root-folder move (only via the atomic item batch). */
    rootMoveTarget?: string,
    rootOverride?: RootOverrideAction,
    periodicalArchiveTarget?: string
  ): Promise<string> {
    if (
      periodicalArchiveTarget !== undefined &&
      (!isPeriodicalArchiveRef(resourceRef) ||
        organize ||
        organizationContext ||
        rootMoveTarget ||
        rootOverride)
    )
      renameConflict(
        "Periodical archival requires its exact reviewed issue and registered target."
      );
    if (rootMoveTarget !== undefined && (organize || organizationContext))
      renameConflict(applicationMessage("apiMessage.a_root_move_is_not_1c663e3713"));
    if (organize && (process.platform !== "linux" || !resourceRef.startsWith("album:")))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_folder_organization_requires_the_581948150d"),
        503
      );
    await this.runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
    await this.authorize();
    if (resourceRef.startsWith("album:") || periodicalArchiveTarget !== undefined)
      await this.musicAuthority(this.db, actorId, true);
    const planId = `rename-${token}`;
    const existing = await this.db
      .selectFrom("rename_operations")
      .select(["plan_id", "file_asset_id", "resource_ref", operationStatus()])
      .where("plan_id", "=", planId)
      .executeTakeFirst();
    if (existing) {
      if (renditionRenameTarget((await this.load(planId)).evidence))
        renameConflict(
          applicationMessage("apiMessage.rendition_organization_requires_its_scoped_9acefe0d23")
        );
      if (
        ((await this.load(planId)).evidence.periodicalArchive?.targetRootFolderId ?? null) !==
        (periodicalArchiveTarget ?? null)
      )
        renameConflict("The reviewed archive target changed.");
      if (organizesFolders((await this.load(planId)).evidence) !== organize)
        renameConflict(
          applicationMessage("apiMessage.the_reviewed_organization_mode_changed_515897b4d2")
        );
      if (
        ((await this.load(planId)).evidence.rootMove?.targetRootFolderId ?? null) !==
        (rootMoveTarget ?? null)
      )
        renameConflict(applicationMessage("apiMessage.the_reviewed_root_move_target_c02bdbd000"));
      if (resourceRef.startsWith("album:")) assertMusicRenameStatus(existing.status);
      if (existing.file_asset_id !== fileAssetId || existing.resource_ref !== resourceRef)
        renameConflict(applicationMessage("apiMessage.rename_review_does_not_match_aaa7dd2126"));
      if (existing.status === "cancelled")
        renameConflict(
          applicationMessage("apiMessage.this_rename_was_cancelled_create_533a1eda0a")
        );
      if (existing.status === "needs_review")
        renameConflict(
          applicationMessage("apiMessage.this_rename_requires_journal_review_fa940d99d1")
        );
      return planId;
    }
    // A per-file rename never interleaves with an outstanding item root move.
    if (
      rootMoveTarget === undefined &&
      rootMoveDomain(resourceRef) &&
      (await outstandingRootMovePlan(this.db, resourceRef))
    )
      renameConflict(applicationMessage("apiMessage.a_root_folder_move_for_4986952b47"));
    const evidence =
      periodicalArchiveTarget !== undefined
        ? await this.evidence.reviewPeriodicalArchive(
            resourceRef,
            fileAssetId,
            periodicalArchiveTarget
          )
        : rootMoveTarget !== undefined
          ? await this.evidence.reviewRootMove(
              resourceRef,
              fileAssetId,
              rootMoveTarget,
              rootOverride
            )
          : await this.evidence.review(resourceRef, fileAssetId, organize, organizationContext);
    if (token !== evidence.token)
      renameConflict(
        applicationMessage("apiMessage.the_reviewed_rename_changed_review_ef08726710")
      );
    const executor = this.executor(evidence);
    try {
      await executor.createPlan(evidence.plan, async (transaction) =>
        this.admitted(evidence, transaction, async (trx) => {
          await this.authorize(trx);
          await recordRenameConfigurationContext(trx);
          if (resourceRef.startsWith("album:") || evidence.periodicalArchive)
            await this.musicAuthority(trx, actorId, true);
          // Serialize assignment correction and rename admission on the same stable FileAsset.
          await trx
            .updateTable("file_assets")
            .set((eb) => ({ updated_at: eb.ref("updated_at") }))
            .where("id", "=", fileAssetId)
            .execute();
          if (
            (await renameBindings(
              trx,
              fileAssetId,
              resourceRef,
              this.runtime,
              undefined,
              organize
            )) !== evidence.bindings
          )
            renameConflict(
              applicationMessage("apiMessage.file_assignments_changed_during_rename_bcf69546ad")
            );
          if (evidence.rootMove)
            await assertRootMoveTargetCurrent(
              trx,
              this.runtime.workbench.roots(),
              resourceRef,
              evidence.rootMove
            );
          if (evidence.periodicalArchive)
            await assertPeriodicalArchiveTarget(
              trx,
              this.runtime.workbench.roots(),
              evidence.periodicalArchive
            );
          await trx
            .insertInto("rename_operations")
            .values({
              plan_id: planId,
              resource_ref: resourceRef,
              file_asset_id: fileAssetId,
              active_file_asset_id: fileAssetId,
              payload: JSON.stringify(evidence),
              root_move_token: evidence.rootMove?.override?.pendingMoveToken ?? null,
              status: "planned",
              actor_id: actorId,
              error: null,
              created_at: nowIso(),
              updated_at: nowIso(),
            })
            .execute();
          // Adult plans keep their jobs, events and journal rows inside the privacy boundary.
          if (isAdultRenameRef(resourceRef)) await registerPrivacyCorrelation(trx, planId, "adult");
          if (resourceRef.startsWith("album:") || evidence.periodicalArchive) {
            await this.musicAuthority(trx, actorId, true);
            if (
              (await renameBindings(
                trx,
                fileAssetId,
                resourceRef,
                this.runtime,
                planId,
                organize
              )) !== evidence.bindings
            )
              renameConflict(
                applicationMessage("apiMessage.music_receipt_chain_changed_during_998f41cc2f")
              );
          }
        })
      );
    } catch (error) {
      // The owning batch must roll back: its newly inserted row is not a concurrent winner.
      if (this.db.isTransaction) throw error;
      if (
        !(await this.db
          .selectFrom("rename_operations")
          .select("plan_id")
          .where("plan_id", "=", planId)
          .executeTakeFirst())
      ) {
        const active = await this.db
          .selectFrom("rename_operations")
          .select("plan_id")
          .where("active_file_asset_id", "=", fileAssetId)
          .executeTakeFirst();
        if (active)
          renameConflict(applicationMessage("apiMessage.another_rename_for_this_file_01e3bfd9fd"));
        throw error;
      }
    }
    return planId;
  }

  private async load(planId: string) {
    const operation = await this.db
      .selectFrom("rename_operations")
      .select([
        "plan_id",
        "resource_ref",
        "file_asset_id",
        "active_file_asset_id",
        "root_move_token",
        operationStatus(),
        "actor_id",
        "created_at",
        "updated_at",
        sql<
          string | null
        >`case when substr(resource_ref, 1, 6) = 'album:' then null else error end`.as("error"),
        sql<string>`case when substr(resource_ref, 1, 6) = 'album:' then coalesce(${boundedMusicRenameText(this.db, "payload", MUSIC_RENAME_PAYLOAD_LIMIT)}, '{}') else payload end`.as(
          "payload"
        ),
      ])
      .where("plan_id", "=", planId)
      .executeTakeFirst();
    if (!operation)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.rename_operation_was_not_found_5e6fef8c91"),
        404
      );
    const music = operation.resource_ref.startsWith("album:");
    if (music) assertMusicRenameStatus(operation.status);
    const evidence = music
      ? parseMusicRenameEvidence(operation.payload)
      : (JSON.parse(operation.payload) as RenameEvidence);
    if (isPeriodicalArchiveRef(operation.resource_ref)) {
      const witness = parsePeriodicalArchiveWitness(evidence.periodicalArchive);
      if (
        witness.issueIdentityId !== operation.resource_ref.slice("periodical-issue:".length) ||
        evidence.files.length !== 1 ||
        evidence.rootMove ||
        evidence.plan.files.length !== 1
      )
        renameConflict("Stored periodical archive evidence is inconsistent.");
    } else if (evidence.periodicalArchive)
      renameConflict("Stored periodical archive identity is inconsistent.");
    if (
      evidence.version !== 1 ||
      evidence.plan.id !== planId ||
      evidence.fileAsset.id !== operation.file_asset_id ||
      evidence.resourceRef !== operation.resource_ref ||
      operation.root_move_token !== (evidence.rootMove?.override?.pendingMoveToken ?? null)
    )
      renameConflict(applicationMessage("apiMessage.stored_rename_evidence_cannot_be_06bafefc29"));
    return { operation, evidence };
  }

  private executor(
    evidence: RenameEvidence,
    resume = false,
    context?: RenameJobContext,
    actorId: string | null = null
  ) {
    return new ImportExecutor(this.db, {
      ...this.testOptions,
      resumeReviewedMoves: resume,
      ...(renditionRenameTarget(evidence)
        ? { reviewedMusicRenditionRenamePlanId: evidence.plan.id }
        : {}),
      anchorMoveParents: true,
      ...(reviewedRelocation(evidence)
        ? {
            reviewedCrossDeviceMoves: evidence.files
              .filter((entry) =>
                evidence.plan.files.some(
                  (file) =>
                    isCopiedMove(file) &&
                    file.sourcePath === entry.sourcePath &&
                    file.targetPath === entry.targetPath
                )
              )
              .map(({ sourcePath, targetPath, sourceContainment, targetContainment }) => ({
                sourcePath,
                targetPath,
                sourceContainment,
                targetContainment,
              })),
            guardJournalWrite: async (trx: Db) => {
              await this.assertExecution(context, trx, evidence);
              if (evidence.periodicalArchive) {
                await this.musicAuthority(trx, actorId, true);
                await assertPeriodicalArchiveTarget(
                  trx,
                  this.runtime.workbench.roots(),
                  evidence.periodicalArchive
                );
              }
              const operation = await trx
                .selectFrom("rename_operations")
                .select(["status", "payload"])
                .where("plan_id", "=", evidence.plan.id)
                .executeTakeFirst();
              if (
                operation?.status !== "executing" ||
                (JSON.parse(operation.payload) as RenameEvidence).token !== evidence.token
              )
                renameConflict(
                  applicationMessage("apiMessage.root_move_execution_is_no_d4762f4cea")
                );
              if (evidence.rootMove?.override) {
                await assertRootOverrideCurrent(
                  trx,
                  evidence.resourceRef,
                  evidence.rootMove.override
                );
                if (
                  (
                    await rootOverrideBatch(trx, evidence.resourceRef, evidence.rootMove.override)
                  ).some((row) => row.status === "cancelled")
                )
                  renameConflict("VIDEO_ROOT_BATCH_CANCELLED");
              }
            },
          }
        : {}),
      ...(organizesFolders(evidence)
        ? { directoryContainment: evidence.files[0]!.targetContainment }
        : {}),
      ...(evidence.resourceRef.startsWith("album:")
        ? {
            requireFreshArtifacts: true,
            guardJournalWrite: async (transaction: Db) =>
              this.admitted(evidence, transaction, async (trx) => {
                await this.assertExecution(context, trx, evidence);
                await this.musicAuthority(trx, actorId, true);
                const current = await trx
                  .selectFrom("rename_operations")
                  .select([operationStatus(), "actor_id", "resource_ref"])
                  .where("plan_id", "=", evidence.plan.id)
                  .executeTakeFirst();
                if (
                  !current ||
                  current.status !== "executing" ||
                  current.actor_id !== actorId ||
                  current.resource_ref !== evidence.resourceRef
                )
                  renameConflict(
                    applicationMessage("apiMessage.music_rename_execution_is_no_88d0ae5e3e")
                  );
                if (
                  (await this.currentBindings(trx, evidence, evidence.plan.id)) !==
                  evidence.bindings
                )
                  renameConflict(
                    applicationMessage("apiMessage.music_rename_ownership_changed_dda021c10b")
                  );
                await readMusicRenameJournal(trx, evidence);
                await this.assertExecution(context, trx, evidence);
                await this.musicAuthority(trx, actorId, true);
                if (
                  (await this.currentBindings(trx, evidence, evidence.plan.id)) !==
                  evidence.bindings
                )
                  renameConflict(
                    applicationMessage("apiMessage.music_receipt_chain_changed_during_3038c038ce")
                  );
              }),
          }
        : {}),
      ...(context ? { signal: context.signal } : {}),
      authorizeWrite: async () => {
        await this.assertExecution(context, this.db, evidence);
        if (actorBoundRename(evidence)) await this.musicAuthority(this.db, actorId, true);
        await this.runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
        const grant = await this.runtime.effectBroker.authorize(
          "FILESYSTEM_WRITE",
          "library.rename"
        );
        return grant.granted ? grant.capability : null;
      },
      verifyTarget: async () => {
        try {
          await this.assertExecution(context, this.db, evidence);
          if (actorBoundRename(evidence)) await this.musicAuthority(this.db, actorId, true);
          await this.runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
          await this.verifyMetadata(evidence);
          return true;
        } catch {
          return false;
        }
      },
    });
  }

  private async assertExecution(
    context?: RenameJobContext,
    transaction?: Db,
    evidence?: RenameEvidence
  ): Promise<void> {
    if (!context) return;
    context.signal.throwIfAborted();
    if (!context.assertActive) throw new Error("Rename requires a current job execution lease.");
    await context.assertActive(transaction);
    if (evidence && actorBoundRename(evidence)) {
      if (!context.jobId)
        renameConflict(
          applicationMessage("apiMessage.music_rename_requires_its_durable_e886ad2274")
        );
      const db = transaction ?? this.db;
      const jobTypes = evidence.periodicalArchive
        ? ["library.rename", "library.rename-recover", "library.rename-resume"]
        : ["library.rename", "library.rename-recover"];
      const job = await db
        .selectFrom("jobs")
        .select([
          boundedMusicRenameEnum("type", jobTypes).as("type"),
          boundedMusicRenameText(db, "resource_ref", 80).as("resource_ref"),
          boundedMusicRenameText(db, "correlation_id", 80).as("correlation_id"),
          boundedMusicRenameText(db, "payload", 2000).as("payload"),
        ])
        .where("id", "=", context.jobId)
        .executeTakeFirst();
      if (
        !job ||
        !jobTypes.includes(job.type) ||
        job.resource_ref !== evidence.resourceRef ||
        job.correlation_id !== evidence.plan.id ||
        !job.payload
      )
        renameConflict(applicationMessage("apiMessage.the_current_job_does_not_3425da1385"));
      const schema = z
        .object({
          planId: z.literal(evidence.plan.id),
          ...(job.type === "library.rename-recover"
            ? { actorUserId: z.string().uuid().optional() }
            : {}),
        })
        .strict();
      try {
        if (!schema.safeParse(JSON.parse(job.payload)).success)
          renameConflict(applicationMessage("apiMessage.the_music_job_proof_cannot_7c46858d52"));
      } catch {
        renameConflict(applicationMessage("apiMessage.the_music_job_proof_cannot_7c46858d52"));
      }
      await context.assertActive(transaction);
    }
  }

  private async verifyMetadata(
    evidence: RenameEvidence,
    db = this.db,
    completedMoves = false
  ): Promise<void> {
    const music = evidence.resourceRef.startsWith("album:");
    const file = music
      ? await readMusicRenameFile(db, evidence.fileAsset.id)
      : await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", evidence.fileAsset.id)
          .executeTakeFirst();
    const bindings = await this.currentBindings(db, evidence, music ? evidence.plan.id : undefined);
    const fileMatches = completedMoves
      ? file &&
        (["id", "path", "device_id", "inode", "size_bytes", "mtime", "link_count"] as const).every(
          (key) => file[key] === evidence.fileAsset[key]
        )
      : music
        ? file &&
          (Object.keys(file) as (keyof typeof file)[]).every(
            (key) => file[key] === evidence.fileAsset[key]
          )
        : JSON.stringify(file) === JSON.stringify(evidence.fileAsset);
    const bindingsMatch = completedMoves
      ? renameOwnershipBindings(bindings) === renameOwnershipBindings(evidence.bindings)
      : bindings === evidence.bindings;
    if (!fileMatches || !bindingsMatch)
      renameConflict(
        applicationMessage("apiMessage.canonical_file_metadata_changed_after_210947afb6")
      );
    if (
      file?.post_processing_until &&
      (!Number.isFinite(Date.parse(file.post_processing_until)) ||
        Date.parse(file.post_processing_until) > Date.now())
    )
      renameConflict(applicationMessage("apiMessage.an_external_post_processor_still_6eab00959d"));
    const roots = await this.reviewedRoots(evidence, db);
    if (evidence.rootMove && !completedMoves)
      await assertRootMoveTargetCurrent(
        db,
        this.runtime.workbench.roots(),
        evidence.resourceRef,
        evidence.rootMove
      );
    if (evidence.periodicalArchive)
      await assertPeriodicalArchiveTarget(
        db,
        this.runtime.workbench.roots(),
        evidence.periodicalArchive
      );
    if (evidence.periodicalArchive && !completedMoves)
      await assertPeriodicalArchivePolicy(db, evidence.periodicalArchive, evidence.fileAsset.id);
    await assertRenameTorrentOwnership(db, evidence.files);
    const artifactClaims = await db
      .selectFrom("subtitle_artifacts")
      .select(["id", "path"])
      .where("kind", "=", "external")
      .where("path", "is not", null)
      .orderBy("id")
      .limit(2501)
      .execute();
    if (artifactClaims.length > 2500)
      renameConflict(
        applicationMessage("apiMessage.complete_companion_ownership_exceeds_the_f270923b25")
      );
    const pathKey = (value: string) => caseFoldKey(path.posix.normalize(value.replace(/\\/g, "/")));
    const names: string[] = [];
    const directory = await opendir(path.dirname(evidence.row.currentPath));
    for await (const entry of directory) {
      names.push(entry.name);
      if (names.length > 2000)
        renameConflict(
          applicationMessage("apiMessage.the_source_directory_exceeds_the_90c6f9922d")
        );
    }
    if (music) await assertMusicRenameDirectory(evidence.row.currentPath);
    const currentCompanions = music
      ? []
      : planRenameCompanions({
          sourcePath: evidence.row.currentPath,
          targetPath: evidence.row.proposedPath!,
          names,
        });
    const reviewedCompanions = new Set([
      ...evidence.row.companions.map((companion) => pathKey(companion.currentPath)),
      ...evidence.files.map((file) => pathKey(file.targetPath)),
    ]);
    if (
      currentCompanions.some(
        (companion) =>
          companion.status !== "preserved" &&
          !reviewedCompanions.has(pathKey(companion.currentPath))
      )
    )
      renameConflict(applicationMessage("apiMessage.a_new_companion_appeared_after_963e8147e5"));
    for (const entry of evidence.files) {
      if (await caseFoldSibling(entry.targetPath))
        renameConflict(applicationMessage("apiMessage.a_case_fold_equivalent_rename_091e4ac865"));
      if (
        !roots.some((root) => root.path === entry.sourceContainment.rootPath) ||
        !roots.some((root) => root.path === entry.targetContainment.rootPath) ||
        !(await verifyTargetContainment(entry.sourceContainment)) ||
        !(await verifyTargetContainment(entry.targetContainment))
      )
        renameConflict(
          applicationMessage("apiMessage.the_reviewed_library_root_changed_a9008c1180")
        );
      const claims = await db
        .selectFrom("ownership_claims")
        .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
        .select([
          "ownership_claims.owner_kind",
          "ownership_claims.owner_ref",
          "ownership_claims.path",
        ])
        .where("physical_files.device_id", "=", entry.deviceId)
        .where("physical_files.inode", "=", entry.inode)
        .where("ownership_claims.active", "=", 1)
        .execute();
      if (
        claims.some(
          (claim) =>
            claim.owner_kind !== "library" ||
            claim.owner_ref !== evidence.fileAsset.id ||
            claim.path !== entry.sourcePath
        )
      )
        renameConflict(
          applicationMessage("apiMessage.ownership_changed_after_rename_review_ab6b14b289")
        );
      let fromTarget = false;
      const object = await lstatSourceIdentity(entry.sourcePath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            fromTarget = true;
            return lstatSourceIdentity(entry.targetPath);
          }
          throw error;
        }
      );
      const copiedMove =
        reviewedRelocation(evidence) &&
        evidence.plan.files.some(
          (file) =>
            isCopiedMove(file) &&
            file.sourcePath === entry.sourcePath &&
            file.targetPath === entry.targetPath
        );
      const relocated =
        fromTarget &&
        copiedMove &&
        (await this.reviewedCopiedTarget(evidence, entry.targetPath, db));
      if (
        (!relocated && (object.deviceId !== entry.deviceId || object.inode !== entry.inode)) ||
        object.sizeBytes !== entry.sizeBytes ||
        object.linkCount !== 1 ||
        object.type !== "file"
      )
        renameConflict(
          applicationMessage("apiMessage.physical_source_ownership_changed_after_1b3d8a05c4")
        );
      const aliases = await db
        .selectFrom("file_assets")
        .select("id")
        .where("device_id", "=", entry.deviceId)
        .where("inode", "=", entry.inode)
        .execute();
      if (
        aliases.some((alias) => alias.id !== evidence.fileAsset.id) ||
        (entry.sourcePath !== evidence.fileAsset.path && aliases.length)
      )
        renameConflict(applicationMessage("apiMessage.a_different_fileasset_now_owns_d40dd8120c"));
      const artifacts = artifactClaims.filter(
        (claim) =>
          claim.path &&
          [pathKey(entry.sourcePath), pathKey(entry.targetPath)].includes(pathKey(claim.path))
      );
      if (
        JSON.stringify(artifacts.map((artifact) => artifact.id)) !==
        JSON.stringify(entry.artifactIds)
      )
        renameConflict(
          applicationMessage("apiMessage.subtitle_ownership_changed_after_rename_2b7d5a8a4a")
        );
    }
  }

  /** New-inode handoff is allowed only for the exact root-move partial's durable placement. */
  private async reviewedCopiedTarget(
    evidence: RenameEvidence,
    targetPath: string,
    db: Db = this.db
  ): Promise<boolean> {
    const file = evidence.plan.files.find((entry) => entry.targetPath === targetPath);
    if (
      !reviewedRelocation(evidence) ||
      (!file || !isCopiedMove(file)) ||
      file.strategy !== "move" ||
      !file.sourceContentSha256
    )
      return false;
    const step = await db
      .selectFrom("file_operations")
      .select(["expected", "state", "attempt"])
      .where("plan_id", "=", evidence.plan.id)
      .where("kind", "=", "place")
      .where("source_path", "=", file.sourcePath)
      .where("target_path", "=", targetPath)
      .executeTakeFirst();
    if (!step || step.attempt < 1 || !["done", "in_progress", "needs_review"].includes(step.state))
      return false;
    const receipt = (
      JSON.parse(step.expected) as {
        targetReceipt?: {
          deviceId: string;
          inode: string;
          type: string;
          sizeBytes: number;
          sha256: string;
        };
      }
    ).targetReceipt;
    if (
      !receipt ||
      receipt.type !== "file" ||
      receipt.sha256 !== file.sourceContentSha256 ||
      receipt.sizeBytes !== file.sizeBytes
    )
      return false;
    const target = await sourceContentSnapshot(targetPath).catch(() => null);
    return (
      !!target &&
      target.identity.deviceId === receipt.deviceId &&
      target.identity.inode === receipt.inode &&
      target.identity.sizeBytes === receipt.sizeBytes &&
      target.identity.linkCount === 1 &&
      target.sha256 === receipt.sha256
    );
  }

  /**
   * G8: after the file journal and FileAsset commit, move each reviewed representation to the
   * target root folder once every file it holds is inside that root. A representation whose root
   * changed since review, or that still holds a file elsewhere, is left unchanged and reported.
   */
  private async completeRootMove(
    trx: Db,
    evidence: RenameEvidence
  ): Promise<{ representationsMoved: string[]; representationsDeferred: string[] }> {
    const move = evidence.rootMove;
    if (!move) rootMoveConflict(applicationMessage("apiMessage.the_operation_is_not_a_bc216a5c0d"));
    const movie = evidence.resourceRef.startsWith("movie:");
    const reviewed = JSON.parse(evidence.bindings) as {
      movieRepresentations: { id: string; root_folder_id: string | null }[];
      episodeRepresentations: { id: string; root_folder_id: string | null }[];
    };
    const reviewedRoot = new Map(
      [...reviewed.movieRepresentations, ...reviewed.episodeRepresentations].map((rep) => [
        rep.id,
        rep.root_folder_id,
      ])
    );
    const root = await trx
      .selectFrom("root_folders")
      .select(["id", "path", "domain"])
      .where("id", "=", move.targetRootFolderId)
      .executeTakeFirst();
    const rootCurrent =
      root && root.path === move.targetRootPath && root.domain === (movie ? "movie" : "series");
    const representationsMoved: string[] = [];
    const representationsDeferred: string[] = [];
    await withRepresentationWrite(trx, async (db) => {
      for (const representationId of move.representationIds) {
        const files = movie
          ? await db
              .selectFrom("movie_representation_files")
              .innerJoin(
                "file_assets",
                "file_assets.id",
                "movie_representation_files.file_asset_id"
              )
              .select("file_assets.path")
              .where("movie_representation_files.representation_id", "=", representationId)
              .execute()
          : await db
              .selectFrom("episode_representation_files")
              .innerJoin(
                "file_assets",
                "file_assets.id",
                "episode_representation_files.file_asset_id"
              )
              .select("file_assets.path")
              .where("episode_representation_files.representation_id", "=", representationId)
              .execute();
        const contained =
          rootCurrent &&
          files.length > 0 &&
          files.every((file) =>
            isWithin(path.resolve(move.targetRootPath), path.resolve(file.path))
          );
        if (!contained || !reviewedRoot.has(representationId)) {
          representationsDeferred.push(representationId);
          continue;
        }
        const previous = reviewedRoot.get(representationId) ?? null;
        const table = movie ? "movie_representations" : "episode_representations";
        let nextRoot: string | null = move.targetRootFolderId;
        if (move.override) {
          const binding = move.override.representations.find((row) => row.id === representationId);
          const profile = await new RepresentationProfileRepository(db).get(
            move.override.profileId
          );
          if (!binding || profile?.updatedAt !== move.override.profileRevision)
            renameConflict("VIDEO_ROOT_CONFIGURATION_CHANGED");
          nextRoot =
            binding.slot_key === move.override.slotKey
              ? (move.override.rootFolderId ??
                profile.slots.find((slot) => slot.key === move.override!.slotKey)!.rootFolderId)
              : binding.root_folder_id;
        }
        const updated = await db
          .updateTable(table)
          .set({ root_folder_id: nextRoot, updated_at: nowIso() })
          .where("id", "=", representationId)
          .where((eb) =>
            previous === null
              ? eb("root_folder_id", "is", null)
              : eb("root_folder_id", "=", previous)
          )
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) === 1) representationsMoved.push(representationId);
        else representationsDeferred.push(representationId);
      }
    });
    if (
      move.override &&
      (await rootOverrideBatch(trx, evidence.resourceRef, move.override)).every(
        (row) => row.status === "completed"
      )
    ) {
      await this.completeRootOverride(trx, evidence);
    }
    return { representationsMoved, representationsDeferred };
  }

  private async completeRootOverride(db: Db, evidence: RenameEvidence): Promise<void> {
    const move = evidence.rootMove!,
      context = move.override!,
      domain = rootMoveDomain(evidence.resourceRef)!;
    const id = evidence.resourceRef.slice(domain.length + 1);
    await assertRootOverrideCurrent(db, evidence.resourceRef, context);
    const profile = (await new RepresentationProfileRepository(db).get(context.profileId))!;
    const nextRoot =
      context.rootFolderId ??
      profile.slots.find((slot) => slot.key === context.slotKey)!.rootFolderId;
    const rows =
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
    if (rows.length !== context.representations.length)
      renameConflict("VIDEO_ROOT_REPRESENTATIONS_CHANGED");
    const settledFileIds = new Set<string>();
    for (const row of rows) {
      const before = context.representations.find((entry) => entry.id === row.id);
      const selected = row.slot_key === context.slotKey;
      if (
        !before ||
        before.slot_key !== row.slot_key ||
        (row.root_folder_id !== before.root_folder_id &&
          (!selected || row.root_folder_id !== nextRoot))
      )
        renameConflict("VIDEO_ROOT_REPRESENTATIONS_CHANGED");
      if (!selected && context.placement !== "merged") continue;
      const files =
        domain === "movie"
          ? await db
              .selectFrom("movie_representation_files")
              .innerJoin(
                "file_assets",
                "file_assets.id",
                "movie_representation_files.file_asset_id"
              )
              .select("path")
              .where("representation_id", "=", row.id)
              .where("missing_since", "is", null)
              .select("file_assets.id")
              .limit(251)
              .execute()
          : await db
              .selectFrom("episode_representation_files")
              .innerJoin(
                "file_assets",
                "file_assets.id",
                "episode_representation_files.file_asset_id"
              )
              .select("path")
              .where("representation_id", "=", row.id)
              .where("missing_since", "is", null)
              .select("file_assets.id")
              .limit(251)
              .execute();
      if (
        files.length > 250 ||
        files.some((file) => !isWithin(path.resolve(move.targetRootPath), path.resolve(file.path)))
      )
        renameConflict("VIDEO_ROOT_FILES_NOT_SETTLED");
      for (const file of files) settledFileIds.add(file.id);
      if (selected)
        await db
          .updateTable(domain === "movie" ? "movie_representations" : "episode_representations")
          .set({ root_folder_id: nextRoot, updated_at: nowIso() })
          .where("id", "=", row.id)
          .where("root_folder_id", row.root_folder_id === null ? "is" : "=", row.root_folder_id)
          .execute();
    }
    if (
      JSON.stringify([...settledFileIds].sort()) !==
      JSON.stringify(context.representationFileAssetIds)
    )
      renameConflict("VIDEO_ROOT_FILE_SET_CHANGED");
    await settleVideoRootOverride(db, { domain, id }, context.slotKey, context.pendingMoveToken);
    await db
      .insertInto("events")
      .values({
        id: randomUUID(),
        type: "library.root_override_changed",
        occurred_at: nowIso(),
        correlation_id: context.pendingMoveToken,
        resource_ref: evidence.resourceRef,
        job_id: null,
        payload: JSON.stringify({
          slotKey: context.slotKey,
          rootFolderId: context.rootFolderId,
          revision: context.expectedRevision + 2,
        }),
      })
      .execute();
  }

  async execute(planId: string, resume = false, context?: RenameJobContext) {
    await this.assertExecution(context);
    await this.runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
    await this.authorize();
    const { operation, evidence } = await this.load(planId);
    if (evidence.periodicalArchive) {
      if (!context?.assertActive)
        renameConflict("A periodical archive requires its active durable job.");
      await this.assertExecution(context, this.db, evidence);
      await this.musicAuthority(this.db, operation.actor_id, true);
    }
    if (evidence.resourceRef.startsWith("album:")) {
      if (resume)
        renameConflict(
          applicationMessage("apiMessage.interrupted_music_renames_require_receipt_7b279a5f85")
        );
      if (!context?.assertActive)
        renameConflict(applicationMessage("apiMessage.music_rename_requires_a_current_e92edc1410"));
      await this.assertExecution(context, this.db, evidence);
      await this.musicAuthority(this.db, operation.actor_id, true);
    }
    if (operation.status === "completed") return { planId, status: "completed" };
    if (operation.status === "metadata_pending") return this.recover(planId, context);
    // A disabled adult domain admits no new physical rename (apply or resume, including a job
    // queued before the owner disabled it). Journal recovery (`recover`, `recoverInterrupted`)
    // stays available so an interrupted operation is never stranded half-applied.
    if (isAdultRenameRef(evidence.resourceRef) && !(await adultEnabled(this.db)))
      renameConflict(applicationMessage("apiMessage.the_adult_domain_is_disabled_f8e6aec339"));
    const claimed = await this.transition(evidence, context, operation.actor_id, async (trx) => {
      if (
        evidence.resourceRef.startsWith("album:") &&
        operation.status === "planned" &&
        (await trx
          .selectFrom("rename_operations")
          .select("plan_id")
          .where("resource_ref", "=", evidence.resourceRef)
          .where("plan_id", "!=", planId)
          .where("status", "in", ["executing", "metadata_pending"])
          .limit(1)
          .executeTakeFirst())
      )
        // The album admission serializes this check with the claim. Keep siblings before
        // their first effect instead of colliding with NOWAIT during later journal writes.
        throw new LibraryMetadataError(
          "Metadata is being changed; retry the complete operation",
          409
        );
      if (evidence.rootMove?.override) {
        await assertRootOverrideCurrent(trx, evidence.resourceRef, evidence.rootMove.override);
        if (
          (await rootOverrideBatch(trx, evidence.resourceRef, evidence.rootMove.override)).some(
            (row) => row.status === "cancelled"
          )
        )
          renameConflict("VIDEO_ROOT_BATCH_CANCELLED");
      }
      return trx
        .updateTable("rename_operations")
        .set({ status: "executing", updated_at: nowIso() })
        .where("plan_id", "=", planId)
        .where("status", "=", resume ? "needs_review" : "planned")
        .executeTakeFirst();
    }).catch(async (error: unknown) => {
      // Only pre-claim metadata contention is retryable. Every retry re-enters all authority
      // checks; no journal intent or filesystem effect has been admitted at this boundary.
      if (
        context?.jobId &&
        error instanceof LibraryMetadataError &&
        error.statusCode === 409 &&
        error.message === "Metadata is being changed; retry the complete operation"
      ) {
        const job = await this.db
          .selectFrom("jobs")
          .select(boundedMusicRenameText(this.db, "queued_at", 40).as("queued_at"))
          .where("id", "=", context.jobId)
          .executeTakeFirst();
        const queued = job?.queued_at ? Date.parse(job.queued_at) : NaN;
        if (Number.isFinite(queued) && Date.now() >= queued && Date.now() - queued < 30_000) {
          await this.assertExecution(context, this.db, evidence);
          throw new JobDeferredError(new Date(Date.now() + 5_000).toISOString(), error.message);
        }
      }
      throw error;
    });
    if (Number(claimed.numUpdatedRows) !== 1) return { planId, status: operation.status };
    try {
      if (resume || actorBoundRename(evidence) || evidence.rootMove?.override) {
        await this.verifyMetadata(evidence);
        if (evidence.resourceRef.startsWith("album:"))
          await readMusicRenameJournal(this.db, evidence);
      } else {
        const fresh = evidence.rootMove
          ? await this.evidence.reviewRootMove(
              evidence.resourceRef,
              evidence.fileAsset.id,
              evidence.rootMove.targetRootFolderId
            )
          : await this.evidence.review(evidence.resourceRef, evidence.fileAsset.id);
        if (fresh.token !== evidence.token)
          renameConflict(
            applicationMessage("apiMessage.the_reviewed_rename_changed_before_0b78a91f52")
          );
      }
      const report = await this.executor(evidence, resume, context, operation.actor_id).execute(
        planId
      );
      if (report.status !== "completed")
        renameConflict(report.reason ?? "The file journal requires review.");
      await this.testOptions.afterJournal?.();
      const advanced = await this.transition(evidence, context, operation.actor_id, (trx) =>
        trx
          .updateTable("rename_operations")
          .set({ status: "metadata_pending", updated_at: nowIso() })
          .where("plan_id", "=", planId)
          .where("status", "=", "executing")
          .executeTakeFirst()
      );
      if (Number(advanced.numUpdatedRows) !== 1)
        return { planId, status: (await this.load(planId)).operation.status };
      return await this.recover(planId, context);
    } catch (error) {
      const journal = await this.db
        .selectFrom("import_plans")
        .select(
          evidence.resourceRef.startsWith("album:")
            ? boundedMusicRenameEnum("status", MUSIC_JOURNAL_STATES).as("status")
            : sql<string>`status`.as("status")
        )
        .where("id", "=", planId)
        .executeTakeFirst();
      const status =
        journal?.status === "completed" ? ("metadata_pending" as const) : ("needs_review" as const);
      await this.transition(evidence, context, operation.actor_id, (trx) =>
        trx
          .updateTable("rename_operations")
          .set({
            status,
            error: error instanceof Error ? error.message : "Rename failed; review the journal.",
            updated_at: nowIso(),
          })
          .where("plan_id", "=", planId)
          .where("status", "in", ["executing", "metadata_pending"])
          .execute()
      );
      return { planId, status: (await this.load(planId)).operation.status };
    }
  }

  /** Reconcile completed physical moves only. Recovery never repeats a source-consuming syscall. */
  async recover(planId: string, context?: RenameJobContext, actorId?: string) {
    await this.authorize();
    const { operation, evidence } = await this.load(planId);
    if (actorBoundRename(evidence)) {
      await this.assertExecution(context, this.db, evidence);
      await this.musicAuthority(this.db, actorId ?? operation.actor_id, false);
    }
    if (operation.status === "completed") return { planId, status: "completed" };
    const journal = await this.db
      .selectFrom("import_plans")
      .select(
        evidence.resourceRef.startsWith("album:")
          ? boundedMusicRenameEnum("status", MUSIC_JOURNAL_STATES).as("status")
          : sql<string>`status`.as("status")
      )
      .where("id", "=", planId)
      .executeTakeFirst();
    if (journal?.status !== "completed")
      renameConflict(applicationMessage("apiMessage.the_physical_rename_is_incomplete_3eb6ca5843"));
    const musicJournal = evidence.resourceRef.startsWith("album:")
      ? await readMusicRenameJournal(this.db, evidence, true)
      : null;
    const operations =
      musicJournal ??
      (await this.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", planId)
        .execute());
    for (const entry of evidence.files) {
      const source = await lstat(entry.sourcePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (source)
        renameConflict(applicationMessage("apiMessage.the_original_source_path_is_f5dd6a6722"));
      const receipt = operations
        .filter((step) => step.target_path === entry.targetPath && step.state === "done")
        .map((step) =>
          "targetReceipt" in step
            ? step.targetReceipt
            : (
                JSON.parse(step.expected) as {
                  targetReceipt?: {
                    deviceId: string;
                    inode: string;
                    sizeBytes: number;
                    sha256: string;
                    type: string;
                  };
                }
              ).targetReceipt
        )
        .find(Boolean);
      const target = await sourceContentSnapshot(entry.targetPath);
      if (
        !receipt ||
        receipt.type !== "file" ||
        target.identity.deviceId !== receipt.deviceId ||
        target.identity.inode !== receipt.inode ||
        target.identity.sizeBytes !== receipt.sizeBytes ||
        target.sha256 !== receipt.sha256 ||
        target.sha256 !== entry.sha256 ||
        (!(
          reviewedRelocation(evidence) &&
          evidence.plan.files.some(
            (file) => isCopiedMove(file) && file.targetPath === entry.targetPath
          )
        ) &&
          (target.identity.deviceId !== entry.deviceId || target.identity.inode !== entry.inode)) ||
        target.identity.linkCount !== 1
      )
        renameConflict(applicationMessage("apiMessage.the_completed_target_no_longer_0fd28c0e30"));
    }
    const media = evidence.files[0]!;
    const identity = await statIdentity(media.targetPath);
    await this.db.transaction().execute(async (transaction) =>
      this.admitted(evidence, transaction, async (trx) => {
        await this.authorize(trx);
        if (actorBoundRename(evidence)) {
          await this.assertExecution(context, trx, evidence);
          await this.musicAuthority(trx, actorId ?? operation.actor_id, false);
        }
        if (
          musicJournal &&
          JSON.stringify(await readMusicRenameJournal(trx, evidence, true)) !==
            JSON.stringify(musicJournal)
        )
          renameConflict(
            applicationMessage("apiMessage.music_target_receipt_changed_before_d0e8f7b93c")
          );
        const complete = () =>
          trx
            .updateTable("rename_operations")
            .set({
              status: "completed",
              active_file_asset_id: null,
              error: null,
              updated_at: nowIso(),
            })
            .where("plan_id", "=", planId)
            .where("status", "in", ["executing", "metadata_pending", "needs_review"])
            .executeTakeFirst();
        // Music keeps its active intent until metadata and receipt admission finish atomically.
        const won = musicJournal ? null : await complete();
        if (won && Number(won.numUpdatedRows) !== 1) {
          return;
        }
        await this.verifyMetadata(evidence, trx, true);
        for (const entry of evidence.files) {
          const target = await sourceContentSnapshot(entry.targetPath);
          if (
            (!(
              reviewedRelocation(evidence) &&
              evidence.plan.files.some(
                (file) => isCopiedMove(file) && file.targetPath === entry.targetPath
              )
            ) &&
              (target.identity.deviceId !== entry.deviceId ||
                target.identity.inode !== entry.inode)) ||
            (reviewedRelocation(evidence) &&
              evidence.plan.files.some(
                (file) => isCopiedMove(file) && file.targetPath === entry.targetPath
              ) &&
              !(await this.reviewedCopiedTarget(evidence, entry.targetPath, trx))) ||
            target.sha256 !== entry.sha256
          )
            renameConflict(
              applicationMessage("apiMessage.target_bytes_changed_before_metadata_257a1b5d2c")
            );
        }
        const updated = await trx
          .updateTable("file_assets")
          .set({
            path: media.targetPath,
            device_id: identity.deviceId,
            inode: identity.inode,
            link_count: identity.linkCount,
            mtime: identity.mtime,
            updated_at: nowIso(),
            verified_at: nowIso(),
          })
          .where("id", "=", evidence.fileAsset.id)
          .where("path", "=", media.sourcePath)
          .where("device_id", "=", media.deviceId)
          .where("inode", "=", media.inode)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1)
          renameConflict(
            applicationMessage("apiMessage.the_original_fileasset_changed_before_9e0a5f62f0")
          );
        for (const entry of evidence.files) {
          for (const artifactId of entry.artifactIds) {
            const changed = await trx
              .updateTable("subtitle_artifacts")
              .set({ path: entry.targetPath })
              .where("id", "=", artifactId)
              .where("media_file_asset_id", "=", evidence.fileAsset.id)
              .where("path", "=", entry.sourcePath)
              .where("superseded_at", "is", null)
              .executeTakeFirst();
            if (Number(changed.numUpdatedRows) !== 1)
              renameConflict(
                applicationMessage("apiMessage.a_subtitle_binding_changed_before_931995d498")
              );
          }
        }
        await new OwnershipGraph(trx).ingestLibraryFile(
          evidence.fileAsset.id,
          media.targetPath,
          identity
        );
        if (evidence.periodicalArchive)
          await recordPeriodicalArchive(trx, this.runtime.workbench.roots(), evidence);
        const representations = evidence.rootMove
          ? await this.completeRootMove(trx, evidence)
          : null;
        await trx
          .insertInto("events")
          .values({
            id: randomUUID(),
            type: "library.renamed",
            occurred_at: nowIso(),
            correlation_id: planId,
            resource_ref: evidence.resourceRef,
            job_id: null,
            payload: JSON.stringify({
              planId,
              fileAssetId: evidence.fileAsset.id,
              actorUserId: operation.actor_id,
              files: evidence.files.map((file) => ({
                from: renditionRenameTarget(evidence)
                  ? path
                      .relative(
                        parseStoredMusicBindings(evidence.bindings).root.path,
                        file.sourcePath
                      )
                      .split(path.sep)
                      .join("/")
                  : file.sourcePath,
                to: renditionRenameTarget(evidence)
                  ? path
                      .relative(
                        parseStoredMusicBindings(evidence.bindings).root.path,
                        file.targetPath
                      )
                      .split(path.sep)
                      .join("/")
                  : file.targetPath,
                sha256: file.sha256,
              })),
              ...(evidence.rootMove && representations
                ? {
                    rootMove: {
                      targetRootFolderId: evidence.rootMove.targetRootFolderId,
                      ...representations,
                    },
                  }
                : {}),
            }),
          })
          .execute();
        if (actorBoundRename(evidence)) {
          await this.assertExecution(context, trx, evidence);
          await this.musicAuthority(trx, actorId ?? operation.actor_id, false);
        }
        if (
          musicJournal &&
          JSON.stringify(await readMusicRenameJournal(trx, evidence, true)) !==
            JSON.stringify(musicJournal)
        )
          renameConflict(
            applicationMessage("apiMessage.music_target_receipt_changed_during_4349376945")
          );
        if (musicJournal && Number((await complete()).numUpdatedRows) !== 1)
          renameConflict(
            applicationMessage("apiMessage.music_rename_recovery_was_retired_ed732ffe7d")
          );
        if (musicJournal) {
          const current = JSON.parse(await this.currentBindings(trx, evidence)) as {
            ownership: unknown;
          };
          const reviewed = JSON.parse(evidence.bindings) as { ownership: unknown };
          if (JSON.stringify(current.ownership) !== JSON.stringify(reviewed.ownership))
            renameConflict(
              applicationMessage("apiMessage.music_ownership_changed_during_metadata_1ab5a7f07b")
            );
        }
      })
    );
    return { planId, status: "completed" };
  }
}
