import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isPostgresDb, lockBookIsbnWrite, nowIso, sql, type Db } from "@mediarr/database";
import { BookRepository, BookEditionMetadataError, getBookEditionIsbnMetadata,
  getBookWorkSeriesMetadata, BookWorkSeriesMetadataError } from "@mediarr/domain";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  isWithin, OwnershipGraph, readBoundedImportJournal, readCompletedImportReceipt,
  sourceContentSnapshot, statIdentity, verifyTargetContainment,
  type ImportPlan, type TargetContainmentEvidence,
} from "@mediarr/storage";
import { assertBookImportTemplates, bookImportNamingRevision, type BookImportTemplates } from "./import-naming.js";
import { BookMonitoringService } from "./monitoring.js";

export class BookFulfillmentConflict extends Error {
  constructor(message = "Book import evidence changed; review the retained journal") {
    super(message);
    this.name = "BookFulfillmentConflict";
  }
}
export class BookImportBindingConflict extends BookFulfillmentConflict {}

const text = z.string().min(1).max(16_384).refine((value) => !value.includes("\0"));
const uuid = z.uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const objectId = z.string().regex(/^\d{1,64}$/);
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const format = z.enum(["epub", "pdf", "mobi", "azw3"]);
const containmentSchema = z.object({
  rootPath: text, rootRealPath: text, rootDeviceId: objectId, rootInode: objectId,
  relativePath: text, targetPath: text,
}).strict();
const planSchema = z.object({
  id: z.string().min(1).max(256), correlationId: z.string().min(1).max(256),
  captureTargetIdentity: z.literal(true),
  files: z.array(z.object({
    sourcePath: text, targetPath: text, sizeBytes: bytes, sourceQuickHash: z.string().max(128),
    sourceDevice: objectId, sourceInode: objectId, sourceLinkCount: bytes.min(1).optional(),
    sourceType: z.literal("file"), sourceContentSha256: hash, targetDevice: objectId,
    strategy: z.enum(["hardlink", "reflink", "copy", "move"]), crossDevice: z.boolean(),
    moveMode: z.literal("copy-verify-retire").optional(), role: z.literal("media"),
  }).strict().refine(file => file.moveMode === undefined || file.strategy === "move")).length(1),
  collisions: z.array(z.never()).length(0), requiredBytes: bytes, targetVolumeRoot: text,
  volumeReservations: z.array(z.object({ deviceId: objectId, volumeRoot: text, bytes }).strict()).max(1),
  minFreeBytes: bytes, preserveSource: z.boolean(),
  permissions: z.object({ mode: z.string().regex(/^[0-7]{1,4}$/).nullable() }).strict(),
  warnings: z.array(z.string().max(1000)).max(32),
}).strict();
const bindingSchema = z.object({
  editionId: uuid, workId: uuid, authorId: uuid, kind: z.literal("ebook"),
  isbn: z.string().max(256).nullable(), isbnRevision: hash,
  language: z.string().max(1000).nullable(), editionName: z.string().max(1000).nullable(),
  author: z.string().min(1).max(1000), title: z.string().min(1).max(1000),
  series: z.string().max(1000).nullable(), seriesPosition: z.number().finite().nullable(),
  year: z.number().int().nullable(),
}).strict();
const provenanceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("direct") }).strict(),
  z.object({
    kind: z.literal("grab"), grabId: uuid,
    resourceRef: z.string().regex(/^book-(?:edition|work):[0-9a-f-]{36}$/i),
    jobId: uuid.nullable(),
  }).strict(),
]);
const namingContextSchema = bindingSchema.pick({ author: true, title: true, series: true, seriesPosition: true, language: true });
const payloadSchema = z.object({
  version: z.literal(1), binding: bindingSchema, format, libraryRoot: text,
  containment: containmentSchema, plan: planSchema, planDigest: hash,
  templates: z.object({ authorFolder: z.string().min(1).max(1000), bookFile: z.string().min(1).max(1000) }).strict(),
  namingRevision: z.string().regex(/^book-naming:v1:[a-f0-9]{64}$/), namingContext: namingContextSchema,
  seriesAuthorityRevision: hash.optional(),
  provenance: provenanceSchema,
}).strict();
export type BookImportPayload = Omit<z.infer<typeof payloadSchema>, "plan"> & { plan: ImportPlan };
export type AuthorizeBookFulfillment = (transaction?: Db) => Promise<EffectCapability | null>;
export interface BookFulfillmentScope { editionId: string; workIdentityId: string; libraryRoot: string }
const MAX_PAYLOAD = 262_144;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function parseBookImportPayload(serialized: string): BookImportPayload {
  try {
    if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD) throw new Error("limit");
    const raw: unknown = JSON.parse(serialized);
    const parsed = payloadSchema.parse(raw);
    // Validation must not reorder the journal's original serialization or its digest recipe.
    // This schema has no coercions/defaults/transforms; the raw plan now has the proven shape.
    const payload: BookImportPayload = { ...parsed, plan: (raw as { plan: ImportPlan }).plan };
    const file = payload.plan.files[0]!;
    if (payload.planDigest !== digest(payload.plan) ||
        payload.namingRevision !== bookImportNamingRevision(payload.templates) ||
        !path.isAbsolute(payload.libraryRoot) || !path.isAbsolute(file.targetPath) ||
        !path.isAbsolute(file.sourcePath) || !isWithin(payload.libraryRoot, file.targetPath) ||
        path.resolve(file.targetPath) === path.resolve(file.sourcePath) ||
        path.resolve(payload.containment.targetPath) !== path.resolve(file.targetPath) ||
        !isWithin(payload.containment.rootPath, payload.libraryRoot)) throw new Error("scope");
    return payload;
  } catch {
    throw new BookFulfillmentConflict("Book import intent is invalid or exceeds its evidence limit");
  }
}

