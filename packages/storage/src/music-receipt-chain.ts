import { isCopiedMove } from "./plan.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { z } from "zod";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { importOperationsForPlan } from "./executor.js";
import {
  boundedMusicRenameEnum as enumSql,
  boundedMusicRenameText as textSql,
  MUSIC_RENAME_PAYLOAD_LIMIT,
  MUSIC_RENAME_STATES,
  MusicRenameProofConflict,
  musicImportPlanSchema,
  musicTargetContainmentSchema,
  musicTargetReceiptSchema,
  musicReceiptChainReferenceSchema,
  musicRenditionReceiptChainReferenceSchema,
  parseMusicRenameBindings,
  parseMusicRenameEvidence,
  parseMusicRenditionRenameBindings,
  parseMusicRenditionRenameEvidence,
  readMusicRenameJournal,
  readMusicRenditionRenameJournal,
  type MusicReceiptChainReference,
  type MusicRenameBindings,
  type MusicRenditionRenameBindings,
} from "./music-rename-proof.js";

const uuid = z.string().uuid();
const id = z.string().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const date = z
  .string()
  .min(1)
  .max(40)
  .refine((value) => Number.isFinite(Date.parse(value)));
const text = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const title = text.max(4096);
const payloadSchema = z
  .object({
    version: z.literal(1),
    binding: z
      .object({
        version: z.literal(1),
        albumIdentityId: uuid,
        editionId: uuid,
        revision: hash,
        artist: title,
        title,
        releaseYear: z.number().int().min(1).max(9999).nullable(),
        tracks: z
          .array(
            z
              .object({
                id: uuid,
                discNumber: integer.min(1),
                trackNumber: integer.min(1),
                title,
                durationSeconds: z.number().finite().nonnegative().nullable(),
              })
              .strict()
          )
          .min(1)
          .max(10_000),
      })
      .strict(),
    libraryRoot: text,
    containment: musicTargetContainmentSchema,
    source: text,
    fulfillment: z
      .object({
        trackId: uuid,
        discNumber: integer.min(1),
        trackNumber: integer.min(1),
        title,
        file: text,
        codec: z.string().min(1).max(128),
        durationSeconds: z.number().finite().nonnegative().nullable(),
        durationConfidence: z.number().min(0).max(1),
      })
      .strict(),
  })
  .strict();
const renditionBindingSchema = payloadSchema.shape.binding
  .extend({
    version: z.literal(2),
    representationId: uuid,
    contentRevision: hash,
    configurationRevision: hash,
    preparedConfigurationRevision: hash,
    profileId: uuid,
    slotKey: text.max(32),
    root: z.object({ id: uuid, path: text, label: text.max(128) }).strict(),
    status: z.literal("prepared"),
  })
  .passthrough();
const renditionPayloadSchema = payloadSchema
  .extend({
    version: z.literal(2),
    binding: renditionBindingSchema,
  })
  .strict();
const renditionScopeSchema = z
  .object({
    version: z.literal(2),
    albumId: uuid,
    editionId: uuid,
    representationId: uuid,
    trackId: uuid,
  })
  .strict();
export type MusicRenditionReceiptScope = z.infer<typeof renditionScopeSchema>;
type ReceiptPayload = z.infer<typeof payloadSchema> | z.infer<typeof renditionPayloadSchema>;
type RenameBinding = MusicRenameBindings | MusicRenditionRenameBindings;
const importReceiptSchema = musicTargetReceiptSchema.extend({
  linkCount: integer.min(1).optional(),
});
type Receipt = z.infer<typeof importReceiptSchema>;
const historicalOriginSchema = z.strictObject({
  reference: z.union([musicReceiptChainReferenceSchema, musicRenditionReceiptChainReferenceSchema]),
  sourcePath: text,
  receipt: importReceiptSchema,
});
export type MusicReceiptHistoricalOrigin = z.infer<typeof historicalOriginSchema>;
type ChainOptions = {
  excludePlanId?: string;
  historicalOrigin?: MusicReceiptHistoricalOrigin;
};
export type MusicReceiptImportBinding = z.infer<typeof payloadSchema.shape.binding>;
export interface MusicReceiptChain extends MusicReceiptChainReference {
  renameCount: number;
  currentPath: string;
  receipt: Receipt;
  albumId: string;
  editionId: string;
  trackId: string;
  originalBinding: MusicReceiptImportBinding;
  originalPath: string;
  libraryRoot: string;
  currentContainment: z.infer<typeof musicTargetContainmentSchema>;
  originalContainment: z.infer<typeof musicTargetContainmentSchema>;
}
export interface MusicRenditionReceiptChain extends Omit<
  MusicReceiptChain,
  "version" | "originalBinding"
