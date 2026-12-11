import path from "node:path";
import { z } from "zod";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { importOperationsForPlan } from "./executor.js";

export const MUSIC_RENAME_PAYLOAD_LIMIT = 128_000;
export const MUSIC_RENAME_STATES = [
  "planned",
  "executing",
  "metadata_pending",
  "needs_review",
  "completed",
  "cancelled",
] as const;
export const MUSIC_JOURNAL_STATES = [
  "planned",
  "executing",
  "completed",
  "failed",
  "needs_review",
  "invalidated",
] as const;
const text = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const objectId = z.string().min(1).max(64).regex(/^\d+$/);
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const date = z
  .string()
  .max(40)
  .refine((value) => Number.isFinite(Date.parse(value)));
export class MusicRenameProofConflict extends Error {
  constructor(message = "Music receipt proof cannot be verified.") {
    super(message);
    this.name = "MusicRenameProofConflict";
  }
}
function renameConflict(message: string): never {
  throw new MusicRenameProofConflict(message);
}
const display = text.trim().max(1000);
const filePath = text;
const integer = bytes;
const revision = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-f0-9-]+$/i);
const receiptChainShape = {
  version: z.literal(1),
  importPlanId: z.string().min(1).max(256),
  importDigest: hash,
  predecessorPlanId: z
    .string()
    .regex(/^rename-[a-f0-9]{64}$/)
    .nullable(),
  predecessorDigest: hash.nullable(),
  chainDigest: hash,
};
export const musicReceiptChainReferenceSchema = z
  .object(receiptChainShape)
  .strict()
  .refine((value) => (value.predecessorPlanId === null) === (value.predecessorDigest === null));
export type MusicReceiptChainReference = z.infer<typeof musicReceiptChainReferenceSchema>;
export const musicRenditionReceiptChainReferenceSchema = z
  .object({ ...receiptChainShape, version: z.literal(2) })
  .strict()
  .refine((value) => (value.predecessorPlanId === null) === (value.predecessorDigest === null));
const ownershipSchema = z
  .object({
    fileAssetId: uuid,
    albumId: uuid,
    artistId: uuid,
    editionId: uuid,
    trackId: uuid,
    anchor: z.object({ albumId: uuid, editionId: uuid, revision }).strict().nullable(),
  })
  .strict();
const rootSchema = z
  .object({
    id: z.literal("library:music"),
    kind: z.literal("library"),
    path: filePath,
    writable: z.literal(true),
    domain: z.literal("music"),
    excludedPaths: z.array(filePath).max(64).optional(),
  })
  .strict();
const renameBindingShape = {
  kind: z.literal("music"),
  version: z.literal(1),
  ownership: ownershipSchema,
  album: z.object({ title: display, year: z.number().int().min(1).max(9999).nullable() }).strict(),
  artist: z.object({ name: display }).strict(),
  edition: z.object({ name: display.nullable() }).strict(),
  track: z.object({ title: display, disc: integer.min(1), track: integer.min(1) }).strict(),
  root: rootSchema,
  naming: z.object({ trackFile: display }).strict(),
  organization: z
    .object({
      version: z.literal(1),
      artistFolder: display,
      albumFolder: display,
      relativePath: text.refine(
        (value) =>
          !path.isAbsolute(value) &&
          !value.includes("\\") &&
          value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
      ),
    })
    .strict()
    .optional(),
  receiptChain: musicReceiptChainReferenceSchema.optional(),
  fileOwnership: z
    .object({
      deviceId: objectId,
      inode: objectId,
      sizeBytes: integer,
      linkCount: z.literal(1),
      claims: z.array(z.object({ id: uuid, physicalFileId: uuid }).strict()).max(1),
    })
    .strict(),
};
export const musicRenameBindingSchema = z
  .object(renameBindingShape)
  .strict()
  .superRefine((proof, ctx) => {
    const anchor = proof.ownership.anchor;
    if (
      anchor &&
      (anchor.albumId !== proof.ownership.albumId || anchor.editionId !== proof.ownership.editionId)
    )
      ctx.addIssue({ code: "custom", message: "Inconsistent retained Music scope" });
  });
export type MusicRenameBindings = z.infer<typeof musicRenameBindingSchema>;
export const musicRenditionRenameBindingSchema = z
  .object({
    ...renameBindingShape,
    kind: z.literal("music-rendition"),
    version: z.literal(2),
    ownership: ownershipSchema.extend({ representationId: uuid, anchor: z.null() }).strict(),
    root: rootSchema.extend({ id: uuid }).strict(),
    receiptChain: musicRenditionReceiptChainReferenceSchema,
  })
  .strict();
export type MusicRenditionRenameBindings = z.infer<typeof musicRenditionRenameBindingSchema>;