export async function readBookImportBinding(db: Db, editionId: string) {
  const row = await db.selectFrom("book_editions as edition")
    .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .innerJoin("authors as author", "author.identity_id", "work.author_identity_id")
    .innerJoin("media_identities as wi", "wi.id", "work.identity_id")
    .innerJoin("media_identities as ai", "ai.id", "author.identity_id")
    .select([
      "edition.id as editionId", "edition.kind", "edition.isbn", "edition.language",
      "edition.edition_name as editionName", "work.identity_id as workId",
      "author.identity_id as authorId", "author.name as author", "work.title",
      "work.series_name as series", "work.series_position as seriesPosition", "work.first_published_year as year",
      "wi.kind as workKind", "ai.kind as authorKind",
    ]).where("edition.id", "=", editionId).executeTakeFirst();
  if (!row || row.kind !== "ebook" || row.workKind !== "work" || row.authorKind !== "author")
    throw new BookImportBindingConflict("Original Book binding is unavailable");
  const isbn = await getBookEditionIsbnMetadata(db, row.workId, editionId).catch((error: unknown) => {
    if (error instanceof BookEditionMetadataError)
      throw new BookImportBindingConflict("Original Book ISBN authority requires review");
    throw error;
  });
  const { workKind: _workKind, authorKind: _authorKind, ...fields } = row;
  const parsed = bindingSchema.safeParse({ ...fields, isbnRevision: isbn.revision });
  if (!parsed.success) throw new BookImportBindingConflict("Original Book binding requires review");
  return parsed.data;
}

export async function captureBookImportPayload(
  db: Db, plan: ImportPlan,
  options: {
    editionId: string; libraryRoot: string; containment: TargetContainmentEvidence;
    templates: BookImportTemplates; format: BookImportPayload["format"];
    provenance: BookImportPayload["provenance"];
    namingContext?: BookImportPayload["namingContext"];
    seriesAuthorityRevision?: string;
  }
): Promise<BookImportPayload> {
  const capture = async (trx: Db) => {
    await lockBookIsbnWrite(trx);
    const originalBinding = await readBookImportBinding(trx, options.editionId);
    const seriesAuthority = await getBookWorkSeriesMetadata(trx, originalBinding.workId);
    if (options.seriesAuthorityRevision !== undefined && options.seriesAuthorityRevision !== seriesAuthority.revision)
      throw new BookImportBindingConflict("Book series authority changed after path planning");
    const { author, title, series, seriesPosition, language } = originalBinding;
    return parseBookImportPayload(JSON.stringify({
      version: 1, binding: originalBinding, format: options.format,
      libraryRoot: path.resolve(options.libraryRoot), containment: options.containment,
      plan, planDigest: digest(plan), templates: options.templates,
      namingRevision: bookImportNamingRevision(options.templates), provenance: options.provenance,
      seriesAuthorityRevision: options.seriesAuthorityRevision ?? seriesAuthority.revision,
      namingContext: options.namingContext ?? { author, title, series, seriesPosition, language },
    }));
  };
  return db.isTransaction ? capture(db) : db.transaction().execute(capture);
}