> {
  version: 2;
  representationId: string;
  rootFolderId: string;
  originalBinding: z.infer<typeof renditionBindingSchema>;
}
function requireProof(value: unknown): asserts value {
  if (!value)
    throw new MusicRenameProofConflict("Music receipt chain is incomplete, ambiguous or changed.");
}
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function numberSql(column: string) {
  const ref = sql.ref(column);
  return sql<
    number | null
  >`case when ${ref} >= 0 and ${ref} <= cast(${Number.MAX_SAFE_INTEGER} as bigint) then ${ref} else null end`;
}
function sameReceipt(a: Receipt, b: Receipt): boolean {
  return (
    a.type === b.type &&
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.sizeBytes === b.sizeBytes &&
    a.sha256 === b.sha256
  );
}
function under(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function originalReceipt(db: Db, fileAssetId: string, scope?: MusicRenditionReceiptScope) {
  let query = db
    .selectFrom("music_import_fulfillments")
    .select([
      textSql(db, "plan_id", 256).as("plan_id"),
      textSql(db, "payload", 8_000_000).as("payload"),
      textSql(db, "edition_id", 36).as("edition_id"),
      textSql(db, "track_id", 36).as("track_id"),
      textSql(db, "transfer_id", 256).as("transfer_id"),
      textSql(db, "completed_at", 40).as("completed_at"),
      enumSql("status", ["completed"]).as("status"),
      sql<number>`case when execution_token is null and execution_owner is null and execution_phase is null then 1 else 0 end`.as(
        "retired"
      ),
    ])
    .where("file_asset_id", "=", fileAssetId)
    .limit(2);
  if (isPostgresDb(db) && db.isTransaction) query = query.forShare();
  const rows = await query.execute();
  if (!rows.length) return null;
  requireProof(rows.length === 1);
  const intent = rows[0]!;
  requireProof(intent.status === "completed" && intent.retired === 1 && intent.payload);
  const planId = id.parse(intent.plan_id);
  id.parse(intent.transfer_id);
  date.parse(intent.completed_at);
  const raw: unknown = JSON.parse(intent.payload);
  const parsed = scope ? renditionPayloadSchema.parse(raw) : payloadSchema.parse(raw);
  // Full saved-binding validation belongs to Soulseek; retain its original wire order here.
  const payload: ReceiptPayload = scope
    ? ({ ...parsed, binding: (raw as z.infer<typeof renditionPayloadSchema>).binding } as z.infer<
        typeof renditionPayloadSchema
      >)
    : parsed;
  const anchor = scope
    ? await db
        .selectFrom("music_rendition_imports")
        .selectAll()
        .where("plan_id", "=", planId)
        .executeTakeFirst()
    : undefined;
  if (scope) {
    requireProof(
      payload.version === 2 &&
        payload.binding.version === 2 &&
        anchor &&
        path.resolve(payload.libraryRoot) === path.resolve(payload.binding.root.path) &&
        payload.binding.albumIdentityId === scope.albumId &&
        payload.binding.editionId === scope.editionId &&
        payload.binding.representationId === scope.representationId &&
        payload.fulfillment.trackId === scope.trackId &&
        anchor.edition_id === scope.editionId &&
        anchor.track_id === scope.trackId &&
        anchor.representation_id === scope.representationId
    );
  }
  requireProof(
    payload.binding.editionId === intent.edition_id &&
      payload.fulfillment.trackId === intent.track_id
  );
  const tracks = payload.binding.tracks.filter((track) => track.id === intent.track_id);
  requireProof(
    tracks.length === 1 &&
      new Set(payload.binding.tracks.map((track) => track.id)).size ===
        payload.binding.tracks.length
  );
  requireProof(
    tracks[0]!.discNumber === payload.fulfillment.discNumber &&
      tracks[0]!.trackNumber === payload.fulfillment.trackNumber &&
      tracks[0]!.title === payload.fulfillment.title
  );
  // A first import can anchor a not-yet-created library to its existing parent directory.
  requireProof(
    path.resolve(payload.containment.targetPath) === path.resolve(payload.fulfillment.file) &&
      (path.resolve(payload.containment.rootPath) === path.resolve(payload.libraryRoot) ||
        under(payload.containment.rootPath, payload.libraryRoot)) &&
      under(payload.libraryRoot, payload.fulfillment.file) &&
      path.resolve(payload.containment.rootRealPath, payload.containment.relativePath) ===
        path.resolve(payload.fulfillment.file)
  );
  let journalQuery = db
    .selectFrom("import_plans")
    .select([
      textSql(db, "plan", 8_000_000).as("plan"),
      enumSql("status", ["completed"]).as("status"),
      textSql(db, "completed_at", 40).as("completed_at"),
      numberSql("op_count").as("op_count"),
    ])
    .where("id", "=", planId);
  if (isPostgresDb(db) && db.isTransaction) journalQuery = journalQuery.forShare();
  const journal = await journalQuery.executeTakeFirst();
  requireProof(journal?.status === "completed" && journal.plan);
  date.parse(journal.completed_at);
  const plan = musicImportPlanSchema.parse(JSON.parse(journal.plan));
  const file = plan.files[0]!;
  requireProof(
    plan.id === planId &&
      file.sourcePath === payload.source &&
      file.targetPath === payload.fulfillment.file &&
      file.sourcePath !== file.targetPath &&
      file.crossDevice === (file.sourceDevice !== file.targetDevice) &&
      (file.moveMode === undefined || file.strategy === "move") &&
      !(file.strategy === "move" && plan.preserveSource) &&
      !(["hardlink", "reflink"].includes(file.strategy) && file.crossDevice)
  );
  const expected = importOperationsForPlan({
    ...plan,
    files: plan.files.map(({ sourceLinkCount, ...file }) => ({
      ...file,
      ...(sourceLinkCount === undefined ? {} : { sourceLinkCount }),
    })),
  });
  requireProof(journal.op_count === expected.length && expected.length <= 6);
  let stepsQuery = db
    .selectFrom("file_operations")
    .select([
      textSql(db, "id", 36).as("id"),
      numberSql("step_index").as("step_index"),
      enumSql("kind", ["mkdir", "hardlink", "reflink", "copy", "place", "verify", "unlink"]).as(
        "kind"
      ),
      enumSql("state", ["done"]).as("state"),
      numberSql("attempt").as("attempt"),
      textSql(db, "source_path", 8192).as("source_path"),
      textSql(db, "target_path", 8192).as("target_path"),
      textSql(db, "expected", 64_000).as("expected"),
      textSql(db, "started_at", 40).as("started_at"),
      textSql(db, "finished_at", 40).as("finished_at"),
      sql<number>`case when error is null then 1 else 0 end`.as("no_error"),
      sql<number>`case when source_path is null or ${textSql(db, "source_path", 8192)} is not null then 1 else 0 end`.as(
        "source_bounded"
      ),
    ])
    .where("plan_id", "=", planId)
    .orderBy("step_index")
    .limit(7);
  if (isPostgresDb(db) && db.isTransaction) stepsQuery = stepsQuery.forShare();
  const steps = await stepsQuery.execute();
  requireProof(steps.length === expected.length);
  let receipt: Receipt | undefined;
  for (const [index, step] of steps.entries()) {
    const original = expected[index]!;
    uuid.parse(step.id);
    date.parse(step.started_at);
    date.parse(step.finished_at);
    requireProof(
      step.state === "done" &&
        step.no_error === 1 &&
        step.source_bounded === 1 &&
        integer.min(1).safeParse(step.attempt).success &&
        step.step_index === original.step_index &&
        step.kind === original.kind &&
        step.source_path === original.source_path &&
        step.target_path === original.target_path &&
        step.expected
    );
    const value = z.record(z.string(), z.unknown()).parse(JSON.parse(step.expected));
    const { targetReceipt, ...source } = value;
    requireProof(isDeepStrictEqual(source, JSON.parse(original.expected)));
    if (targetReceipt !== undefined) {
      requireProof(
        !receipt &&
          ["hardlink", "reflink", "place"].includes(step.kind) &&
          step.target_path === file.targetPath
      );
      receipt = importReceiptSchema.parse(targetReceipt);
    }
  }
  requireProof(
    receipt &&
      receipt.sha256 === file.sourceContentSha256 &&
      receipt.sizeBytes === file.sizeBytes &&
      receipt.deviceId === file.targetDevice
  );
  if (file.strategy === "hardlink" || (file.strategy === "move" && !isCopiedMove(file)))
    requireProof(receipt.deviceId === file.sourceDevice && receipt.inode === file.sourceInode);
  return {
    payload,
    receipt,
    importPlanId: planId,
    importDigest: scope
      ? digest(["music-rendition-import-receipt-v2", fileAssetId, intent, anchor, journal, steps])
      : digest(["music-import-receipt-v1", fileAssetId, intent, journal, steps]),
  };
}

/** DB-only proof. Writers must retain FileAsset -> album/edition -> intent admission around this read. */
export function readMusicReceiptChain(
  db: Db,
  fileAssetId: string,
  options: ChainOptions & { scope: MusicRenditionReceiptScope }
): Promise<MusicRenditionReceiptChain | null>;
export function readMusicReceiptChain(
  db: Db,
  fileAssetId: string,
  options?: ChainOptions & { scope?: undefined }
): Promise<MusicReceiptChain | null>;
export async function readMusicReceiptChain(
  db: Db,
  fileAssetId: string,
  options: ChainOptions & { scope?: MusicRenditionReceiptScope | undefined } = {}
): Promise<MusicReceiptChain | MusicRenditionReceiptChain | null> {
  try {
    uuid.parse(fileAssetId);
    if (options.excludePlanId !== undefined)
      z.string()
        .regex(/^rename-[a-f0-9]{64}$/)
        .parse(options.excludePlanId);
    const scope =
      options.scope === undefined ? undefined : renditionScopeSchema.parse(options.scope);
    const historicalOrigin =
      options.historicalOrigin === undefined
        ? undefined
        : historicalOriginSchema.parse(options.historicalOrigin);
    const original = await originalReceipt(db, fileAssetId, scope);
    if (!original) {
      requireProof(!scope && !historicalOrigin);
      return null;
    }
    const { payload, receipt, importPlanId, importDigest } = original;
    const version = scope ? 2 : 1;
    const parseEvidence = scope ? parseMusicRenditionRenameEvidence : parseMusicRenameEvidence;
    const parseBindings = scope ? parseMusicRenditionRenameBindings : parseMusicRenameBindings;
    const readJournal = scope ? readMusicRenditionRenameJournal : readMusicRenameJournal;
    let query = db
      .selectFrom("rename_operations")
      .select([
        textSql(db, "plan_id", 71).as("plan_id"),
        textSql(db, "resource_ref", 42).as("resource_ref"),
        enumSql("status", MUSIC_RENAME_STATES).as("status"),
        textSql(db, "active_file_asset_id", 36).as("active_file_asset_id"),
        sql<number>`case when active_file_asset_id is null then 1 else 0 end`.as("inactive"),
        textSql(db, "payload", MUSIC_RENAME_PAYLOAD_LIMIT).as("payload"),
      ])
      .where("file_asset_id", "=", fileAssetId)
      .where("status", "!=", "cancelled")
      .orderBy("plan_id")
      .limit(10);
    if (isPostgresDb(db) && db.isTransaction) query = query.forShare();
    const operations = await query.execute();
    // Eight completed links plus, at most, this caller's still-active ninth operation.
    requireProof(operations.length <= 9);
    const completed = [];
    let ownOperation = false;
    let excluded: ReturnType<typeof parseMusicRenameEvidence> | undefined;
    for (const operation of operations) {
      requireProof(
        operation.payload && operation.resource_ref === `album:${payload.binding.albumIdentityId}`
      );
      const proof = parseEvidence(operation.payload);
      requireProof(
        proof.plan.id === operation.plan_id &&
          proof.fileAsset.id === fileAssetId &&
          proof.resourceRef === operation.resource_ref
      );
      if (scope) {
        requireProof(payload.binding.version === 2);
        const binding = parseMusicRenditionRenameBindings(proof.bindings);
        requireProof(
          binding.ownership.albumId === scope.albumId &&
            binding.ownership.editionId === scope.editionId &&
            binding.ownership.representationId === scope.representationId &&
            binding.ownership.trackId === scope.trackId &&
            binding.root.id === payload.binding.root.id &&
            path.resolve(binding.root.path) === path.resolve(payload.libraryRoot)
        );
      }
      if (operation.plan_id === options.excludePlanId) {
        requireProof(
          operation.active_file_asset_id === fileAssetId &&
            ["planned", "executing", "metadata_pending", "needs_review"].includes(operation.status)
        );
        excluded = proof;
        ownOperation = true;
        continue;
      }
      requireProof(operation.status === "completed" && operation.inactive === 1);
      completed.push({ operation, proof });
    }
    requireProof(options.excludePlanId === undefined || excluded);
    requireProof(completed.length <= (ownOperation ? 7 : 8));
    const renameCount = completed.length;
    let currentPath = payload.fulfillment.file;
    let chainDigest = digest([
      scope ? "music-rendition-receipt-chain-v2" : "music-receipt-chain-v1",
      importDigest,
      payload.libraryRoot,
      receipt,
    ]);
    let predecessorPlanId: string | null = null;
    let predecessorDigest: string | null = null;
    let matchedOrigin = historicalOrigin === undefined;
    const observeOrigin = () => {
      if (
        historicalOrigin &&
        isDeepStrictEqual(historicalOrigin.reference, {
          version,
          importPlanId,
          importDigest,
          predecessorPlanId,
          predecessorDigest,
          chainDigest,
        }) &&
        path.resolve(historicalOrigin.sourcePath) === path.resolve(currentPath) &&
        sameReceipt(historicalOrigin.receipt, receipt)
      )
        matchedOrigin = true;
    };
    // Match only checkpoints produced by the verified chain, never an arbitrary retained digest.
    observeOrigin();
    let firstBinding: RenameBinding | undefined;
    let firstRoot: z.infer<typeof musicTargetContainmentSchema> | undefined;
    let currentContainment = payload.containment;
    const paths = new Set([path.resolve(currentPath)]);
    while (completed.length) {
      const next = completed.filter(
        (edge) => path.resolve(edge.proof.files[0]!.sourcePath) === path.resolve(currentPath)
      );
      requireProof(next.length === 1);
      const edge = next[0]!;
      const binding = parseBindings(edge.proof.bindings);
      const reference = {
        version,
        importPlanId,
        importDigest,
        predecessorPlanId,
        predecessorDigest,
        chainDigest,
      };
      requireProof(isDeepStrictEqual(binding.receiptChain, reference));
      requireProof(
        binding.ownership.fileAssetId === fileAssetId &&
          binding.ownership.albumId === payload.binding.albumIdentityId &&
          binding.ownership.editionId === payload.binding.editionId &&
          binding.ownership.trackId === payload.fulfillment.trackId &&
          path.resolve(binding.root.path) === path.resolve(payload.libraryRoot)
      );
      if (firstBinding)
        requireProof(
          isDeepStrictEqual(binding.ownership, firstBinding.ownership) &&
            isDeepStrictEqual(binding.root, firstBinding.root)
        );
      else firstBinding = binding;
      const file = edge.proof.files[0]!;
      requireProof(
        sameReceipt({ type: "file", ...file }, receipt) &&
          binding.fileOwnership.deviceId === receipt.deviceId &&
          binding.fileOwnership.inode === receipt.inode &&
          binding.fileOwnership.sizeBytes === receipt.sizeBytes &&
          under(payload.libraryRoot, file.targetPath) &&
          !paths.has(path.resolve(file.targetPath))
      );
      requireProof(
        path.resolve(file.sourceContainment.rootPath) === path.resolve(payload.libraryRoot) &&
          path.resolve(file.targetContainment.rootPath) === path.resolve(payload.libraryRoot) &&
          path.resolve(file.sourceContainment.rootRealPath) ===
            path.resolve(file.targetContainment.rootRealPath) &&
          file.sourceContainment.rootDeviceId === file.targetContainment.rootDeviceId &&
          file.sourceContainment.rootInode === file.targetContainment.rootInode
      );
      if (path.resolve(payload.containment.rootPath) === path.resolve(payload.libraryRoot))
        requireProof(
          path.resolve(file.sourceContainment.rootRealPath) ===
            path.resolve(payload.containment.rootRealPath) &&
            file.sourceContainment.rootDeviceId === payload.containment.rootDeviceId &&
            file.sourceContainment.rootInode === payload.containment.rootInode
        );
      if (firstRoot)
        requireProof(
          path.resolve(firstRoot.rootRealPath) ===
            path.resolve(file.sourceContainment.rootRealPath) &&
            firstRoot.rootDeviceId === file.sourceContainment.rootDeviceId &&
            firstRoot.rootInode === file.sourceContainment.rootInode
        );
      else firstRoot = file.sourceContainment;
      for (const containment of [file.sourceContainment, file.targetContainment])
        requireProof(
          path.resolve(containment.rootRealPath, containment.relativePath) ===
            path.resolve(containment.targetPath) &&
            under(containment.rootRealPath, containment.targetPath)
        );
      for (const exclusion of binding.root.excludedPaths ?? [])
        requireProof(
          path.resolve(exclusion) !== path.resolve(file.targetPath) &&
            !under(exclusion, file.targetPath)
        );
      const journal = await readJournal(db, edge.proof, true);
      const placed = journal.filter((step) => step.targetReceipt !== null);
      requireProof(placed.length === 1 && sameReceipt(placed[0]!.targetReceipt!, receipt));
      predecessorPlanId = edge.proof.plan.id;
      predecessorDigest = digest([
        scope ? "music-rendition-rename-receipt-v2" : "music-rename-receipt-v1",
        edge.operation.payload,
        journal,
      ]);
      chainDigest = digest([
        scope ? "music-rendition-receipt-link-v2" : "music-receipt-link-v1",
        chainDigest,
        edge.operation.payload,
        journal,
      ]);
      currentPath = file.targetPath;
      observeOrigin();
      currentContainment = file.targetContainment;
      paths.add(path.resolve(currentPath));
      completed.splice(completed.indexOf(edge), 1);
    }
    if (excluded) {
      const binding = parseBindings(excluded.bindings);
      requireProof(
        path.resolve(excluded.files[0]!.sourcePath) === path.resolve(currentPath) &&
          isDeepStrictEqual(binding.receiptChain, {
            version,
            importPlanId,
            importDigest,
            predecessorPlanId,
            predecessorDigest,
            chainDigest,
          })
      );
    }
    requireProof(matchedOrigin);
    await assertCanonical(db, fileAssetId, currentPath, receipt, payload, firstBinding, scope);
    const result = {
      importPlanId,
      importDigest,
      predecessorPlanId,
      predecessorDigest,
      chainDigest,
      renameCount,
      currentPath,
      receipt,
      albumId: payload.binding.albumIdentityId,
      editionId: payload.binding.editionId,
      trackId: payload.fulfillment.trackId,
      originalBinding: payload.binding,
      originalPath: payload.fulfillment.file,
      libraryRoot: payload.libraryRoot,
      originalContainment: payload.containment,
      currentContainment,
    };
    if (scope) {
      requireProof(payload.binding.version === 2);
      return {
        ...result,
        version: 2,
        representationId: scope.representationId,
        rootFolderId: payload.binding.root.id,
        originalBinding: payload.binding,
      };
    }
    requireProof(payload.binding.version === 1);
    return { version: 1, ...result, originalBinding: payload.binding };
  } catch (error) {
    if (error instanceof MusicRenameProofConflict) throw error;
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      throw new MusicRenameProofConflict();
    throw error;
  }
}

async function assertCanonical(
  db: Db,
  fileAssetId: string,
  currentPath: string,
  receipt: Receipt,
  payload: ReceiptPayload,
  firstBinding: RenameBinding | undefined,
  scope?: MusicRenditionReceiptScope
) {
  const file = await db
    .selectFrom("file_assets")
    .select([
      textSql(db, "path", 8192).as("path"),
      textSql(db, "device_id", 64).as("device_id"),
      textSql(db, "inode", 64).as("inode"),
      numberSql("size_bytes").as("size_bytes"),
      numberSql("link_count").as("link_count"),
      sql<number>`case when missing_since is null and post_processing_until is null then 1 else 0 end`.as(
        "available"
      ),
    ])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  requireProof(
    file &&
      file.path === currentPath &&
      file.device_id === receipt.deviceId &&
      file.inode === receipt.inode &&
      file.size_bytes === receipt.sizeBytes &&
      file.available === 1
  );
  if (firstBinding) requireProof(file.link_count === 1);
  if (scope) {
    requireProof(payload.binding.version === 2);
    await assertRenditionCanonical(db, fileAssetId, payload.binding, scope, firstBinding);
    if (firstBinding)
      await assertExclusiveMusicFileInventory(db, fileAssetId, currentPath, receipt);
    return;
  }
  const mappings = await db
    .selectFrom("track_file_mappings as m")
    .innerJoin("tracks as t", "t.id", "m.track_id")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
    .innerJoin("artists as r", "r.identity_id", "a.artist_identity_id")
    .select([
      textSql(db, "t.id", 36).as("track"),
      textSql(db, "e.id", 36).as("edition"),
      textSql(db, "a.identity_id", 36).as("album"),
      textSql(db, "r.identity_id", 36).as("artist"),
    ])
    .where("m.file_asset_id", "=", fileAssetId)
    .limit(2)
    .execute();
  requireProof(mappings.length === 1);
  const mapping = mappings[0]!;
  uuid.parse(mapping.artist);
  requireProof(
    mapping.album === payload.binding.albumIdentityId &&
      mapping.edition === payload.binding.editionId &&
      mapping.track === payload.fulfillment.trackId
  );
  if (firstBinding) requireProof(mapping.artist === firstBinding.ownership.artistId);
  const anchor = await db
    .selectFrom("music_file_assignments")
    .select([
      textSql(db, "album_identity_id", 36).as("albumId"),
      textSql(db, "edition_id", 36).as("editionId"),
      textSql(db, "revision", 64).as("revision"),
    ])
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  if (anchor)
    requireProof(
      anchor.albumId === mapping.album &&
        anchor.editionId === mapping.edition &&
        typeof anchor.revision === "string" &&
        /^[a-f0-9-]{1,64}$/i.test(anchor.revision)
    );
  if (firstBinding) requireProof(isDeepStrictEqual(anchor ?? null, firstBinding.ownership.anchor));
  for (const table of [
    "movie_edition_files",
    "movie_representation_files",
    "music_representation_files",
    "movie_file_assignments",
    "episode_file_mappings",
    "episode_representation_files",
    "series_file_assignments",
    "edition_format_assets",
    "audiobook_parts",
    "comic_issues",
    "podcast_episodes",
    "creator_media",
    "manga_chapters",
    "game_editions",
    "videos",
    "course_lessons",
    "adult_scenes",
  ] as const)
    requireProof(
      !(await db
        .selectFrom(table)
        .select(sql<number>`1`.as("present"))
        .where("file_asset_id", "=", fileAssetId)
        .limit(1)
        .executeTakeFirst())
    );
  requireProof(
    !(await db
      .selectFrom("music_import_fulfillments")
      .select(sql<number>`1`.as("present"))
      .where("edition_id", "=", payload.binding.editionId)
      .where((eb) =>
        eb.or([
          eb("status", "!=", "completed"),
          eb("execution_token", "is not", null),
          eb("execution_owner", "is not", null),
          eb("execution_phase", "is not", null),
        ])
      )
      .limit(1)
      .executeTakeFirst())
  );
  if (!firstBinding) return;
  await assertExclusiveMusicFileInventory(db, fileAssetId, currentPath, receipt);
}

export async function assertExclusiveMusicFileInventory(
  db: Db,
  fileAssetId: string,
  currentPath: string,
  receipt: Receipt
) {
  const owners = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select([
      enumSql("c.owner_kind", ["library"]).as("kind"),
      textSql(db, "c.owner_ref", 36).as("owner"),
      textSql(db, "c.path", 8192).as("path"),
    ])
    .where("p.device_id", "=", receipt.deviceId)
    .where("p.inode", "=", receipt.inode)
    .where("c.active", "=", 1)
    .limit(2)
    .execute();
  requireProof(
    owners.length === 1 &&
      owners[0]!.kind === "library" &&
      owners[0]!.owner === fileAssetId &&
      owners[0]!.path === currentPath
  );
  const aliases = await db
    .selectFrom("file_assets")
    .select(textSql(db, "id", 36).as("id"))
    .where("device_id", "=", receipt.deviceId)
    .where("inode", "=", receipt.inode)
    .limit(2)
    .execute();
  requireProof(aliases.length === 1 && aliases[0]!.id === fileAssetId);
}

async function assertRenditionCanonical(
  db: Db,
  fileAssetId: string,
  binding: z.infer<typeof renditionBindingSchema>,
  scope: MusicRenditionReceiptScope,
  firstBinding?: RenameBinding
) {
  const mappings = await db
    .selectFrom("music_representation_files as m")
    .innerJoin("music_representations as r", "r.id", "m.representation_id")
    .innerJoin("tracks as t", "t.id", "m.track_id")
    .innerJoin("album_editions as e", "e.id", "m.edition_id")
    .innerJoin("root_folders as root", "root.id", "r.root_folder_id")
    .select([
      "m.representation_id",
      "m.edition_id",
      "m.track_id",
      "t.album_edition_id",
      "e.album_group_identity_id",
      "r.root_folder_id",
      "r.profile_id",
      "r.slot_key",
      "r.configuration_revision",
      "r.status",
      "root.domain",
      textSql(db, "root.path", 8192).as("rootPath"),
    ])
    .where("m.file_asset_id", "=", fileAssetId)
    .limit(2)
    .execute();
  const mapping = mappings.find(
    (row) =>
      row.representation_id === scope.representationId &&
      row.edition_id === scope.editionId &&
      row.track_id === scope.trackId
  );
  requireProof(
    mapping &&
      mapping.album_edition_id === scope.editionId &&
      mapping.album_group_identity_id === scope.albumId &&
      mapping.root_folder_id === binding.root.id &&
      mapping.profile_id === binding.profileId &&
      mapping.slot_key === binding.slotKey &&
      mapping.configuration_revision === binding.preparedConfigurationRevision &&
      mapping.status === "prepared" &&
      mapping.domain === "music" &&
      mapping.rootPath &&
      path.resolve(mapping.rootPath) === path.resolve(binding.root.path)
  );
  if (!firstBinding) return;
  requireProof(mappings.length === 1 && firstBinding.kind === "music-rendition");
  const album = await db
    .selectFrom("album_groups")
    .select("artist_identity_id")
    .where("identity_id", "=", scope.albumId)
    .executeTakeFirst();
  requireProof(album?.artist_identity_id === firstBinding.ownership.artistId);
  for (const table of [
    "track_file_mappings",
    "music_file_assignments",
    "movie_edition_files",
    "movie_representation_files",
    "movie_file_assignments",
    "episode_file_mappings",
    "episode_representation_files",
    "series_file_assignments",
    "edition_format_assets",
    "audiobook_parts",
    "comic_issues",
    "podcast_episodes",
    "creator_media",
    "manga_chapters",
    "game_editions",
    "videos",
    "course_lessons",
    "adult_scenes",
  ] as const)
    requireProof(
      !(await db
        .selectFrom(table)
        .select(sql<number>`1`.as("present"))
        .where("file_asset_id", "=", fileAssetId)
        .limit(1)
        .executeTakeFirst())
    );
}