export function parseMusicRenameBindings(bindings: string): MusicRenameBindings {
  if (bindings.length > 32_000) renameConflict("Invalid Music rename bindings.");
  try {
    return musicRenameBindingSchema.parse(JSON.parse(bindings));
  } catch {
    return renameConflict("Invalid Music rename bindings.");
  }
}
export function parseMusicRenditionRenameBindings(bindings: string): MusicRenditionRenameBindings {
  if (bindings.length > 32_000) renameConflict("Invalid Music rendition rename bindings.");
  try {
    return musicRenditionRenameBindingSchema.parse(JSON.parse(bindings));
  } catch {
    return renameConflict("Invalid Music rendition rename bindings.");
  }
}
export function musicRenameOwnershipBindings(bindings: string): string {
  const proof = parseMusicRenameBindings(bindings);
  return JSON.stringify({
    kind: proof.kind,
    version: proof.version,
    ownership: proof.ownership,
    ...(proof.receiptChain ? { receiptChain: proof.receiptChain } : {}),
  });
}
export function musicRenameEditionId(bindings: string): string {
  return parseMusicRenameBindings(bindings).ownership.editionId;
}

export const musicTargetContainmentSchema = z
  .object({
    rootPath: text,
    rootRealPath: text,
    rootDeviceId: objectId,
    rootInode: objectId,
    relativePath: text,
    targetPath: text,
  })
  .strict();
const file = z
  .object({
    sourcePath: text,
    targetPath: text,
    sha256: hash,
    deviceId: objectId,
    inode: objectId,
    sizeBytes: bytes,
    sourceContainment: musicTargetContainmentSchema,
    targetContainment: musicTargetContainmentSchema,
    artifactIds: z.array(uuid).length(0),
  })
  .strict();
const schema = z
  .object({
    version: z.literal(1),
    resourceRef: z.string().regex(/^album:[0-9a-f-]{36}$/i),
    token: hash,
    bindings: z.string().min(1).max(32_000),
    fileAsset: z
      .object({
        id: uuid,
        path: text,
        size_bytes: bytes,
        mtime: date,
        device_id: objectId,
        inode: objectId,
        link_count: z.literal(1),
        discovered_at: date,
        verified_at: date.nullable(),
        missing_since: date.nullable(),
        created_at: date,
        updated_at: date,
        media_info: z.null(),
        quick_hash: z.null(),
        import_revision: z.null(),
        import_quality: z.string().max(1000).nullable(),
        post_processing_until: date.nullable(),
      })
      .strict(),
    row: z
      .object({
        fileAssetId: uuid,
        currentPath: text,
        proposedPath: text,
        status: z.literal("ready"),
        representation: z.string().max(1000).nullable(),
        quality: z.string().max(1000).nullable(),
        releaseGroup: z.string().max(1000).nullable(),
        warnings: z.array(z.string().max(1000)).max(32),
        companions: z.array(z.never()).length(0),
        companionsTruncated: z.literal(false),
      })
      .strict(),
    files: z.array(file).length(1),
    plan: z
      .object({
        id: z.string().regex(/^rename-[a-f0-9]{64}$/),
        correlationId: text,
        captureTargetIdentity: z.literal(true),
        files: z
          .array(
            z
              .object({
                sourcePath: text,
                targetPath: text,
                sizeBytes: bytes,
                sourceQuickHash: z.string().max(128),
                sourceDevice: objectId,
                sourceInode: objectId,
                sourceLinkCount: z.literal(1),
                sourceType: z.literal("file"),
                sourceContentSha256: hash,
                targetDevice: objectId,
                strategy: z.literal("move"),
                crossDevice: z.literal(false),
                role: z.literal("media"),
              })
              .strict()
          )
          .length(1),
        collisions: z.array(z.never()).length(0),
        requiredBytes: z.literal(0),
        targetVolumeRoot: text,
        volumeReservations: z
          .array(z.object({ deviceId: objectId, volumeRoot: text, bytes: z.literal(0) }).strict())
          .max(1),
        minFreeBytes: bytes,
        preserveSource: z.literal(false),
        permissions: z.object({ mode: z.null() }).strict(),
        warnings: z.array(z.string().max(1000)).max(32),
      })
      .strict(),
  })
  .strict();

export type MusicRenameProof = z.infer<typeof schema>;

/** Same persisted planner format, with the original import's supported placement strategies. */
export const musicImportPlanSchema = schema.shape.plan
  .extend({
    id: z.string().min(1).max(256),
    files: z
      .array(
        schema.shape.plan.shape.files.element
          .extend({
            strategy: z.enum(["hardlink", "reflink", "copy", "move"]),
            crossDevice: z.boolean(),
            moveMode: z.literal("copy-verify-retire").optional(),
            sourceLinkCount: bytes.min(1).optional(),
          })
          .strict().refine(file => file.moveMode === undefined || file.strategy === "move")
      )
      .length(1),
    requiredBytes: bytes,
    preserveSource: z.boolean(),
    permissions: z
      .object({
        mode: z
          .string()
          .regex(/^[0-7]{1,4}$/)
          .nullable(),
      })
      .strict(),
    volumeReservations: z
      .array(z.object({ deviceId: objectId, volumeRoot: text, bytes }).strict())
      .max(1),
  })
  .strict();

