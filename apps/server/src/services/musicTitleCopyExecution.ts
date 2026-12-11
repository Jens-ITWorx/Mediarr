import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { FileAssetRepository } from "@mediarr/domain";
import { EventLog, type DomainEvent, type JobContext } from "@mediarr/jobs";
import { assertCapability } from "@mediarr/effects";
import { spawnFfmpeg } from "@mediarr/audiobooks";
import {
  ImportExecutor,
  handoffOwnedFileHandle,
  StagedDerivationJournal,
  captureTargetContainment,
  containPath,
  editOwnedFlacTitle,
  editOwnedMp3Tags,
  readMp3Preservation,
  assertMp3TagsPreserved,
  musicCopyKind,
  flacCopyTagEntries,
  partialPathFor,
  planImport,
  readCompletedImportReceipt,
  readFlacPreservation,
  readFlacPreservationHandle,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  type DerivationExecutionOwner,
  type FlacToolRunner,
  type Mp3ToolRunner,
  type ImportPlan,
  type TargetContainmentEvidence,
  OwnershipGraph,
} from "@mediarr/storage";
import {
  musicTitleCopyJobSchema,
  musicTitleCopyRecoveryJobSchema,
  musicTitleCopyBindingsSchema,
  musicTitleCopyReceiptSchema as receiptSchema,
  readMusicTitleCopyBindings,
  readMusicTitleCopyCandidate,
  type CopyRuntime,
} from "./musicTitleCopy.js";
import {
  musicRenditionTagCopyOriginSchema,
  musicTitleCopyMetadataSchema,
} from "./musicTitleCopyContracts.js";
import { createMusicRenditionStageOwnership } from "./musicRenditionStageOwnership.js";
import { admitMusicTrackFileWrite, authorizeMusicTrackFileMutation } from "./musicTrackFiles.js";

const conflict = (reason: string) => new AppError(ErrorCode.CONFLICT, reason, 409);
const native: FlacToolRunner = (tool, args, options) => spawnFfmpeg(tool)(args, options);

/** Paired with destructive Executor admission under the original's inventory lock. */
export async function hasCompetingTitleCopyMutation(
  db: Db,
  paths: string[],
  source: { deviceId: string; inode: string },
  ownedPlanIds: string[]
): Promise<boolean> {
  const bounds = sql<boolean>`${sql.join(
    [
      ["o.source_path", 8192],
      ["o.target_path", 8192],
      ["o.expected", 64_000],
    ].map(([column, limit]) =>
      isPostgresDb(db)
        ? sql<boolean>`octet_length(coalesce(${sql.ref(String(column))}, '')) <= ${limit}`
        : sql<boolean>`length(cast(coalesce(${sql.ref(String(column))}, '') as blob)) <= ${limit}`
    ),
    sql` and `
  )}`;
  let query = db
    .selectFrom("file_operations as o")
    .innerJoin("import_plans as p", "p.id", "o.plan_id")
    .select([
      "o.kind",
      sql<string | null>`case when ${bounds} then o.source_path else null end`.as("source_path"),
      sql<string | null>`case when ${bounds} then o.target_path else null end`.as("target_path"),
      sql<string | null>`case when ${bounds} then o.expected else null end`.as("expected"),
    ])
    .where("p.status", "in", ["planned", "executing"])
    .where("o.state", "in", ["pending", "in_progress"])
    .where("o.kind", "in", ["hardlink", "recycle", "unlink", "place"])
    .orderBy("o.id")
    .limit(129);
  if (ownedPlanIds.length) query = query.where("o.plan_id", "not in", ownedPlanIds);
  const rows = await query.execute();
  if (rows.length > 128) return true;
  const normalized = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const candidates = new Set(paths.map(normalized));
  for (const row of rows) {
    if (!row.expected) return true;
    if (
      [row.source_path, row.target_path].some((value) => value && candidates.has(normalized(value)))
    )
      return true;
    let expectation: { sourceDevice?: unknown; sourceInode?: unknown; placeMode?: unknown };
    try {
      expectation = JSON.parse(row.expected);
    } catch {
      return true;
    }
    if (!expectation || typeof expectation !== "object") return true;
    if (row.kind === "place" && expectation.placeMode === "partial") continue;
    if (typeof expectation.sourceDevice !== "string" || typeof expectation.sourceInode !== "string")
      return true;
    if (expectation.sourceDevice === source.deviceId && expectation.sourceInode === source.inode)
      return true;
  }
  return false;
}