async function lockParents(db: Db, payload: BookImportPayload, pendingSeriesAuthority = true) {
  const b = payload.binding;
  await db.updateTable("book_editions").set({ isbn: sql.ref("isbn") }).where("id", "=", b.editionId).execute();
  await db.updateTable("works").set({ title: sql.ref("title") }).where("identity_id", "=", b.workId).execute();
  await db.updateTable("authors").set({ name: sql.ref("name") }).where("identity_id", "=", b.authorId).execute();
  for (const id of [b.workId, b.authorId].sort())
    await db.updateTable("media_identities").set({ kind: sql.ref("kind") }).where("id", "=", id).execute();
  if (JSON.stringify(await readBookImportBinding(db, b.editionId)) !== JSON.stringify(b))
    throw new BookImportBindingConflict("Original Book binding or ISBN authority changed");
  if (pendingSeriesAuthority) await assertSeriesAuthority(db, payload);
}

async function assertSeriesAuthority(db: Db, payload: BookImportPayload) {
  // Absent legacy witnesses retain their original serialization and recovery contract.
  if (payload.seriesAuthorityRevision === undefined) return;
  try {
    if ((await getBookWorkSeriesMetadata(db, payload.binding.workId)).revision !== payload.seriesAuthorityRevision)
      throw new BookImportBindingConflict("Original Book series authority changed; review the retained import");
  } catch (error) {
    if (error instanceof BookWorkSeriesMetadataError)
      throw new BookImportBindingConflict("Original Book series authority requires review");
    throw error;
  }
}

async function assertProvenance(db: Db, payload: BookImportPayload, allowUnlinked = false) {
  const p = payload.provenance;
  if (p.kind === "direct") return;
  let grabQuery = db.selectFrom("grabs")
    .select(["resource_ref", "representation_slot", "representation_slot_id", "representation_slot_key", "import_plan_id"])
    .where("id", "=", p.grabId)
    .where(evidenceBytes(db, "resource_ref"), "<=", 80)
    .where(evidenceBytes(db, "representation_slot"), "<=", 32)
    .where(evidenceBytes(db, "representation_slot_id"), "<=", 32)
    .where(evidenceBytes(db, "representation_slot_key"), "<=", 32)
    .where(evidenceBytes(db, "import_plan_id"), "<=", 256);
  if (db.isTransaction && isPostgresDb(db)) grabQuery = grabQuery.forUpdate().noWait();
  const grab = await grabQuery.executeTakeFirst();
  const slot = grab?.representation_slot_key ?? grab?.representation_slot ?? grab?.representation_slot_id;
  if (!grab || grab.resource_ref !== p.resourceRef || slot?.trim().toLowerCase() !== payload.format ||
      (grab.import_plan_id !== payload.plan.id && !(allowUnlinked && grab.import_plan_id === null)) ||
      (p.resourceRef !== `book-edition:${payload.binding.editionId}` && p.resourceRef !== `book-work:${payload.binding.workId}`))
    throw new BookFulfillmentConflict("Original Book grab provenance changed");
  if (p.jobId) {
    const job = await db.selectFrom("jobs").select(["type", "resource_ref",
      sql<string | null>`case when ${evidenceBytes(db, "payload")} <= 16384 then payload else null end`.as("payload")])
      .where("id", "=", p.jobId)
      .where(evidenceBytes(db, "type"), "<=", 128)
      .where(evidenceBytes(db, "resource_ref"), "<=", 80).executeTakeFirst();
    if (!job || job.type !== "import.grab" || !job.payload)
      throw new BookFulfillmentConflict("Original Book job provenance changed");
    let decoded: unknown;
    try { decoded = JSON.parse(job.payload); }
    catch { throw new BookFulfillmentConflict("Original Book job provenance changed"); }
    const parsed = z.object({ grabId: uuid }).passthrough().safeParse(decoded);
    if (!parsed.success || parsed.data.grabId !== p.grabId ||
        (job.resource_ref !== null && job.resource_ref !== `grab:${p.grabId}` && job.resource_ref !== p.resourceRef))
      throw new BookFulfillmentConflict("Original Book job provenance changed");
  }
}