function parseRenameEvidence(
  payload: string,
  parseBindings: (bindings: string) => MusicRenameBindings | MusicRenditionRenameBindings
): MusicRenameProof {
  try {
    if (Buffer.byteLength(payload, "utf8") > MUSIC_RENAME_PAYLOAD_LIMIT)
      renameConflict("Stored Music rename proof exceeds the review limit.");
    const result = schema.safeParse(JSON.parse(payload));
    if (!result.success) renameConflict("Stored Music rename evidence cannot be verified.");
    const proof = result.data;
    const entry = proof.files[0]!;
    const planned = proof.plan.files[0]!;
    const bindings = parseBindings(proof.bindings);
    const organization = bindings.organization;
    const ownership = bindings.ownership;
    if (
      ownership.fileAssetId !== proof.fileAsset.id ||
      proof.resourceRef !== `album:${ownership.albumId}` ||
      proof.plan.id !== `rename-${proof.token}` ||
      proof.plan.correlationId !== proof.plan.id ||
      proof.row.fileAssetId !== proof.fileAsset.id ||
      proof.row.currentPath !== entry.sourcePath ||
      proof.row.proposedPath !== entry.targetPath ||
      proof.fileAsset.path !== entry.sourcePath ||
      proof.fileAsset.device_id !== entry.deviceId ||
      proof.fileAsset.inode !== entry.inode ||
      proof.fileAsset.size_bytes !== entry.sizeBytes ||
      path.resolve(entry.sourcePath) === path.resolve(entry.targetPath) ||
      (!organization &&
        path.dirname(path.resolve(entry.sourcePath)) !==
          path.dirname(path.resolve(entry.targetPath))) ||
      (organization !== undefined &&
        (path.resolve(bindings.root.path, organization.relativePath) !==
          path.resolve(entry.targetPath) ||
          path.resolve(bindings.root.path) !== path.resolve(entry.targetContainment.rootPath))) ||
      planned.sourcePath !== entry.sourcePath ||
      planned.targetPath !== entry.targetPath ||
      planned.sourceDevice !== entry.deviceId ||
      planned.targetDevice !== entry.deviceId ||
      planned.sourceInode !== entry.inode ||
      planned.sizeBytes !== entry.sizeBytes ||
      planned.sourceContentSha256 !== entry.sha256 ||
      path.resolve(entry.sourceContainment.targetPath) !== path.resolve(entry.sourcePath) ||
      path.resolve(entry.targetContainment.targetPath) !== path.resolve(entry.targetPath) ||
      path.resolve(entry.sourceContainment.rootPath) !==
        path.resolve(entry.targetContainment.rootPath)
    )
      renameConflict("Stored Music rename bindings are inconsistent.");
    return proof;
  } catch {
    return renameConflict("Stored Music rename evidence cannot be verified.");
  }
}
export function parseMusicRenameEvidence(payload: string): MusicRenameProof {
  return parseRenameEvidence(payload, parseMusicRenameBindings);
}
export function parseMusicRenditionRenameEvidence(payload: string): MusicRenameProof {
  return parseRenameEvidence(payload, parseMusicRenditionRenameBindings);
}

export function assertMusicRenameStatus(status: string): void {
  if (!MUSIC_RENAME_STATES.some((value) => value === status))
    renameConflict("Stored Music rename state cannot be verified.");
}