/** Physical work and receipt-only recovery share the same immutable Music scope and lease fence. */
export async function executeMusicTitleCopy(
  db: Db,
  runtime: CopyRuntime,
  job: JobContext,
  options: { recovery?: boolean; runner?: FlacToolRunner; mp3Runner?: Mp3ToolRunner } = {}
) {
  const request = options.recovery
    ? musicTitleCopyRecoveryJobSchema.parse(job.payload)
    : musicTitleCopyJobSchema.parse(job.payload);
  const bound = musicTitleCopyJobSchema.parse({
    version: request.version,
    ...(request.version === 2
      ? { kind: request.kind, representationId: request.representationId }
      : {}),
    ...(request.mode ? { mode: request.mode } : {}),
    albumId: request.albumId,
    editionId: request.editionId,
    trackId: request.trackId,
    fileId: request.fileId,
    actorUserId: request.actorUserId,
    expectedRevision: request.expectedRevision,
    token: request.token,
  });
  const id = `flac-title-${bound.token}`;
  const jobType = options.recovery ? "music.title-copy-recover" : "music.title-copy";
  if (!job.assertActive) throw conflict("Title correction requires a current durable job");
  if (process.platform !== "linux")
    throw conflict("Descriptor-owned title correction requires Linux");
  if (
    options.recovery &&
    request !== bound &&
    "derivationId" in request &&
    request.derivationId !== id
  )
    throw conflict("Recovery does not match the reviewed copy");
  let owner: DerivationExecutionOwner | undefined;
  const ownedPlanIds: string[] = [];
  let containment: TargetContainmentEvidence[] = [];
  const assertJob = async (trx: Db) => {
    job.signal.throwIfAborted();
    await job.assertActive!(trx);
    const row = await trx
      .selectFrom("jobs")
      .select(["worker_id", "execution_generation"])
      .where("id", "=", job.jobId)
      .where("type", "=", jobType)
      .where("resource_ref", "=", `album:${bound.albumId}`)
      .where("correlation_id", "=", job.correlationId)
      .where("payload", "=", JSON.stringify(request))
      .where("status", "=", "running")
      .where("cancel_requested", "=", 0)
      .executeTakeFirst();
    if (
      !row?.worker_id ||
      row.execution_generation < 1 ||
      (owner && (row.worker_id !== owner.owner || row.execution_generation !== owner.generation))
    )
      throw conflict("Title-copy job ownership changed");
    owner ??= {
      jobId: job.jobId,
      owner: row.worker_id,
      generation: row.execution_generation,
      token: randomUUID(),
    };
  };
  const current = async (trx: Db) => {
    await assertJob(trx);
    await authorizeMusicTrackFileMutation(
      trx,
      runtime,
      bound.actorUserId,
      true,
      "music.title-copy"
    );
    const view = await readMusicTitleCopyCandidate(trx, runtime, bound, id, { sealed: true });
    if (
      view.dto.status !== "ready" ||
      view.data.revision !== bound.expectedRevision ||
      view.token !== bound.token ||
      view.derivationId !== id ||
      !view.review ||
      !view.targetPath ||
      !view.data.root
    )
      throw conflict(view.dto.reason ?? "Title-copy review changed");
    await assertJob(trx);
    return view;
  };
  const ownedStage =
    bound.version === 2
      ? createMusicRenditionStageOwnership({
          request: bound,
          owner: () => owner,
          recovery: options.recovery === true,
          assertCurrent: async (trx) => {
            await assertJob(trx);
            await authorizeMusicTrackFileMutation(
              trx,
              runtime,
              bound.actorUserId,
              true,
              "music.title-copy"
            );
            await assertJob(trx);
          },
        })
      : undefined;
  const admitted = <T>(trx: Db, work: (tx: Db) => Promise<T>) =>
    admitMusicTrackFileWrite(trx, bound, work, ownedStage ? { ownedStage } : { derivationId: id });
  const withWrite = <T>(trx: Db, derivationId: string, work: () => Promise<T>) => {
    if (derivationId !== id) throw conflict("Title-copy journal scope changed");
    return admitted(trx, work);
  };
  const initial = await admitted(db, current);
  const origin =
    bound.version === 2
      ? musicRenditionTagCopyOriginSchema.parse({
          receiptChain:
            "bindings" in initial.data.ownership
              ? initial.data.ownership.bindings?.receiptChain
              : undefined,
          sourceReceipt:
            "sourceReceipt" in initial.data.ownership
              ? initial.data.ownership.sourceReceipt
              : undefined,
        })
      : null;
  const sourcePath = initial.data.file.path,
    targetPath = initial.targetPath!;
  const stagePath = path.join(
    path.dirname(sourcePath),
    `.mediarr-${id}${bound.mode === "mp3-tags" ? ".mp3" : ".flac"}`
  );
  const source = initial.review!.source;
  const reviewedTags =
    initial.review!.version !== 1 ? initial.review!.tags : { title: initial.review!.title };
  const derivationKind = musicCopyKind(bound.mode);
  const physical = async () => {
    job.signal.throwIfAborted();
    for (const witness of containment)
      if (!(await verifyTargetContainment(witness)))
        throw conflict("Music library containment changed");
    await containPath(sourcePath, [initial.data.root!]);
    const now = await lstat(sourcePath, { bigint: true });
    if (
      !now.isFile() ||
      String(now.dev) !== source.identity.deviceId ||
      String(now.ino) !== source.identity.inode ||
      Number(now.size) !== source.identity.sizeBytes ||
      Number(now.nlink) !== 1 ||
      String(now.mtimeNs) !== source.mtimeNs ||
      String(now.ctimeNs) !== source.ctimeNs
    )
      throw conflict("Original FLAC changed after review");
  };
  const paths = [sourcePath, stagePath, partialPathFor(stagePath), targetPath];
  if (!initial.containment) throw conflict("Original library-containment inspection is missing");
  if (options.recovery) {
    const archived = await new StagedDerivationJournal(db, {
      guardWrite: async () => {
        throw conflict("Read-only recovery preview");
      },
    }).read(id);
    const bindings = readMusicTitleCopyBindings(archived.intent);
    if (JSON.stringify(bindings.request) !== JSON.stringify(bound))
      throw conflict("Recovery bindings changed");
    containment = bindings.containment;
  } else {
    containment = [initial.containment];
    await physical();
    for (const filePath of paths.slice(1)) {
      await containPath(filePath, [initial.data.root!]);
      containment.push(await captureTargetContainment(initial.data.root!.path, filePath));
    }
  }
  if (
    containment.length !== paths.length ||
    containment.some(
      (witness, index) =>
        witness.targetPath !== path.resolve(paths[index]!) ||
        witness.rootPath !== initial.containment!.rootPath ||
        witness.rootRealPath !== initial.containment!.rootRealPath ||
        witness.rootDeviceId !== initial.containment!.rootDeviceId ||
        witness.rootInode !== initial.containment!.rootInode
    )
  )
    throw conflict("Title-copy containment bindings changed");
  const fullSource = async () => {
    await physical();
    const now = await sourceContentSnapshot(sourcePath, source.identity, job.signal);
    if (
      now.sha256 !== source.sha256 ||
      now.mtimeNs !== source.mtimeNs ||
      now.ctimeNs !== source.ctimeNs
    )
      throw conflict("Original FLAC content changed after review");
  };
  const guard = async (trx: Db, derivationId: string) => {
    if (derivationId !== id) throw conflict("Title-copy journal scope changed");
    await admitted(trx, async (tx) => {
      await current(tx);
      await physical();
      if (await hasCompetingTitleCopyMutation(tx, paths, source.identity, ownedPlanIds))
        throw conflict("An unresolved file mutation owns a title-copy path");
      const registrations = await tx
        .selectFrom("file_assets")
        .select("id")
        .where("path", "in", [stagePath, partialPathFor(stagePath), targetPath])
        .execute();
      if (registrations.length)
        throw conflict("An artifact path already belongs to the library inventory");
    });
  };
  const journal = new StagedDerivationJournal(db, {
    guardWrite: guard,
    ...(ownedStage ? { withWrite } : {}),
  });
  const authorizeWrite = () =>
    admitted(db, async (trx) => {
      await guard(trx, id);
      const grant = await runtime.authorizeFilesystemMutation(trx, "music.title-copy");
      if (!grant)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.title_copy_filesystem_write_denied_475e5ca05c"),
          503
        );
      assertCapability(grant, "FILESYSTEM_WRITE", "music.title-copy");
      return grant;
    });
  let stage: FileHandle | undefined,
    revision = 0;
  let event: DomainEvent | undefined;
  let metadataAssetId: string | undefined;
  // The final guard runs after the new asset insert. Only that exact transaction-owned asset may pass.
  const metadataGuard = async (trx: Db, derivationId: string) => {
    if (!metadataAssetId) return guard(trx, derivationId);
    if (derivationId !== id) throw conflict("Title-copy metadata scope changed");
    await admitted(trx, async (tx) => {
      await current(tx);
      await physical();
    });
    const rows = await trx
      .selectFrom("file_assets")
      .select(["id", "path"])
      .where("path", "in", [stagePath, partialPathFor(stagePath), targetPath])
      .execute();
    if (rows.length !== 1 || rows[0]!.id !== metadataAssetId || rows[0]!.path !== targetPath)
      throw conflict("Title-copy metadata registration changed");
  };
  const finishJournal = new StagedDerivationJournal(db, {
    guardWrite: metadataGuard,
    ...(ownedStage ? { withWrite } : {}),
  });
  const finish = async (row: Awaited<ReturnType<StagedDerivationJournal["read"]>>) => {
    const frozen = JSON.parse(row.intent);
    const bindings = musicTitleCopyBindingsSchema.parse(frozen.bindings);
    if (
      JSON.stringify(bindings.request) !== JSON.stringify(bound) ||
      JSON.stringify(bindings.containment) !== JSON.stringify(containment) ||
      (bindings.version === 2 && JSON.stringify(bindings.origin) !== JSON.stringify(origin)) ||
      row.stage_path !== stagePath ||
      row.target_path !== targetPath ||
      row.source_file_asset_id !== bound.fileId ||
      row.resource_ref !== `album:${bound.albumId}` ||
      row.kind !== derivationKind ||
      JSON.stringify(frozen.review) !== JSON.stringify(initial.review)
    )
      throw conflict("Placed copy no longer matches its immutable Music intent");
    const sealed = receiptSchema.parse(JSON.parse(row.sealed_evidence!).receipt);
    const receipt = receiptSchema.parse(
      await readCompletedImportReceipt(db, JSON.parse(row.placement_plan!) as ImportPlan)
    );
    if (JSON.stringify(receipt) !== JSON.stringify(sealed))
      throw conflict("Placed copy differs from its sealed receipt");
    await fullSource();
    const derived = await (async () => {
      if (initial.review!.version === 3 || initial.review!.version === 4) {
        const original = await readMp3Preservation(sourcePath, {
          expected: source.identity,
          signal: job.signal,
        });
        if (
          original.sha256 !== source.sha256 ||
          original.mtimeNs !== source.mtimeNs ||
          original.ctimeNs !== source.ctimeNs
        )
          throw conflict("Original MP3 changed before tag verification");
        const placed = await readMp3Preservation(targetPath, {
          expected: receipt,
          signal: job.signal,
        });
        assertMp3TagsPreserved(original, placed, initial.review!.tags);
        return placed;
      }
      const original = await readFlacPreservation(sourcePath, {
        expected: source.identity,
        signal: job.signal,
      });
      if (
        original.sha256 !== source.sha256 ||
        original.mtimeNs !== source.mtimeNs ||
        original.ctimeNs !== source.ctimeNs
      )
        throw conflict("Original FLAC changed before tag verification");
      const reviewedEntries = flacCopyTagEntries(initial.review!, original);
      const placed = await readFlacPreservation(targetPath, {
        expected: receipt,
        signal: job.signal,
      });
      if (
        reviewedEntries.some(
          (entry) =>
            placed.comments?.entries
              .filter(
                (tag) =>
                  tag.slice(0, tag.indexOf("=")).toUpperCase() ===
                  entry.slice(0, entry.indexOf("="))
              )
              .join("\0") !== entry
        )
      )
        throw conflict("Placed FLAC content changed before metadata registration");
      return placed;
    })();
    if (derived.sha256 !== sealed.sha256)
      throw conflict("Placed copy differs from its sealed content");
    const checkPlaced = async () => {
      await physical();
      const now = await lstat(targetPath, { bigint: true });
      if (
        !now.isFile() ||
        String(now.dev) !== sealed.deviceId ||
        String(now.ino) !== sealed.inode ||
        Number(now.size) !== sealed.sizeBytes ||
        Number(now.nlink) !== 1 ||
        String(now.mtimeNs) !== derived.mtimeNs ||
        String(now.ctimeNs) !== derived.ctimeNs
      )
        throw conflict("Placed FLAC identity changed before metadata registration");
    };
    await finishJournal.completeMetadata(id, row.revision, owner!, async (trx) => {
      await current(trx);
      await checkPlaced();
      const observedAt = nowIso();
      const info = {
        musicAudioInspection: {
          ...initial.data.file.inspection!,
          observedAt,
          // MusicBrainz ids are proven by the copy metadata below, not by the probe inspection.
          tags: {
            ...initial.data.file.inspection!.tags,
            ...Object.fromEntries(
              Object.entries(reviewedTags).filter(
                ([key]) => key in initial.data.file.inspection!.tags
              )
            ),
          },
        },
        musicAudioInspectionSource: {
          version: 1,
          sha256: derived.sha256,
          sizeBytes: derived.identity.sizeBytes,
          mtime: new Date(Number(BigInt(derived.mtimeNs) / 1_000_000n)).toISOString(),
          mtimeNs: derived.mtimeNs,
          ctimeNs: derived.ctimeNs,
          deviceId: derived.identity.deviceId,
          inode: derived.identity.inode,
          linkCount: 1,
        },
        musicTitleCopy: musicTitleCopyMetadataSchema.parse({
          ...(bound.version === 2
            ? {
                version: 2,
                kind: "music-rendition",
                representationId: bound.representationId,
                origin,
              }
            : { version: 1 }),
          derivationId: id,
          originalFileId: bound.fileId,
          originalSha256: source.sha256,
          derivedSha256: derived.sha256,
          ...reviewedTags,
          ...(bound.mode === "tags" &&
          ["title", "album", "discNumber", "trackNumber"].some((key) => !(key in reviewedTags))
            ? { partial: true }
            : {}),
          ...(bound.mode ? { mode: bound.mode } : {}),
          tool: initial.review!.version === 3 || initial.review!.version === 4 ? "jamp3 0.6.1" : "metaflac 1.4.2",
          originalRetained: true,
          observedAt,
        }),
      };
      const asset = await new FileAssetRepository(trx).upsertByPath(
        {
          path: targetPath,
          ...(await statIdentity(targetPath)),
          mediaInfo: info,
        },
        { requireFresh: true }
      );
      metadataAssetId = asset.id;
      if (bound.version === 1) {
        await trx
          .insertInto("track_file_mappings")
          .values({ track_id: bound.trackId, file_asset_id: asset.id })
          .execute();
        await trx
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: asset.id,
            album_identity_id: bound.albumId,
            edition_id: bound.editionId,
            revision: randomUUID(),
            updated_at: observedAt,
          })
          .execute();
      }
      // Ownership reconciliation is part of this transaction, not a best-effort post-commit job.
      await new OwnershipGraph(trx).observeFile(
        targetPath,
        { ownerKind: "library", ownerRef: asset.id },
        await statIdentity(targetPath)
      );
      event = await new EventLog(trx).append("music.title-copied", {
        resourceRef: `album:${bound.albumId}`,
        correlationId: job.correlationId,
        jobId: job.jobId,
        payload: {
          albumId: bound.albumId,
          editionId: bound.editionId,
          trackId: bound.trackId,
          originalFileId: bound.fileId,
          derivedFileId: asset.id,
          derivationId: id,
          actorUserId: bound.actorUserId,
          jobId: job.jobId,
          originalRetained: true,
          ...(bound.version === 2 ? { representationId: bound.representationId } : {}),
          ...(bound.mode ? { mode: bound.mode } : {}),
        },
      });
      await checkPlaced();
      return asset.id;
    });
    return {
      derivationId: id,
      originalFileId: bound.fileId,
      derivedFileId: metadataAssetId!,
      originalRetained: true,
      ...(bound.version === 2 ? { representationId: bound.representationId } : {}),
    };
  };
  try {
    await fullSource();
    if (options.recovery) {
      const row = await journal.read(id);
      if (!("revision" in request) || row.revision !== request.revision)
        throw conflict("Recovery review changed");
      const previous = row.execution_job_id
        ? await db
            .selectFrom("jobs")
            .select("status")
            .where("id", "=", row.execution_job_id)
            .executeTakeFirst()
        : null;
      if (previous && ["queued", "running"].includes(previous.status))
        throw conflict("Prior copy execution is still active");
      const recovered = await journal.claimPlacedRecovery(id, row.revision, owner!);
      revision = recovered.revision;
      const result = await finish(recovered);
      if (event) await runtime.events.publishCommitted(event).catch(() => {});
      return result;
    }
    const runner = options.runner ?? native;
    if (initial.review!.version !== 3 && initial.review!.version !== 4) {
      for (const tool of ["flac", "metaflac"] as const) {
        const result = await runner(tool, ["--version"], {
          signal: job.signal,
          timeoutMs: 10_000,
          maxOutputBytes: 4096,
        });
        if (result.code !== 0 || result.stdout.trim() !== `${tool} 1.4.2`)
          throw conflict("Title correction requires the pinned Xiph1.4.2 tools");
      }
      const original = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await readFlacPreservationHandle(original, {
          expected: source.identity,
          signal: job.signal,
        });
        if (
          opened.sha256 !== source.sha256 ||
          opened.mtimeNs !== source.mtimeNs ||
          opened.ctimeNs !== source.ctimeNs
        )
          throw conflict("Original FLAC changed before native validation");
        const result = await runner(
          "flac",
          ["--test", "--silent", `/proc/${process.pid}/fd/${original.fd}`],
          { signal: job.signal, timeoutMs: 120_000, maxOutputBytes: 64 * 1024 }
        );
        if (result.code !== 0) throw conflict("Original FLAC failed native codec validation");
      } finally {
        await original.close();
      }
    }
    await fullSource();
    for (const filePath of [stagePath, partialPathFor(stagePath), targetPath]) {
      const existing = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (existing)
        throw conflict("A title-copy artifact already exists; review before continuing");
    }
    const plan = await planImport({
      probeCapabilities: false,
      correlationId: job.correlationId,
      files: [{ sourcePath, targetPath: stagePath, sourceContentSha256: source.sha256 }],
      preserveSource: true,
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    });
    plan.captureTargetIdentity = true;
    ownedPlanIds.push(plan.id);
    const handoffStage = async (
      from: string,
      to: string,
      expected: Parameters<typeof handoffOwnedFileHandle>[2]
    ) => {
      if (
        !stage ||
        !(
          (from === partialPathFor(stagePath) && to === stagePath) ||
          (from === stagePath && to === targetPath)
        )
      )
        throw conflict("Retained descriptor move scope changed");
      stage = await handoffOwnedFileHandle(stage, to, expected);
    };
    const copyExecutor = new ImportExecutor(db, {
      stagedDerivationId: id,
      afterFreshSourceRetired: handoffStage,
      freshCopyContainment: containment[1]!,
      dialect: isPostgresDb(db) ? "postgres" : "sqlite",
      authorizeWrite,
      signal: job.signal,
      requireFreshArtifacts: true,
      guardJournalWrite: async (trx, planId) => {
        if (planId !== plan.id) throw conflict("Copy plan scope changed");
        await guard(trx, id);
      },
      verifyTarget: async (candidatePath) => {
        if (
          ![path.dirname(stagePath), stagePath, partialPathFor(stagePath)].includes(candidatePath)
        )
          return false;
        await physical();
        return true;
      },
      onFreshArtifactCreated: async (artifact) => {
        if (
          artifact.planId !== plan.id ||
          artifact.sourcePath !== sourcePath ||
          artifact.path !== partialPathFor(stagePath)
        )
          throw conflict("Exclusive copy artifact scope changed");
        const row = await journal.recordCreated(id, revision, owner!, artifact.identity);
        revision = row.revision;
        stage = artifact.handle;
      },
    });
    await copyExecutor.createPlan(plan, (trx) =>
      journal.materialize(trx, {
        id,
        kind: derivationKind,
        resourceRef: `album:${bound.albumId}`,
        requestKey: id,
        sourceFileAssetId: bound.fileId,
        copyPlanId: plan.id,
        copyPlan: plan,
        stagePath,
        targetPath,
        intent: initial.review,
        bindings:
          bound.version === 2
            ? { version: 2, kind: "music-rendition", request: bound, containment, origin }
            : { version: 1, request: bound, containment },
      })
    );
    revision = (await journal.claimCopy(id, 0, owner!)).revision;
    const copied = await copyExecutor.execute(plan.id);
    if (copied.status !== "completed" || !stage)
      throw conflict("Exclusive original-preserving copy requires review");
    revision = (
      await journal.recordCopied(id, revision, owner!, await readCompletedImportReceipt(db, plan))
    ).revision;
    const sealed =
      initial.review!.version === 3 || initial.review!.version === 4
        ? await editOwnedMp3Tags({
            db,
            journal,
            id,
            revision,
            owner: owner!,
            stage,
            runner: options.mp3Runner ?? spawnFfmpeg("ffmpeg"),
            authorizeWrite,
            signal: job.signal,
          })
        : await editOwnedFlacTitle({
            db,
            journal,
            id,
            revision,
            owner: owner!,
            stage,
            runner,
            authorizeWrite,
            signal: job.signal,
          });
    revision = sealed.derivation.revision;
    const evidence = receiptSchema.parse(JSON.parse(sealed.derivation.sealed_evidence!).receipt);
    await job.setPhase("placing corrected copy");
    const placement = await planImport({
      probeCapabilities: false,
      correlationId: job.correlationId,
      files: [
        { sourcePath: stagePath, targetPath, sourceContentSha256: evidence.sha256, role: "media" },
      ],
      preserveSource: false,
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    });
    placement.captureTargetIdentity = true;
    ownedPlanIds.push(placement.id);
    placement.files[0]!.sourceLinkCount = 1;
    const placementExecutor = new ImportExecutor(db, {
      stagedDerivationId: id,
      afterFreshSourceRetired: handoffStage,
      dialect: isPostgresDb(db) ? "postgres" : "sqlite",
      authorizeWrite,
      signal: job.signal,
      requireFreshArtifacts: true,
      anchorMoveParents: true,
      guardJournalWrite: async (trx, planId) => {
        if (planId !== placement.id) throw conflict("Placement plan scope changed");
        await guard(trx, id);
      },
      verifyTarget: async (candidatePath) => {
        if (![path.dirname(targetPath), targetPath].includes(candidatePath)) return false;
        await physical();
        return true;
      },
    });
    await placementExecutor.createPlan(placement, async (trx) => {
      revision = (await journal.materializePlacement(trx, id, revision, owner!, placement))
        .revision;
    });
    if ((await placementExecutor.execute(placement.id)).status !== "completed")
      throw conflict("Sealed placement requires review");
    const placed = await journal.recordPlaced(id, revision, owner!);
    revision = placed.revision;
    const result = await finish(placed);
    if (event) await runtime.events.publishCommitted(event).catch(() => {});
    return result;
  } catch (error) {
    // Stale/cancelled owners cannot record late outcomes. Durable phases remain recoverable evidence.
    metadataAssetId = undefined;
    const row = await journal.read(id).catch(() => null);
    if (row && row.execution_token === owner?.token && row.phase !== "completed") {
      await journal
        .retainForReview(
          id,
          row.revision,
          owner!,
          "Title-copy execution stopped; original retained and artifacts require review"
        )
        .catch(() => {});
    }
    throw error;
  } finally {
    await stage?.close();
  }
}
