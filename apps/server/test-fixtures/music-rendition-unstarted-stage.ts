import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import {
  ImportExecutor,
  StagedDerivationJournal,
  captureTargetContainment,
  isWithin,
  musicCopyKind,
  partialPathFor,
  planImport,
  readMusicReceiptChain,
  sourceContentSnapshot,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import {
  musicTitleCopyBindingsSchema,
  proposedMusicTagCopyName,
} from "../src/services/musicTitleCopyContracts.js";
import type { createMusicDesiredFixture } from "./music-rendition-desired.js";

type StageSourceSnapshot = Awaited<ReturnType<typeof sourceContentSnapshot>>;
type StageSourceReceipt = {
  type: "file";
  deviceId: string;
  inode: string;
  sizeBytes: number;
  sha256: string;
  linkCount: 1;
};

/** Real synthetic import and never-started stage preparation; no native codec evidence. */
export async function createUnstartedMusicDesiredStage<TReview = undefined>(
  f: Awaited<ReturnType<typeof createMusicDesiredFixture>>,
  intentFixture = "never-started synthetic Music tag copy",
  reviewFactory?: (source: {
    sourceSnapshot: StageSourceSnapshot;
    sourceReceipt: StageSourceReceipt;
    trackId: string;
  }) => Promise<TReview> | TReview
) {
  const sourceQuery = () =>
    f.db
      .selectFrom("music_representation_files as mapping")
      .innerJoin(
        "music_representations as representation",
        "representation.id",
        "mapping.representation_id"
      )
      .innerJoin("album_editions as edition", "edition.id", "representation.edition_id")
      .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select(["mapping.file_asset_id", "mapping.track_id", "asset.path"])
      .where("representation.id", "=", f.target.representationId)
      .where("representation.edition_id", "=", f.target.editionId)
      .where("edition.album_group_identity_id", "=", f.target.albumIdentityId)
      .orderBy("mapping.track_id")
      .limit(2);
  let sources = await sourceQuery().execute();
  if (sources.length === 0) {
    const imported = await f.importFile();
    if (imported.status !== "imported")
      throw new Error("Music stage fixture requires its synthetic rendition import");
    sources = await sourceQuery().execute();
  }
  if (sources.length !== 1)
    throw new Error("Music stage fixture requires exactly one rendition source");
  const source = sources[0]!;
  const sourcePath = path.resolve(source.path);
  if (!isWithin(f.directory, sourcePath) || !isWithin(f.library, sourcePath))
    throw new Error("Music stage fixture source escaped its disposable library");

  const chain = await readMusicReceiptChain(f.db, source.file_asset_id, {
    scope: {
      version: 2,
      albumId: f.target.albumIdentityId,
      editionId: f.target.editionId,
      representationId: f.target.representationId,
      trackId: source.track_id,
    },
  });
  if (!chain || chain.currentPath !== source.path)
    throw new Error("Music stage fixture source lacks its exact rendition receipt chain");
  const snapshot = await sourceContentSnapshot(sourcePath);
  if (
    snapshot.identity.type !== "file" ||
    snapshot.identity.linkCount !== 1 ||
    snapshot.identity.deviceId !== chain.receipt.deviceId ||
    snapshot.identity.inode !== chain.receipt.inode ||
    snapshot.identity.sizeBytes !== chain.receipt.sizeBytes ||
    snapshot.sha256 !== chain.receipt.sha256
  )
    throw new Error("Music stage fixture source differs from its canonical import receipt");
  const sourceReceipt = {
    type: "file" as const,
    deviceId: snapshot.identity.deviceId,
    inode: snapshot.identity.inode,
    sizeBytes: snapshot.identity.sizeBytes,
    sha256: snapshot.sha256,
    linkCount: 1 as const,
  };
  const token = randomBytes(32).toString("hex");
  const id = `flac-title-${token}`;
  const stagePath = path.join(path.dirname(sourcePath), `.mediarr-${id}.flac`);
  const targetPath = path.join(
    path.dirname(sourcePath),
    proposedMusicTagCopyName(sourcePath, token)
  );
  const containment = await Promise.all(
    [sourcePath, stagePath, partialPathFor(stagePath), targetPath].map((candidate) =>
      captureTargetContainment(f.library, candidate)
    )
  );
  const parsed = musicTitleCopyBindingsSchema.parse({
    version: 2,
    kind: "music-rendition",
    request: {
      version: 2,
      kind: "music-rendition",
      representationId: f.target.representationId,
      mode: "tags",
      albumId: f.target.albumIdentityId,
      editionId: f.target.editionId,
      trackId: source.track_id,
      fileId: source.file_asset_id,
      actorUserId: randomUUID(),
      expectedRevision: randomBytes(32).toString("hex"),
      token,
    },
    containment,
    origin: {
      receiptChain: {
        version: chain.version,
        importPlanId: chain.importPlanId,
        importDigest: chain.importDigest,
        predecessorPlanId: chain.predecessorPlanId,
        predecessorDigest: chain.predecessorDigest,
        chainDigest: chain.chainDigest,
      },
      sourceReceipt,
    },
  });
  if (parsed.version !== 2) throw new Error("Music stage fixture requires V2 bindings");
  const bindings = parsed;
  const review = reviewFactory
    ? await reviewFactory({ sourceSnapshot: snapshot, sourceReceipt, trackId: source.track_id })
    : undefined;
  const copyPlan = await planImport({
    probeCapabilities: false,
    correlationId: randomUUID(),
    files: [{ sourcePath, targetPath: stagePath, sourceContentSha256: snapshot.sha256 }],
    preserveSource: true,
    policy: { preferHardlink: false, allowReflink: false, allowMove: false },
  });
  copyPlan.captureTargetIdentity = true;
  const journal = new StagedDerivationJournal(f.db, {
    guardWrite: async (_trx, derivationId) => {
      if (derivationId !== id) throw new Error("Music stage fixture derivation scope changed");
    },
  });
  const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() });
  await executor.createPlan(copyPlan, (trx) =>
    journal.materialize(trx, {
      id,
      kind: musicCopyKind("tags"),
      resourceRef: `album:${f.target.albumIdentityId}`,
      requestKey: id,
      sourceFileAssetId: source.file_asset_id,
      copyPlanId: copyPlan.id,
      copyPlan,
      stagePath,
      targetPath,
      intent: review === undefined ? { version: 1, fixture: intentFixture } : review,
      bindings,
    })
  );
  const row = await journal.read(id);
  return {
    id,
    copyPlanId: copyPlan.id,
    sourceFileAssetId: source.file_asset_id,
    trackId: source.track_id,
    bindings,
    origin: bindings.origin,
    sourcePath,
    sourceReceipt,
    sourceSnapshot: snapshot,
    review,
    copyPlan,
    journal,
    stagePath,
    targetPath,
    row,
  };
}