async function assertUnoccupied(db: Db, payload: BookImportPayload) {
  if (await db.selectFrom("edition_format_assets").select("edition_id")
    .where("edition_id", "=", payload.binding.editionId).where("format", "=", payload.format).executeTakeFirst())
    throw new BookFulfillmentConflict("Original Book format is already occupied");
  const target = payload.plan.files[0]!.targetPath;
  if (await db.selectFrom("file_assets").select("id").where("path", "=", target).executeTakeFirst() ||
      await db.selectFrom("ownership_claims").select("id").where("path", "=", target)
        .where("owner_kind", "=", "library").where("active", "=", 1).executeTakeFirst())
    throw new BookFulfillmentConflict("Original Book path already has library ownership");
}

/** The journal and its original domain authority are admitted in the same short transaction. */
export async function admitBookImport(db: Db, input: BookImportPayload): Promise<void> {
  if (!db.isTransaction) throw new BookFulfillmentConflict("Book intent admission requires the journal transaction");
  const payload = parseBookImportPayload(JSON.stringify(input));
  await lockBookIsbnWrite(db);
  await lockParents(db, payload);
  await assertProvenance(db, payload, true);
  await assertUnoccupied(db, payload);
  if (await db.selectFrom("book_import_fulfillments").select("plan_id")
    .where("edition_id", "=", payload.binding.editionId).where("format", "=", payload.format)
    .where("status", "=", "pending").executeTakeFirst())
    throw new BookFulfillmentConflict("Book format already has a pending import; review that journal first");
  await db.insertInto("book_import_fulfillments").values({
    plan_id: payload.plan.id, edition_id: payload.binding.editionId, format: payload.format,
    payload: JSON.stringify(payload), materialized_root:
      path.resolve(payload.containment.rootPath) === path.resolve(payload.libraryRoot) ? JSON.stringify(payload.containment) : null,
    status: "pending", file_asset_id: null, created_at: nowIso(), completed_at: null,
  }).execute();
  if (payload.provenance.kind === "grab")
    await db.updateTable("grabs").set({ import_plan_id: payload.plan.id })
      .where("id", "=", payload.provenance.grabId).execute();
}

const evidenceBytes = (db: Db, column: string) => isPostgresDb(db)
  ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
  : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
export async function readBookImportIntent(db: Db, planId: string) {
  if (!z.string().min(1).max(256).safeParse(planId).success) throw new BookFulfillmentConflict();
  const row = await db.selectFrom("book_import_fulfillments").selectAll().where("plan_id", "=", planId)
    .where(evidenceBytes(db, "payload"), "<=", MAX_PAYLOAD)
    .where(evidenceBytes(db, "materialized_root"), "<=", 100_000)
    .where(evidenceBytes(db, "edition_id"), "<=", 36).where(evidenceBytes(db, "format"), "<=", 4)
    .where(evidenceBytes(db, "file_asset_id"), "<=", 36)
    .where(evidenceBytes(db, "created_at"), "<=", 40).where(evidenceBytes(db, "completed_at"), "<=", 40)
    .where("status", "in", ["pending", "completed"]).executeTakeFirst();
  if (!row) throw new BookFulfillmentConflict("Book import intent is missing or exceeds its evidence limit");
  const payload = parseBookImportPayload(row.payload);
  if (row.edition_id !== payload.binding.editionId || row.format !== payload.format || payload.plan.id !== planId ||
      !z.iso.datetime().safeParse(row.created_at).success ||
      (row.status === "pending" && (row.file_asset_id !== null || row.completed_at !== null)) ||
      (row.status === "completed" && (!uuid.safeParse(row.file_asset_id).success || !z.iso.datetime().safeParse(row.completed_at).success)))
    throw new BookFulfillmentConflict("Book import intent evidence is inconsistent");
  let materialized: TargetContainmentEvidence | null = null;
  try { if (row.materialized_root !== null) materialized = containmentSchema.parse(JSON.parse(row.materialized_root)); }
  catch { throw new BookFulfillmentConflict("Book materialized-root evidence is invalid"); }
  if (materialized && (path.resolve(materialized.rootPath) !== path.resolve(payload.libraryRoot) ||
      path.resolve(materialized.targetPath) !== path.resolve(payload.plan.files[0]!.targetPath)))
    throw new BookFulfillmentConflict("Book materialized-root scope changed");
  return { row, payload, materialized };
}

