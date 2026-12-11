import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  captureTargetContainment,
  isCopiedMove,
  isWithin,
  readBoundedImportJournal,
  readCompletedImportReceipt,
  sourceContentSnapshot,
  verifyTargetContainment,
  type ImportPlan,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
import {
  parseBookImportPayload,
  readBookImportBinding,
  readBookImportIntent,
} from "./fulfillment.js";
import { bookImportNamingRevision, readBookImportTemplates } from "./import-naming.js";

export class BookOrganizationConflict extends Error {
  constructor(
    message = "Book organization proof is unavailable, ambiguous or changed",
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "BookOrganizationConflict";
  }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = z.uuid();
const id = z.string().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const absolute = text(16_384).refine(path.isAbsolute);
const objectId = z.string().regex(/^\d{1,64}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const format = z.enum(["epub", "pdf", "mobi", "azw3"]);
const scopeSchema = z
  .object({
    workIdentityId: uuid,
    editionId: uuid,
    fileAssetId: uuid,
    format,
    libraryRoot: absolute,
  })
  .strict();
export type BookOrganizationScope = z.infer<typeof scopeSchema>;
const bindingSchema = z
  .object({
    editionId: uuid,
    workId: uuid,
    authorId: uuid,
    kind: z.literal("ebook"),
    isbn: z.string().max(256).nullable(),
    isbnRevision: hash,
    language: z.string().max(1000).nullable(),
    editionName: z.string().max(1000).nullable(),
    author: text(1000),
    title: text(1000),
    series: z.string().max(1000).nullable(),
    seriesPosition: z.number().finite().nullable(),
    year: z.number().int().nullable(),
  })
  .strict();
const receiptSchema = z
  .object({
    type: z.literal("file"),
    deviceId: objectId,
    inode: objectId,
    sizeBytes: integer,
    sha256: hash,
    linkCount: integer.min(1).optional(),
  })
  .strict();
const containmentSchema = z
  .object({
    rootPath: absolute,
    rootRealPath: absolute,
    rootDeviceId: objectId,
    rootInode: objectId,
    relativePath: text(16_384),
    targetPath: absolute,
  })
  .strict();
const assetSchema = z
  .object({
    id: uuid,
    path: absolute,
    deviceId: objectId,
    inode: objectId,
    sizeBytes: integer,
    linkCount: z.literal(1),
  })
  .strict();
const evidenceSchema = z
  .object({
    version: z.literal(1),
    scope: scopeSchema,
    binding: bindingSchema,
    asset: assetSchema,
    original: z.object({ planId: id, path: absolute, receipt: receiptSchema }).strict(),
    latest: z
      .object({ planId: id, path: absolute, receipt: receiptSchema, renameCount: integer.max(32) })
      .strict(),
    containment: containmentSchema,
    naming: z
      .object({
        templates: z
          .object({
            authorFolder: z.string().min(1).max(1000),
            bookFile: z.string().min(1).max(1000),
          })
          .strict(),
        revision: z.string().regex(/^book-naming:v1:[a-f0-9]{64}$/),
      })
      .strict(),
    source: z
      .object({ sha256: hash, mtimeNs: objectId, ctimeNs: objectId, metadataRevision: hash })
      .strict(),
    revision: hash,
  })
  .strict();
export type BookOrganizationEvidence = z.infer<typeof evidenceSchema>;
export interface BookOrganizationRenamePayload {
  version: 1;
  kind: "book-organization";
  originalPlanId: string;
  previousPlanId: string | null;
  afterCancellation: string | null;
  seriesAuthorityRevision?: string | undefined;
  source: BookOrganizationEvidence;
  targetContainment: TargetContainmentEvidence;
  plan: ImportPlan;
}
const wireSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("book-organization"),
    originalPlanId: id,
    previousPlanId: id.nullable(),
    afterCancellation: hash.nullable().default(null),
    seriesAuthorityRevision: hash.optional(),
    source: evidenceSchema,
    targetContainment: containmentSchema,
    plan: z.unknown(),
  })
  .strict();
