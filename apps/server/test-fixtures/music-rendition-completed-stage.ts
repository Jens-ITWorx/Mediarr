import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lstat, open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { musicAudioInspectionSchema } from "@mediarr/contracts";
import { nowIso } from "@mediarr/database";
import { FileAssetRepository } from "@mediarr/domain";
import {
  ImportExecutor,
  OwnershipGraph,
  flacTagCopyReviewSchema,
  planImport,
  readCompletedImportReceipt,
  sourceContentSnapshot,
  statIdentity,
  StagedDerivationJournal,
  verifyTargetContainment,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { musicTitleCopyMetadataSchema } from "../src/services/musicTitleCopyContracts.js";
import { createUnstartedMusicDesiredStage } from "./music-rendition-unstarted-stage.js";
import type { createMusicDesiredFixture } from "./music-rendition-desired.js";

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Real synthetic V2 copy/seal/move/metadata journals; bytes are not valid FLAC. */
export async function createCompletedMusicDesiredStage(
  f: Awaited<ReturnType<typeof createMusicDesiredFixture>>
) {
  const stage = await createUnstartedMusicDesiredStage(
    f,
    "completed synthetic Music tag copy",
    async ({ sourceSnapshot, trackId }) => {
      const catalog = await f.db
        .selectFrom("tracks as track")
        .innerJoin("album_editions as edition", "edition.id", "track.album_edition_id")
        .innerJoin("album_groups as album", "album.identity_id", "edition.album_group_identity_id")
        .select([
          "track.title as title",
          "track.disc_number as discNumber",
          "track.track_number as trackNumber",
          "album.title as album",
        ])
        .where("track.id", "=", trackId)
        .where("edition.id", "=", f.target.editionId)
        .where("album.identity_id", "=", f.target.albumIdentityId)
        .executeTakeFirstOrThrow();
      return flacTagCopyReviewSchema.parse({
        version: 2,
        tags: {
          title: catalog.title,
          album: catalog.album,
          discNumber: catalog.discNumber,
          trackNumber: catalog.trackNumber,
        },
        source: {
          sha256: sourceSnapshot.sha256,
          mtimeNs: sourceSnapshot.mtimeNs,
          ctimeNs: sourceSnapshot.ctimeNs,
          identity: sourceSnapshot.identity,
        },
      });
    }
  );
  const review = stage.review;
  if (!review) throw new Error("Completed-stage fixture omitted its canonical review");
  const storedIntent = JSON.parse(stage.row.intent) as { review?: unknown };
  if (!isDeepStrictEqual(storedIntent.review, review))
    throw new Error("Completed-stage review differs from the materialized intent review");
  const owner = {
    jobId: randomUUID(),
    owner: "synthetic-music-completed-stage",
    token: randomUUID(),
    generation: 1,
  };
  let revision = 0;
  let mutationHandle: FileHandle | undefined;
  const journal = new StagedDerivationJournal(f.db, {
    guardWrite: async (_trx, derivationId) => {
      if (derivationId !== stage.id)
        throw new Error("Completed-stage fixture derivation scope changed");
    },
  });
  const copyExecutor = new ImportExecutor(f.db, {
    stagedDerivationId: stage.id,
    authorizeWrite: testWriteAuthorizer(),
    requireFreshArtifacts: true,
    guardJournalWrite: async (trx, planId) => {
      if (planId !== stage.copyPlanId)
        throw new Error("Completed-stage fixture copy journal scope changed");
      const row = await journal.read(stage.id, trx);
      if (row.copy_plan_id !== planId)
        throw new Error("Completed-stage fixture copy derivation scope changed");
    },
  });
  try {
    revision = (await journal.claimCopy(stage.id, revision, owner)).revision;
    const copiedReport = await copyExecutor.execute(stage.copyPlanId);
    if (copiedReport.status !== "completed")
      throw new Error("Completed-stage fixture copy did not complete");
    const copied = await readCompletedImportReceipt(f.db, stage.copyPlan);
    const copiedSnapshot = await sourceContentSnapshot(stage.stagePath);
    const copiedStat = await lstat(stage.stagePath, { bigint: true });
    if (
      !copiedStat.isFile() ||
      String(copiedStat.dev) !== copied.deviceId ||
      String(copiedStat.ino) !== copied.inode ||
      Number(copiedStat.size) !== copied.sizeBytes ||
      Number(copiedStat.nlink) !== 1 ||
      copiedSnapshot.sha256 !== copied.sha256 ||
      copied.sha256 !== stage.sourceReceipt.sha256
    )
      throw new Error("Completed-stage fixture copy differs from its actual import receipt");
    // The zero-size identity is an explicit synthetic ledger checkpoint reconstructed from the
    // actual completed-copy receipt. It does not attest to exclusive creation or a native callback.
    revision = (
      await journal.recordCreated(stage.id, revision, owner, {
        deviceId: copied.deviceId,
        inode: copied.inode,
        type: "file",
        sizeBytes: 0,
        linkCount: 1,
      })
    ).revision;
    revision = (await journal.recordCopied(stage.id, revision, owner, { ...copied, linkCount: 1 }))
      .revision;
    revision = (await journal.beginMutation(stage.id, revision, owner)).revision;

    mutationHandle = await open(stage.stagePath, "r+");
    const ownedStat = await mutationHandle.stat({ bigint: true });
    const pathStat = await lstat(stage.stagePath, { bigint: true });
    const createdIdentity = JSON.parse((await journal.read(stage.id)).created_identity!) as {
      deviceId: string;
      inode: string;
      sizeBytes: number;
    };
    if (
      !ownedStat.isFile() ||
      !pathStat.isFile() ||
      String(ownedStat.dev) !== copied.deviceId ||
      String(ownedStat.ino) !== copied.inode ||
      String(pathStat.dev) !== copied.deviceId ||
      String(pathStat.ino) !== copied.inode ||
      Number(ownedStat.size) !== copied.sizeBytes ||
      Number(pathStat.size) !== copied.sizeBytes ||
      Number(ownedStat.nlink) !== 1 ||
      Number(pathStat.nlink) !== 1 ||
      createdIdentity.deviceId !== copied.deviceId ||
      createdIdentity.inode !== copied.inode ||
      copied.sizeBytes < 1
    )
      throw new Error("Completed-stage fixture no longer matches its receipt-bound stage");
    const bytes = Buffer.alloc(copied.sizeBytes);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await mutationHandle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) throw new Error("Synthetic stage copy ended unexpectedly");
      offset += read.bytesRead;
    }
    bytes[0] = bytes[0]! ^ 0xff;
    let written = 0;
    while (written < bytes.length) {
      const result = await mutationHandle.write(bytes, written, bytes.length - written, written);
      if (result.bytesWritten === 0) throw new Error("Synthetic stage mutation made no progress");
      written += result.bytesWritten;
    }
    await mutationHandle.sync();
    const sealedSnapshot = await sourceContentSnapshot(stage.stagePath);
    if (
      sealedSnapshot.identity.deviceId !== createdIdentity.deviceId ||
      sealedSnapshot.identity.inode !== createdIdentity.inode ||
      sealedSnapshot.identity.sizeBytes !== copied.sizeBytes ||
      sealedSnapshot.sha256 === copied.sha256
    )
      throw new Error("Synthetic mutation changed stage identity or failed to change its bytes");
    await mutationHandle.close();
    mutationHandle = undefined;
    const proof = {
      kind: "flac_tags_v2",
      tool: "metaflac",
      toolVersion: "1.4.2",
      tagsDigest: sha256(review.tags),
      metadataDigest: sha256({ fixture: "synthetic metadata ledger proof", tags: review.tags }),
      commentsDigest: sha256({ fixture: "synthetic comments ledger proof", tags: review.tags }),
      audio: { fixture: "synthetic ledger proof" },
    };
    revision = (
      await journal.recordSealed(stage.id, revision, owner, {
        version: 1,
        receipt: { ...sealedSnapshot.identity, sha256: sealedSnapshot.sha256 },
        sourceSha256: copied.sha256,
        proof,
      })
    ).revision;

    const placementPlan = await planImport({
      probeCapabilities: false,
      correlationId: randomUUID(),
      files: [
        {
          sourcePath: stage.stagePath,
          targetPath: stage.targetPath,
          role: "media",
          sourceContentSha256: sealedSnapshot.sha256,
        },
      ],
      preserveSource: false,
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    });
    placementPlan.captureTargetIdentity = true;
    placementPlan.files[0]!.sourceLinkCount = 1;
    const plannedFile = placementPlan.files[0]!;
    if (plannedFile.strategy !== "move" || plannedFile.crossDevice)
      throw new Error("Completed-stage fixture placement must be a same-device move");
    let placing: Awaited<ReturnType<typeof journal.read>> | undefined;
    const placementExecutor = new ImportExecutor(f.db, {
      stagedDerivationId: stage.id,
      authorizeWrite: testWriteAuthorizer(),
      requireFreshArtifacts: true,
      anchorMoveParents: true,
      guardJournalWrite: async (trx, planId) => {
        if (planId !== placementPlan.id)
          throw new Error("Completed-stage fixture placement journal scope changed");
        const row = await journal.read(stage.id, trx);
        if (row.placement_plan_id !== planId)
          throw new Error("Completed-stage fixture placement derivation scope changed");
      },
      verifyTarget: async (candidatePath) =>
        [path.dirname(stage.targetPath), stage.targetPath].includes(path.resolve(candidatePath)) &&
        verifyTargetContainment(stage.bindings.containment[3]!),
    });
    await placementExecutor.createPlan(placementPlan, async (trx) => {
      placing = await journal.materializePlacement(trx, stage.id, revision, owner, placementPlan);
    });
    if (!placing) throw new Error("Completed-stage fixture placement was not journaled");
    revision = placing.revision;
    const placedReport = await placementExecutor.execute(placementPlan.id);
    if (placedReport.status !== "completed")
      throw new Error("Completed-stage fixture placement did not complete");
    const placed = await journal.recordPlaced(stage.id, revision, owner);
    revision = placed.revision;

    const completed = await journal.completeMetadata(stage.id, revision, owner, async (trx) => {
      const stat = await lstat(stage.targetPath, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n)
        throw new Error("Completed-stage fixture target is not an exclusive regular file");
      const identity = await statIdentity(stage.targetPath);
      const observedAt = nowIso();
      const derivedSnapshot = await sourceContentSnapshot(stage.targetPath);
      const placementReceipt = JSON.parse(placed.placement_receipt!) as {
        type: string;
        deviceId: string;
        inode: string;
        sizeBytes: number;
        sha256: string;
        linkCount: number;
      };
      if (
        placementReceipt.type !== "file" ||
        placementReceipt.deviceId !== identity.deviceId ||
        placementReceipt.inode !== identity.inode ||
        placementReceipt.sizeBytes !== identity.sizeBytes ||
        placementReceipt.linkCount !== identity.linkCount ||
        derivedSnapshot.identity.deviceId !== String(stat.dev) ||
        derivedSnapshot.identity.inode !== String(stat.ino) ||
        derivedSnapshot.sha256 !== placementReceipt.sha256 ||
        derivedSnapshot.identity.sizeBytes !== placementReceipt.sizeBytes ||
        derivedSnapshot.identity.linkCount !== placementReceipt.linkCount
      )
        throw new Error("Completed-stage fixture target identity changed before registration");
      const inspection = musicAudioInspectionSchema.parse({
        version: 1,
        observedAt,
        technical: {
          container: "flac",
          codec: "flac",
          durationSeconds: 60,
          bitrate: null,
          channels: 2,
          sampleRate: 44100,
          bitsPerSample: 16,
        },
        tags: {
          title: review.tags.title,
          artist: null,
          albumArtist: null,
          album: review.tags.album,
          date: null,
          discNumber: review.tags.discNumber,
          trackNumber: review.tags.trackNumber,
          trackTotal: null,
        },
      });
      const mediaInfo = {
        musicAudioInspection: inspection,
        musicAudioInspectionSource: {
          version: 1,
          sha256: derivedSnapshot.sha256,
          sizeBytes: identity.sizeBytes,
          mtime: identity.mtime,
          mtimeNs: String(stat.mtimeNs),
          ctimeNs: String(stat.ctimeNs),
          deviceId: identity.deviceId,
          inode: identity.inode,
          linkCount: identity.linkCount,
        },
        musicTitleCopy: musicTitleCopyMetadataSchema.parse({
          version: 2,
          kind: "music-rendition",
          representationId: stage.bindings.request.representationId,
          origin: stage.origin,
          derivationId: stage.id,
          originalFileId: stage.sourceFileAssetId,
          originalSha256: stage.sourceReceipt.sha256,
          derivedSha256: derivedSnapshot.sha256,
          ...review.tags,
          mode: "tags",
          tool: "metaflac 1.4.2",
          originalRetained: true,
          observedAt,
        }),
      };
      const asset = await new FileAssetRepository(trx).upsertByPath(
        {
          path: stage.targetPath,
          ...identity,
          mediaInfo,
        },
        { requireFresh: true }
      );
      await new OwnershipGraph(trx).observeFile(
        stage.targetPath,
        { ownerKind: "library", ownerRef: asset.id },
        identity
      );
      return asset.id;
    });
    const derivedFileAssetId = completed.derived_file_asset_id;
    if (!derivedFileAssetId)
      throw new Error("Completed-stage fixture omitted derived asset metadata");
    const row = await journal.read(stage.id);
    return {
      id: stage.id,
      copyPlanId: stage.copyPlanId,
      placementPlanId: placementPlan.id,
      sourceFileAssetId: stage.sourceFileAssetId,
      derivedFileAssetId,
      trackId: stage.trackId,
      bindings: stage.bindings,
      review,
      sourceReceipt: stage.sourceReceipt,
      copied,
      placed: JSON.parse(placed.placement_receipt!),
      sourcePath: stage.sourcePath,
      stagePath: stage.stagePath,
      targetPath: stage.targetPath,
      ownershipCheckpoint: {
        kind: "synthetic-ledger-fact",
        scope: "historical-database-component-proof-only",
        nativeDescriptorQualification: "still-required",
      },
      row,
    };
  } finally {
    await mutationHandle?.close().catch(() => undefined);
  }
}