export function bookImportReviewRevision(intent: Awaited<ReturnType<typeof readBookImportIntent>>): string {
  const row = intent.row;
  return digest({ version: 1, planId: row.plan_id, editionId: row.edition_id, format: row.format,
    payload: row.payload, materializedRoot: row.materialized_root, status: row.status,
    fileAssetId: row.file_asset_id, createdAt: row.created_at, completedAt: row.completed_at });
}

export async function recordBookMaterializedRoot(db: Db, planId: string, root: TargetContainmentEvidence) {
  const capture = async (trx: Db) => {
    await lockBookIsbnWrite(trx);
    const seed = await readBookImportIntent(trx, planId);
    if (seed.row.status !== "pending" || path.resolve(root.rootPath) !== path.resolve(seed.payload.libraryRoot) ||
        path.resolve(root.targetPath) !== path.resolve(seed.payload.plan.files[0]!.targetPath) ||
        !(await verifyTargetContainment(seed.payload.containment)) || !(await verifyTargetContainment(root)))
      throw new BookFulfillmentConflict("Book materialized root changed before placement");
    const value = JSON.stringify(containmentSchema.parse(root));
    if (seed.row.materialized_root !== null && seed.row.materialized_root !== value)
      throw new BookFulfillmentConflict("Book materialized root was already bound to a different object");
    await trx.updateTable("book_import_fulfillments").set({ materialized_root: value })
      .where("plan_id", "=", planId).where("status", "=", "pending")
      .where((eb) => eb.or([eb("materialized_root", "is", null), eb("materialized_root", "=", value)])).execute();
  };
  return db.isTransaction ? capture(db) : db.transaction().execute(capture);
}

export async function verifyBookImportTarget(db: Db, planId: string, payload: BookImportPayload): Promise<boolean> {
  try {
    const current = await readBookImportIntent(db, planId);
    if (current.row.status !== "pending" || current.row.payload !== JSON.stringify(payload) ||
        JSON.stringify(await readBookImportBinding(db, payload.binding.editionId)) !== JSON.stringify(payload.binding)) return false;
    await assertSeriesAuthority(db, payload);
    await assertProvenance(db, payload);
    await assertUnoccupied(db, payload);
    return await verifyTargetContainment(payload.containment);
  } catch { return false; }
}