function requireProof(condition: unknown, message?: string): asserts condition {
  if (!condition) throw new BookOrganizationConflict(message);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sameReceipt = (a: z.infer<typeof receiptSchema>, b: z.infer<typeof receiptSchema>) =>
  a.type === b.type &&
  a.deviceId === b.deviceId &&
  a.inode === b.inode &&
  a.sizeBytes === b.sizeBytes &&
  a.sha256 === b.sha256;
const sameRoot = (a: TargetContainmentEvidence, b: TargetContainmentEvidence) =>
  path.resolve(a.rootPath) === path.resolve(b.rootPath) &&
  path.resolve(a.rootRealPath) === path.resolve(b.rootRealPath) &&
  a.rootDeviceId === b.rootDeviceId &&
  a.rootInode === b.rootInode;
const stableBinding = (binding: z.infer<typeof bindingSchema>) => ({
  editionId: binding.editionId,
  workId: binding.workId,
  authorId: binding.authorId,
  kind: binding.kind,
  isbn: binding.isbn,
  isbnRevision: binding.isbnRevision,
});
function validateContainment(value: TargetContainmentEvidence, root: string, target: string) {
  requireProof(
    path.resolve(value.rootPath) === path.resolve(root) &&
      value.targetPath === target &&
      isWithin(root, target) &&
      value.relativePath === path.relative(value.rootRealPath, target).split(path.sep).join("/") &&
      path.resolve(value.rootRealPath, ...value.relativePath.split("/")) === path.resolve(target)
  );
}
function boundedInput(value: unknown, limit: number) {
  if (typeof value === "string") {
    requireProof(Buffer.byteLength(value, "utf8") <= limit);
    return JSON.parse(value) as unknown;
  }
  requireProof(Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") <= limit);
  return value;
}
function conflict(error: unknown): never {
  if (error instanceof BookOrganizationConflict) throw error;
  throw new BookOrganizationConflict(undefined, { cause: error });
}

export function parseBookOrganizationEvidence(value: unknown): BookOrganizationEvidence {
  try {
    const evidence = evidenceSchema.parse(boundedInput(value, 64_000));
    const { revision, ...body } = evidence;
    requireProof(revision === digest(body));
    requireProof(
      evidence.binding.editionId === evidence.scope.editionId &&
        evidence.binding.workId === evidence.scope.workIdentityId &&
        evidence.asset.id === evidence.scope.fileAssetId &&
        evidence.asset.path === evidence.latest.path &&
        evidence.asset.deviceId === evidence.latest.receipt.deviceId &&
        evidence.asset.inode === evidence.latest.receipt.inode &&
        evidence.asset.sizeBytes === evidence.latest.receipt.sizeBytes &&
        evidence.source.sha256 === evidence.latest.receipt.sha256 &&
        sameReceipt(evidence.original.receipt, evidence.latest.receipt) &&
        isWithin(evidence.scope.libraryRoot, evidence.original.path)
    );
    requireProof(evidence.naming.revision === bookImportNamingRevision(evidence.naming.templates));
    if (evidence.latest.renameCount === 0)
      requireProof(
        evidence.latest.planId === evidence.original.planId &&
          evidence.latest.path === evidence.original.path
      );
    else requireProof(evidence.latest.planId !== evidence.original.planId);
    validateContainment(evidence.containment, evidence.scope.libraryRoot, evidence.asset.path);
    return evidence;
  } catch (error) {
    return conflict(error);
  }
}

export function parseBookOrganizationRenamePayload(value: unknown): BookOrganizationRenamePayload {
  try {
    const wire = wireSchema.parse(boundedInput(value, 262_144));
    const source = parseBookOrganizationEvidence(wire.source);
    const binding = source.binding;
    // Reuse Book's strict one-file plan validator, retaining the journal's original wire order.
    const { plan } = parseBookImportPayload(
      JSON.stringify({
        version: 1,
        binding,
        format: source.scope.format,
        libraryRoot: source.scope.libraryRoot,
        containment: wire.targetContainment,
        plan: wire.plan,
        planDigest: digest(wire.plan),
        templates: source.naming.templates,
        namingRevision: source.naming.revision,
        namingContext: {
          author: binding.author,
          title: binding.title,
          series: binding.series,
          seriesPosition: binding.seriesPosition,
          language: binding.language,
        },
        provenance: { kind: "direct" },
      })
    );
    const file = plan.files[0]!;
    requireProof(
      plan.id !== source.original.planId &&
        plan.id !== source.latest.planId &&
        wire.originalPlanId === source.original.planId &&
        wire.previousPlanId === (source.latest.renameCount === 0 ? null : source.latest.planId) &&
        source.latest.renameCount < 32 &&
        !plan.preserveSource &&
        plan.captureTargetIdentity === true &&
        file.strategy === "move" &&
        !file.crossDevice && !isCopiedMove(file) &&
        file.sourcePath === source.asset.path &&
        file.sourceDevice === source.asset.deviceId &&
        file.sourceInode === source.asset.inode &&
        file.sizeBytes === source.asset.sizeBytes &&
        file.sourceLinkCount === 1 &&
        file.targetDevice === file.sourceDevice &&
        file.sourceContentSha256 === source.source.sha256 &&
        path.resolve(file.sourcePath) !== path.resolve(file.targetPath) &&
        sameRoot(source.containment, wire.targetContainment)
    );
    validateContainment(wire.targetContainment, source.scope.libraryRoot, file.targetPath);
    return { ...wire, source, plan };
  } catch (error) {
    return conflict(error);
  }
}

const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const bounded = (db: Db, column: string, limit: number) =>
  sql<
    string | null
  >`case when ${bytes(db, column)} <= ${limit} then ${sql.ref(column)} else null end`;
const numberSql = (column: string) =>
  sql<
    number | null
  >`case when ${sql.ref(column)} >= 0 and ${sql.ref(column)} <= ${Number.MAX_SAFE_INTEGER} then ${sql.ref(column)} else null end`;

async function currentBinding(db: Db, scope: BookOrganizationScope) {
  // The shared domain reader intentionally returns raw ISBN/manual authority. Bound every text
  // it hydrates first, within this same repeatable snapshot or the caller's ISBN-guarded writer.
  const parent = await db
    .selectFrom("book_editions as e")
    .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
    .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .innerJoin("media_identities as wi", "wi.id", "w.identity_id")
    .innerJoin("media_identities as ai", "ai.id", "a.identity_id")
    .select(
      sql<number>`case when ${bytes(db, "e.isbn")} <= 256 and ${bytes(db, "e.language")} <= 4000
      and ${bytes(db, "e.edition_name")} <= 4000 and ${bytes(db, "e.narrator")} <= 4000
      and ${bytes(db, "w.title")} <= 4000 and ${bytes(db, "w.series_name")} <= 4000
      and ${bytes(db, "a.name")} <= 4000 and ${bytes(db, "a.identity_id")} <= 36 then 1 else 0 end`.as(
        "valid"
      )
    )
    .where("e.id", "=", scope.editionId)
    .where("e.kind", "=", "ebook")
    .where("wi.kind", "=", "work")
    .where("ai.kind", "=", "author")
    .where("w.identity_id", "=", scope.workIdentityId)
    .executeTakeFirst();
  requireProof(parent?.valid === 1);
  const fields = await db
    .selectFrom("book_edition_metadata_fields")
    .select(
      sql<number>`case when field in ('isbn','language','editionName') and ${bytes(db, "value_json")} <= 4096
      and ${bytes(db, "source_provider")} <= 32 and ${bytes(db, "locked_at")} <= 40
      and ${bytes(db, "updated_at")} <= 40 then 1 else 0 end`.as("valid")
    )
    .where("edition_id", "=", scope.editionId)
    .limit(4)
    .execute();
  requireProof(fields.length <= 3 && fields.every((row) => row.valid === 1));
  return bindingSchema.parse(await readBookImportBinding(db, scope.editionId));
}

async function canonical(
  db: Db,
  scope: BookOrganizationScope,
  expectedPath: string,
  receipt: z.infer<typeof receiptSchema>
) {
  const raw = await db
    .selectFrom("file_assets")
    .select([
      "id",
      bounded(db, "path", 16_384).as("path"),
      bounded(db, "device_id", 64).as("deviceId"),
      bounded(db, "inode", 64).as("inode"),
      numberSql("size_bytes").as("sizeBytes"),
      numberSql("link_count").as("linkCount"),
      sql<number>`case when missing_since is null and post_processing_until is null then 1 else 0 end`.as(
        "available"
      ),
    ])
    .where("id", "=", scope.fileAssetId)
    .executeTakeFirst();
  requireProof(raw?.available === 1);
  const { available: _available, ...fields } = raw;
  const asset = assetSchema.parse(fields);
  requireProof(
    asset.path === expectedPath &&
      asset.deviceId === receipt.deviceId &&
      asset.inode === receipt.inode &&
      asset.sizeBytes === receipt.sizeBytes
  );
  const mappings = await db
    .selectFrom("edition_format_assets")
    .select([
      bounded(db, "edition_id", 36).as("editionId"),
      bounded(db, "format", 4).as("format"),
      bounded(db, "file_asset_id", 36).as("fileAssetId"),
      "part_number",
    ])
    .where((eb) =>
      eb.or([
        eb("file_asset_id", "=", scope.fileAssetId),
        eb.and([eb("edition_id", "=", scope.editionId), eb("format", "=", scope.format)]),
      ])
    )
    .limit(2)
    .execute();
  requireProof(
    mappings.length === 1 &&
      mappings[0]!.editionId === scope.editionId &&
      mappings[0]!.format === scope.format &&
      mappings[0]!.fileAssetId === scope.fileAssetId &&
      mappings[0]!.part_number === null
  );
  for (const table of [
    "movie_edition_files",
    "movie_representation_files",
    "music_representation_files",
    "movie_file_assignments",
    "episode_file_mappings",
    "episode_representation_files",
    "series_file_assignments",
    "track_file_mappings",
    "music_file_assignments",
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
        .where("file_asset_id", "=", scope.fileAssetId)
        .limit(1)
        .executeTakeFirst())
    );
  const aliases = await db
    .selectFrom("file_assets")
    .select(bounded(db, "id", 36).as("id"))
    .where((eb) =>
      eb.or([
        eb("path", "=", expectedPath),
        eb.and([eb("device_id", "=", receipt.deviceId), eb("inode", "=", receipt.inode)]),
      ])
    )
    .limit(2)
    .execute();
  requireProof(aliases.length === 1 && aliases[0]!.id === scope.fileAssetId);
  const physical = await db
    .selectFrom("physical_files")
    .select([
      bounded(db, "id", 36).as("id"),
      numberSql("size_bytes").as("sizeBytes"),
      numberSql("link_count").as("linkCount"),
    ])
    .where("device_id", "=", receipt.deviceId)
    .where("inode", "=", receipt.inode)
    .limit(2)
    .execute();
  requireProof(
    physical.length === 1 &&
      uuid.safeParse(physical[0]!.id).success &&
      physical[0]!.sizeBytes === receipt.sizeBytes &&
      physical[0]!.linkCount === 1
  );
  const owners = await db
    .selectFrom("ownership_claims")
    .select([
      bounded(db, "id", 36).as("id"),
      bounded(db, "physical_file_id", 36).as("physicalId"),
      bounded(db, "owner_ref", 36).as("ownerRef"),
      bounded(db, "path", 16_384).as("path"),
      sql<number>`case when owner_kind = 'library' and removed_at is null then 1 else 0 end`.as(
        "library"
      ),
    ])
    .where("active", "=", 1)
    .where((eb) =>
      eb.or([
        eb("physical_file_id", "=", physical[0]!.id!),
        eb("path", "=", expectedPath),
        eb.and([eb("owner_kind", "=", "library"), eb("owner_ref", "=", scope.fileAssetId)]),
      ])
    )
    .limit(2)
    .execute();
  requireProof(
    owners.length === 1 &&
      uuid.safeParse(owners[0]!.id).success &&
      owners[0]!.library === 1 &&
      owners[0]!.physicalId === physical[0]!.id &&
      owners[0]!.ownerRef === scope.fileAssetId &&
      owners[0]!.path === expectedPath
  );
  requireProof(
    !(await db
      .selectFrom("torrent_content")
      .select(sql<number>`1`.as("present"))
      .where("missing", "=", 0)
      .where((eb) =>
        eb.or([eb("physical_file_id", "=", physical[0]!.id!), eb("abs_path", "=", expectedPath)])
      )
      .limit(1)
      .executeTakeFirst())
  );
  return {
    asset,
    proof: { mappings, physical, owners: owners.map(({ path: _path, ...owner }) => owner) },
  };
}

interface Options {
  excludePlanId?: string;
  currentPath?: string;
  ignoreNaming?: boolean;
}
async function state(db: Db, scope: BookOrganizationScope, options: Options = {}) {
  requireProof(
    !(await db
      .selectFrom("book_import_fulfillments")
      .select(sql<number>`1`.as("present"))
      .where("edition_id", "=", scope.editionId)
      .where("status", "=", "pending")
      .limit(1)
      .executeTakeFirst())
  );
  const origins = await db
    .selectFrom("book_import_fulfillments")
    .select(bounded(db, "plan_id", 256).as("planId"))
    .where("file_asset_id", "=", scope.fileAssetId)
    .limit(2)
    .execute();
  requireProof(origins.length === 1 && origins[0]!.planId);
  const original = await readBookImportIntent(db, origins[0]!.planId);
  const payload = original.payload;
  requireProof(
    original.row.status === "completed" &&
      original.row.edition_id === scope.editionId &&
      original.row.format === scope.format &&
      payload.binding.workId === scope.workIdentityId &&
      payload.binding.editionId === scope.editionId &&
      path.resolve(payload.libraryRoot) === path.resolve(scope.libraryRoot) &&
      original.materialized
  );
  const binding = await currentBinding(db, scope);
  requireProof(same(stableBinding(binding), stableBinding(payload.binding)));
  const receipt = receiptSchema.parse(await readCompletedImportReceipt(db, payload.plan));
  const originalJournal = await readBoundedImportJournal(db, payload.plan.id, payload.plan);
  const rows = await db
    .selectFrom("rename_operations")
    .select([
      bounded(db, "plan_id", 256).as("planId"),
      bounded(db, "resource_ref", 80).as("resourceRef"),
      bounded(db, "file_asset_id", 36).as("fileAssetId"),
      bounded(db, "active_file_asset_id", 36).as("activeFileAssetId"),
      sql<number>`case when active_file_asset_id is null then 1 else 0 end`.as("inactive"),
      bounded(db, "payload", 262_144).as("payload"),
      sql<
        string | null
      >`case when status in ('planned','executing','metadata_pending','completed','needs_review','cancelled') then status else null end`.as(
        "status"
      ),
    ])
    .where((eb) =>
      eb.or([
        eb("file_asset_id", "=", scope.fileAssetId),
        eb("active_file_asset_id", "=", scope.fileAssetId),
      ])
    )
    .where((eb) =>
      eb.or([eb("status", "!=", "cancelled"), eb("active_file_asset_id", "is not", null)])
    )
    .orderBy("plan_id")
    .limit(34)
    .execute();
  requireProof(rows.length <= (options.excludePlanId ? 33 : 32));
  const links: { row: (typeof rows)[number]; payload: BookOrganizationRenamePayload }[] = [];
  let excluded: BookOrganizationRenamePayload | undefined;
  for (const row of rows) {
    requireProof(
      row.planId &&
        row.payload &&
        row.resourceRef === `book-edition:${scope.editionId}` &&
        row.fileAssetId === scope.fileAssetId
    );
    const proof = parseBookOrganizationRenamePayload(row.payload);
    requireProof(
      proof.plan.id === row.planId &&
        same(proof.source.scope, scope) &&
        proof.originalPlanId === payload.plan.id &&
        same(stableBinding(proof.source.binding), stableBinding(payload.binding))
    );
    if (row.planId === options.excludePlanId) {
      requireProof(
        (row.status === "completed" && row.inactive === 1) ||
          (["planned", "executing", "metadata_pending", "needs_review"].includes(
            row.status ?? ""
          ) &&
            row.activeFileAssetId === scope.fileAssetId)
      );
      excluded = proof;
    } else {
      requireProof(row.status === "completed" && row.inactive === 1);
      links.push({ row, payload: proof });
    }
  }
  requireProof(options.excludePlanId === undefined || excluded);
  requireProof(links.length <= 32);
  const originalPath = payload.plan.files[0]!.targetPath;
  // Canonical identity is invariant across same-device renames; staged path changes are normalized.
  const expectedPath =
    options.currentPath ??
    (links.length
      ? (() => {
          const predecessors = new Set(links.map((link) => link.payload.previousPlanId));
          const tips = links.filter((link) => !predecessors.has(link.payload.plan.id));
          requireProof(tips.length === 1);
          return tips[0]!.payload.plan.files[0]!.targetPath;
        })()
      : originalPath);
  const current = await canonical(db, scope, expectedPath, receipt);
  const proofBase = { intent: original.row, journal: originalJournal, canonical: current.proof };
  const history: unknown[] = [];
  let metadataRevision = digest({ ...proofBase, history });
  let currentPath = originalPath,
    previousPlanId: string | null = null;
  let currentReceipt = receipt;
  let containment = original.materialized;
  const visited = new Set([payload.plan.id]);
  const renameCount = links.length;
  while (links.length) {
    const candidates = links.filter((link) => link.payload.previousPlanId === previousPlanId);
    requireProof(candidates.length === 1);
    const next = candidates[0]!,
      proof = next.payload,
      source = proof.source;
    const file = proof.plan.files[0]!;
    requireProof(
      source.original.planId === payload.plan.id &&
        source.original.path === originalPath &&
        same(source.original.receipt, receipt) &&
        source.latest.planId === (previousPlanId ?? payload.plan.id) &&
        source.latest.path === currentPath &&
        same(source.latest.receipt, currentReceipt) &&
        source.latest.renameCount === history.length &&
        source.source.metadataRevision === metadataRevision &&
        source.asset.path === currentPath &&
        sameRoot(source.containment, containment) &&
        sameRoot(proof.targetContainment, containment) &&
        !visited.has(proof.plan.id)
    );
    const movedReceipt = receiptSchema.parse(await readCompletedImportReceipt(db, proof.plan));
    requireProof(sameReceipt(movedReceipt, receipt));
    const movedJournal = await readBoundedImportJournal(db, proof.plan.id, proof.plan);
    history.push({ row: next.row, journal: movedJournal });
    metadataRevision = digest({ ...proofBase, history });
    currentPath = file.targetPath;
    currentReceipt = movedReceipt;
    containment = proof.targetContainment;
    previousPlanId = proof.plan.id;
    visited.add(proof.plan.id);
    links.splice(links.indexOf(next), 1);
  }
  if (excluded)
    requireProof(
      excluded.source.latest.planId === (previousPlanId ?? payload.plan.id) &&
        excluded.source.latest.path === currentPath &&
        excluded.source.latest.renameCount === renameCount &&
        excluded.source.source.metadataRevision === metadataRevision &&
        sameRoot(excluded.source.containment, containment)
    );
  if (options.currentPath !== undefined) {
    requireProof(excluded && options.currentPath === excluded.plan.files[0]!.targetPath);
  } else requireProof(expectedPath === currentPath);
  const templates = options.ignoreNaming ? null : await readBookImportTemplates(db);
  return {
    binding,
    asset: current.asset,
    original: { planId: payload.plan.id, path: originalPath, receipt },
    latest: {
      planId: previousPlanId ?? payload.plan.id,
      path: currentPath,
      receipt: currentReceipt,
      renameCount,
    },
    containment,
    templates,
    metadataRevision,
    excluded,
    originalContainment: payload.containment,
  };
}

/** No hash and no filesystem access: callers hold ISBN -> Edition/Work/asset admission themselves. */
export async function assertBookOrganizationMetadata(
  db: Db,
  value: BookOrganizationEvidence,
  options: Options = {}
): Promise<void> {
  try {
    const evidence = parseBookOrganizationEvidence(value);
    if (options.excludePlanId !== undefined) id.parse(options.excludePlanId);
    if (options.currentPath !== undefined) absolute.parse(options.currentPath);
    const current = await state(db, evidence.scope, options);
    requireProof(
      same(
        options.ignoreNaming ? stableBinding(current.binding) : current.binding,
        options.ignoreNaming ? stableBinding(evidence.binding) : evidence.binding
      ) &&
        same(current.original, evidence.original) &&
        same(current.latest, evidence.latest) &&
        sameRoot(current.containment, evidence.containment) &&
        current.metadataRevision === evidence.source.metadataRevision
    );
    requireProof(
      same(current.asset, { ...evidence.asset, path: options.currentPath ?? evidence.asset.path })
    );
    if (options.ignoreNaming) {
      requireProof(
        current.excluded &&
          current.excluded.source.revision === evidence.revision &&
          (options.currentPath === undefined ||
            options.currentPath === current.excluded.plan.files[0]!.targetPath)
      );
      const moved = await readCompletedImportReceipt(db, current.excluded.plan);
      requireProof(sameReceipt(receiptSchema.parse(moved), evidence.latest.receipt));
    } else requireProof(same(current.templates, evidence.naming.templates));
  } catch (error) {
    return conflict(error);
  }
}

/** Full-file proof is deliberately outside every SQL writer transaction. No mutation is performed. */
export async function readBookOrganizationBinding(
  db: Db,
  input: BookOrganizationScope,
  excludePlanId?: string
): Promise<BookOrganizationEvidence> {
  try {
    requireProof(
      !db.isTransaction,
      "Book organization hashing requires an outside-transaction reader"
    );
    const scope = scopeSchema.parse(input);
    const transaction = db.transaction();
    const current = await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute((trx) =>
      state(trx, scope, { ...(excludePlanId === undefined ? {} : { excludePlanId }) })
    );
    requireProof(current.templates);
    const containment = await captureTargetContainment(scope.libraryRoot, current.asset.path);
    requireProof(
      sameRoot(containment, current.containment) &&
        (await verifyTargetContainment(current.originalContainment)) &&
        (await verifyTargetContainment(current.containment)) &&
        (await verifyTargetContainment(containment))
    );
    const snapshot = await sourceContentSnapshot(current.asset.path, {
      ...current.latest.receipt,
      linkCount: 1,
    });
    requireProof(
      snapshot.sha256 === current.latest.receipt.sha256 && snapshot.identity.linkCount === 1
    );
    const body = {
      version: 1 as const,
      scope,
      binding: current.binding,
      asset: current.asset,
      original: current.original,
      latest: current.latest,
      containment,
      naming: {
        templates: current.templates,
        revision: bookImportNamingRevision(current.templates),
      },
      source: {
        sha256: snapshot.sha256,
        mtimeNs: snapshot.mtimeNs,
        ctimeNs: snapshot.ctimeNs,
        metadataRevision: current.metadataRevision,
      },
    };
    // Normalize object-key order before computing the public private-evidence CAS recipe.
    const normalized = evidenceSchema.parse({ ...body, revision: "0".repeat(64) });
    const { revision: _revision, ...canonicalBody } = normalized;
    const evidence = parseBookOrganizationEvidence({
      ...canonicalBody,
      revision: digest(canonicalBody),
    });
    const verifyTransaction = db.transaction();
    await (
      isPostgresDb(db) ? verifyTransaction.setIsolationLevel("repeatable read") : verifyTransaction
    ).execute((trx) =>
      assertBookOrganizationMetadata(
        trx,
        evidence,
        excludePlanId === undefined ? {} : { excludePlanId }
      )
    );
    const final = await lstat(current.asset.path, { bigint: true });
    requireProof(
      final.isFile() &&
        String(final.dev) === current.asset.deviceId &&
        String(final.ino) === current.asset.inode &&
        Number(final.size) === current.asset.sizeBytes &&
        Number(final.nlink) === 1 &&
        String(final.mtimeNs) === snapshot.mtimeNs &&
        String(final.ctimeNs) === snapshot.ctimeNs &&
        (await verifyTargetContainment(containment))
    );
    return evidence;
  } catch (error) {
    return conflict(error);
  }
}