export function boundedMusicRenameText(db: Db, column: string, limit: number) {
  const ref = sql.ref(column);
  const length = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${length} <= ${limit} then ${ref} else null end`;
}

export function boundedMusicRenameEnum(column: string, values: readonly string[]) {
  const ref = sql.ref(column);
  return sql<string>`case when ${ref} in (${sql.join(values)}) then ${ref} else 'unverified' end`;
}

export const musicTargetReceiptSchema = z
  .object({
    type: z.literal("file"),
    deviceId: objectId,
    inode: objectId,
    sizeBytes: bytes,
    sha256: hash,
    linkCount: z.literal(1).optional(),
  })
  .strict();

// Bind the shared journal to the single reviewed move before its executor hydrates or writes it.
export async function readMusicRenameJournal(
  db: Db,
  evidence: { plan: { id: string } },
  completed = false
) {
  return readRenameJournal(db, evidence, completed, parseMusicRenameEvidence);
}
export async function readMusicRenditionRenameJournal(
  db: Db,
  evidence: { plan: { id: string } },
  completed = false
) {
  return readRenameJournal(db, evidence, completed, parseMusicRenditionRenameEvidence);
}
async function readRenameJournal(
  db: Db,
  evidence: { plan: { id: string } },
  completed: boolean,
  parseEvidence: (payload: string) => MusicRenameProof
) {
  const planId = evidence.plan.id;
  let journalQuery = db
    .selectFrom("import_plans")
    .select([
      "id",
      boundedMusicRenameEnum("status", MUSIC_JOURNAL_STATES).as("status"),
      "op_count",
      boundedMusicRenameText(db, "plan", MUSIC_RENAME_PAYLOAD_LIMIT).as("plan"),
    ])
    .where("id", "=", planId);
  if (isPostgresDb(db) && db.isTransaction) journalQuery = journalQuery.forShare();
  const row = await journalQuery.executeTakeFirst();
  if (
    !row ||
    !row.plan ||
    !["planned", "executing", "completed", "failed", "needs_review"].includes(row.status)
  )
    renameConflict("The Music file journal requires review.");
  if (completed && row.status !== "completed")
    renameConflict("The Music file journal is no longer completed.");
  let plan: MusicRenameProof["plan"];
  try {
    plan = parseEvidence(JSON.stringify({ ...evidence, plan: JSON.parse(row.plan) })).plan;
  } catch {
    return renameConflict("The Music file journal cannot be verified.");
  }
  const canonical = parseEvidence(JSON.stringify(evidence));
  if (JSON.stringify(plan) !== JSON.stringify(canonical.plan))
    renameConflict("The Music file journal changed after review.");
  let stepsQuery = db
    .selectFrom("file_operations")
    .select([
      "id",
      "step_index",
      boundedMusicRenameEnum("kind", ["mkdir", "place", "verify"]).as("kind"),
      boundedMusicRenameEnum("state", [
        "pending",
        "in_progress",
        "done",
        "failed",
        "needs_review",
      ]).as("state"),
      "attempt",
      boundedMusicRenameText(db, "source_path", 8192).as("source_path"),
      boundedMusicRenameText(db, "target_path", 8192).as("target_path"),
      boundedMusicRenameText(db, "expected", 32_000).as("expected"),
    ])
    .where("plan_id", "=", planId)
    .orderBy("step_index")
    .limit(4);
  if (isPostgresDb(db) && db.isTransaction) stepsQuery = stepsQuery.forShare();
  const steps = await stepsQuery.execute();
  const expected = importOperationsForPlan(canonical.plan);
  if (steps.length !== expected.length || row.op_count !== expected.length)
    renameConflict("The Music file journal is incomplete.");
  return steps.map((step, index) => {
    const original = expected[index]!;
    if (
      !step.expected ||
      step.step_index !== original.step_index ||
      step.kind !== original.kind ||
      step.source_path !== original.source_path ||
      step.target_path !== original.target_path ||
      !["pending", "in_progress", "done", "failed", "needs_review"].includes(step.state) ||
      !Number.isSafeInteger(step.attempt) ||
      step.attempt < 0
    )
      renameConflict("The Music file journal step cannot be verified.");
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(step.expected) as Record<string, unknown>;
    } catch {
      return renameConflict("The Music file journal step cannot be verified.");
    }
    if (!data || typeof data !== "object" || Array.isArray(data))
      renameConflict("Invalid Music journal proof.");
    const { targetReceipt, ...source } = data;
    const expectedSource = JSON.parse(original.expected) as Record<string, unknown>;
    if (
      Object.keys(source).length !== Object.keys(expectedSource).length ||
      Object.keys(expectedSource).some((key) => source[key] !== expectedSource[key])
    )
      renameConflict("The Music journal no longer binds the reviewed source.");
    let receipt: z.infer<typeof musicTargetReceiptSchema> | null = null;
    if (targetReceipt !== undefined) {
      const parsed = musicTargetReceiptSchema.safeParse(targetReceipt);
      if (
        !parsed.success ||
        step.kind !== "place" ||
        !["done", "in_progress"].includes(step.state) ||
        step.attempt < 1
      )
        renameConflict("Invalid Music target receipt.");
      receipt = parsed.data;
      const file = canonical.files[0]!;
      if (
        receipt.deviceId !== file.deviceId ||
        receipt.inode !== file.inode ||
        receipt.sizeBytes !== file.sizeBytes ||
        receipt.sha256 !== file.sha256
      )
        renameConflict("The Music target receipt differs from review.");
    }
    if (
      row.status === "completed" &&
      (step.state !== "done" || (step.kind === "place" && !receipt))
    )
      renameConflict("The completed Music journal lacks durable receipt proof.");
    return { ...step, targetReceipt: receipt };
  });
}