/** Recovery never invokes an executor, touches the download source or derives a new identity. */
export async function fulfillBookImport(
  db: Db, planId: string, scope: BookFulfillmentScope, authorize: AuthorizeBookFulfillment,
  review?: { expectedRevision: string; actorId: string; jobId: string; signal?: AbortSignal }
): Promise<{ fileAssetId: string; targetPath: string; editionId: string; format: BookImportPayload["format"] }> {
  if (db.isTransaction) throw new BookFulfillmentConflict("Book recovery requires its own short transaction");
  const requireAuthority = async (trx?: Db) =>
    assertCapability(await authorize(trx), "DB_MUTATE", "books.import.fulfill");
  await requireAuthority();
  const seed = await readBookImportIntent(db, planId);
  if (review && (!hash.safeParse(review.expectedRevision).success || !uuid.safeParse(review.actorId).success ||
      !uuid.safeParse(review.jobId).success || bookImportReviewRevision(seed) !== review.expectedRevision))
    throw new BookFulfillmentConflict("Book recovery review changed; refresh the original import");
  const { payload } = seed;
  if (payload.binding.editionId !== scope.editionId || payload.binding.workId !== scope.workIdentityId ||
      path.resolve(payload.libraryRoot) !== path.resolve(scope.libraryRoot))
    throw new BookFulfillmentConflict("Book recovery scope or configured root changed");
  const file = payload.plan.files[0]!;
  if (!seed.materialized || !(await verifyTargetContainment(payload.containment)) ||
      !(await verifyTargetContainment(seed.materialized)))
    throw new BookFulfillmentConflict("Book target root evidence changed or is unavailable");
  const journal = await readBoundedImportJournal(db, planId, payload.plan);
  const receipt = await readCompletedImportReceipt(db, payload.plan);
  const snapshot = await sourceContentSnapshot(file.targetPath, {
    deviceId: receipt.deviceId, inode: receipt.inode, type: "file", sizeBytes: receipt.sizeBytes,
  }, review?.signal).catch(() => { review?.signal?.throwIfAborted(); return null; });
  if (!snapshot || snapshot.sha256 !== receipt.sha256)
    throw new BookFulfillmentConflict("Book placed object or complete bytes changed");
  const identity = await statIdentity(file.targetPath);
  const assertObject = async () => {
    review?.signal?.throwIfAborted();
    const current = await lstat(file.targetPath, { bigint: true }).catch(() => null);
    if (!current?.isFile() || String(current.dev) !== receipt.deviceId || String(current.ino) !== receipt.inode ||
        Number(current.size) !== receipt.sizeBytes || String(current.mtimeNs) !== snapshot.mtimeNs ||
        String(current.ctimeNs) !== snapshot.ctimeNs || !(await verifyTargetContainment(payload.containment)) ||
        !(await verifyTargetContainment(seed.materialized!)))
      throw new BookFulfillmentConflict("Book target object changed before attachment");
  };
  await requireAuthority();
  return db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await trx.updateTable("book_import_fulfillments").set({ status: sql.ref("status") }).where("plan_id", "=", planId).execute();
    const current = await readBookImportIntent(trx, planId);
    if (review && bookImportReviewRevision(current) !== review.expectedRevision)
      throw new BookFulfillmentConflict("Book recovery review changed before attachment");
    if (current.row.payload !== seed.row.payload || current.row.materialized_root !== seed.row.materialized_root)
      throw new BookFulfillmentConflict("Book intent changed during verification");
    await lockParents(trx, payload, current.row.status !== "completed");
    await assertProvenance(trx, payload);
    await assertBookImportTemplates(trx, payload.templates);
    const currentJournal = await readBoundedImportJournal(trx, planId, payload.plan);
    if (JSON.stringify(currentJournal) !== JSON.stringify(journal))
      throw new BookFulfillmentConflict("Book completed journal changed during verification");
    await requireAuthority(trx);
    await assertBookImportTemplates(trx, payload.templates);
    await assertObject();
    const result = (fileAssetId: string) => ({ fileAssetId, targetPath: file.targetPath, editionId: scope.editionId, format: payload.format });
    const assertMapping = async (assetId: string) => {
      const intent = await readBookImportIntent(trx, planId);
      const asset = await trx.selectFrom("file_assets")
        .select(["path", "device_id", "inode", "size_bytes", "missing_since"]).where("id", "=", assetId).executeTakeFirst();
      const mappings = await trx.selectFrom("edition_format_assets").selectAll().where("edition_id", "=", scope.editionId)
        .where("format", "=", payload.format).limit(2).execute();
      const assetMappings = await trx.selectFrom("edition_format_assets").select("edition_id")
        .where("file_asset_id", "=", assetId).limit(2).execute();
      const owners = await trx.selectFrom("ownership_claims as claim")
        .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
        .select(["claim.owner_ref", "physical.device_id", "physical.inode", "physical.size_bytes"])
        .where("claim.path", "=", file.targetPath).where("claim.owner_kind", "=", "library")
        .where("claim.active", "=", 1).limit(2).execute();
      if (intent.row.status !== "completed" || intent.row.file_asset_id !== assetId ||
          intent.row.payload !== seed.row.payload || intent.row.materialized_root !== seed.row.materialized_root ||
          !asset || asset.path !== file.targetPath || asset.device_id !== receipt.deviceId || asset.inode !== receipt.inode ||
          Number(asset.size_bytes) !== receipt.sizeBytes || asset.missing_since !== null ||
          mappings.length !== 1 || mappings[0]!.file_asset_id !== assetId || mappings[0]!.part_number !== null ||
          assetMappings.length !== 1 || owners.length !== 1 || owners[0]!.owner_ref !== assetId ||
          owners[0]!.device_id !== receipt.deviceId || owners[0]!.inode !== receipt.inode || Number(owners[0]!.size_bytes) !== receipt.sizeBytes)
        throw new BookFulfillmentConflict("Completed Book mapping no longer matches its original receipt");
    };
    const assertOriginalProof = async () => {
      if (current.row.status !== "completed") await assertSeriesAuthority(trx, payload);
      if (JSON.stringify(await readBoundedImportJournal(trx, planId, payload.plan)) !== JSON.stringify(journal))
        throw new BookFulfillmentConflict("Book original journal or receipt changed before attachment");
      await assertProvenance(trx, payload);
    };
    if (current.row.status === "completed") {
      const assetId = current.row.file_asset_id!;
      await assertMapping(assetId);
      await assertObject();
      await requireAuthority(trx);
      if (JSON.stringify(await readBookImportBinding(trx, scope.editionId)) !== JSON.stringify(payload.binding))
        throw new BookImportBindingConflict("Book binding changed before completed replay");
      await assertBookImportTemplates(trx, payload.templates);
      await assertMapping(assetId);
      await assertOriginalProof();
      await assertObject();
      return result(assetId);
    }
    await assertUnoccupied(trx, payload);
    const now = nowIso(), assetId = randomUUID();
    await trx.insertInto("file_assets").values({
      id: assetId, path: file.targetPath, size_bytes: identity.sizeBytes, mtime: identity.mtime,
      device_id: identity.deviceId, inode: identity.inode, link_count: identity.linkCount,
      verified_at: now, missing_since: null, import_quality: null, import_revision: null,
      media_info: null, quick_hash: null, post_processing_until: null, discovered_at: now, created_at: now, updated_at: now,
    }).execute();
    await new OwnershipGraph(trx).ingestLibraryFile(assetId, file.targetPath, identity);
    await new BookRepository(trx).attachFormatAsset(scope.editionId, assetId, payload.format);
    await new BookMonitoringService(trx).recompute(payload.binding.workId);
    await trx.insertInto("events").values({
      id: randomUUID(), type: "books.import.fulfilled", occurred_at: now, correlation_id: payload.plan.correlationId,
      resource_ref: `book-edition:${scope.editionId}`,
      job_id: review?.jobId ?? (payload.provenance.kind === "grab" ? payload.provenance.jobId : null),
      payload: JSON.stringify({ planId, editionId: scope.editionId, fileAssetId: assetId, format: payload.format,
        ...(review ? { actorId: review.actorId } : {}) }),
    }).execute();
    await trx.updateTable("book_import_fulfillments").set({ status: "completed", file_asset_id: assetId, completed_at: now })
      .where("plan_id", "=", planId).where("status", "=", "pending").execute();
    if (payload.provenance.kind === "grab") {
      const completedGrab = await trx.updateTable("grabs").set({ status: "imported", completed_at: now })
        .where("id", "=", payload.provenance.grabId).where("import_plan_id", "=", planId).executeTakeFirst();
      if (Number(completedGrab.numUpdatedRows) !== 1)
        throw new BookFulfillmentConflict("Book original grab-plan linkage changed before completion");
    }
    await assertObject();
    await requireAuthority(trx);
    if (JSON.stringify(await readBookImportBinding(trx, scope.editionId)) !== JSON.stringify(payload.binding))
      throw new BookImportBindingConflict("Book binding changed before attachment commit");
    await assertBookImportTemplates(trx, payload.templates);
    await assertMapping(assetId);
    await assertOriginalProof();
    await assertObject();
    return result(assetId);
  });
}
