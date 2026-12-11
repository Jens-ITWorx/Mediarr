import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { nowIso, sql, isPostgresDb, type Db } from "@mediarr/database";
import {
  OwnershipGraph,
  readBoundedImportJournal,
  readCompletedImportReceipt,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  isWithin,
  hasOtherAudiobookPartReferences,
  type ImportPlan,
  type ReviewedRecycle,
} from "@mediarr/storage";
import { AudiobookRepository } from "./repository.js";
import {
  AudiobookFulfillmentConflict,
  lockAudiobookImportParents,
  requirePersistedAudiobookDurationSeconds,
  requireAudiobookMetadata,
  type AudiobookFulfillmentPayload,
  type AuthorizeAudiobookMetadata,
} from "./fulfillment.js";
import {
  boundedCell,
  cellBytes,
  generationDigest,
  readGenerationAuthority,
} from "./generation-authority.js";
import type { M4bProvenance } from "./m4b.js";
import { getAudiobookChapterMetadata } from "./chapter-metadata.js";

export const MAX_GENERATED_FULFILLMENT_BYTES = 262_144;
export const MAX_GENERATED_SOURCE_MANIFEST_BYTES = 131_072;
export const MAX_GENERATED_SOURCE_COUNT = 4096;
export type GeneratedSource = {
  partId: string;
  fileAssetId: string;
  path: string;
  reviewed: ReviewedRecycle;
};
export interface GeneratedAudiobookPayload extends AudiobookFulfillmentPayload {
  purpose: "generated-m4b";
  bindingVersion: 2;
  durationStorageVersion?: 1;
  generation: {
    authorityRevision: string;
    sourceRepresentationId: string;
    sourcePolicy: "retain" | "recycle";
    sources: GeneratedSource[];
    provenance: M4bProvenance;
    planDigest: string;
  };
}
declare const generatedCompletionBrand: unique symbol;
export interface GeneratedAudiobookCompletion {
  readonly [generatedCompletionBrand]: true;
}
const completionChecks = new WeakMap<GeneratedAudiobookCompletion, (db: Db) => Promise<void>>();

/** Reuses the issued full-byte proof without rehashing per source. No SQL writes; callers must
 * separately retain current job, metadata and effect authority before any destructive action. */
export async function assertGeneratedAudiobookCompletion(
  db: Db,
  completion: GeneratedAudiobookCompletion
): Promise<void> {
  const verify = completionChecks.get(completion);
  if (!verify) throw conflict();
  await verify(db);
}
const conflict = () =>
  new AudiobookFulfillmentConflict(
    "Generated M4B evidence changed or is unavailable; review before recovering"
  );
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  Buffer.byteLength(v) <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(v);
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const finite = (v: unknown) =>
  v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
const exactKeys = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).sort().join(",") === keys.sort().join(",");
export function serializeGeneratedFulfillment(value: GeneratedAudiobookPayload): string {
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > MAX_GENERATED_FULFILLMENT_BYTES) throw conflict();
  parseGeneratedFulfillment(raw);
  return raw;
}
export function checkGeneratedSourceBudget(sources: readonly GeneratedSource[]): void {
  if (
    !sources.length ||
    sources.length > MAX_GENERATED_SOURCE_COUNT ||
    Buffer.byteLength(JSON.stringify(sources)) > MAX_GENERATED_SOURCE_MANIFEST_BYTES
  )
    throw conflict();
}
export function parseGeneratedFulfillment(raw: string): GeneratedAudiobookPayload {
  if (Buffer.byteLength(raw) > MAX_GENERATED_FULFILLMENT_BYTES) throw conflict();
  let p: unknown;
  try {
    p = JSON.parse(raw);
  } catch {
    throw conflict();
  }
  if (
    !record(p) ||
    !exactKeys(p, [
      "version",
      "purpose",
      "bindingVersion",
      "binding",
      "libraryRoot",
      "targets",
      "parts",
      "chapters",
      "kind",
      "container",
      "quality",
      "isDefault",
      "totalDurationSeconds",
      "generation",
      ...(Object.hasOwn(p, "durationStorageVersion") ? ["durationStorageVersion"] : []),
    ]) ||
    p.version !== 1 ||
    p.purpose !== "generated-m4b" ||
    p.bindingVersion !== 2 ||
    (Object.hasOwn(p, "durationStorageVersion") && p.durationStorageVersion !== 1) ||
    !text(p.binding, 32768) ||
    !text(p.libraryRoot, 8192) ||
    !path.isAbsolute(p.libraryRoot) ||
    p.kind !== "single-file" ||
    !text(p.container, 1000) ||
    !(p.quality === null || text(p.quality, 1000)) ||
    typeof p.isDefault !== "boolean" ||
    !finite(p.totalDurationSeconds) ||
    !Array.isArray(p.parts) ||
    p.parts.length !== 1 ||
    !Array.isArray(p.targets) ||
    p.targets.length !== 1 ||
    !Array.isArray(p.chapters) ||
    p.chapters.length !== 0 ||
    !record(p.generation)
  )
    throw conflict();
  const part = p.parts[0],
    target = p.targets[0],
    g = p.generation;
  if (
    !record(part) ||
    !exactKeys(part, ["target", "disc", "part", "title", "durationSeconds"]) ||
    !text(part.target, 8192) ||
    !path.isAbsolute(part.target) ||
    path.extname(part.target).toLowerCase() !== ".m4b" ||
    part.disc !== 1 ||
    part.part !== 1 ||
    !(part.title === null || text(part.title, 8192)) ||
    !finite(part.durationSeconds) ||
    !record(target) ||
    !exactKeys(target, [
      "rootPath",
      "rootRealPath",
      "rootDeviceId",
      "rootInode",
      "relativePath",
      "targetPath",
    ]) ||
    ![target.rootPath, target.rootRealPath, target.relativePath, target.targetPath].every((v) =>
      text(v, 8192)
    ) ||
    ![target.rootDeviceId, target.rootInode].every(
      (v) => typeof v === "string" && /^\d{1,64}$/.test(v)
    ) ||
    path.resolve(target.targetPath as string) !== path.resolve(part.target) ||
    !path.isAbsolute(target.rootPath as string) ||
    !path.isAbsolute(target.rootRealPath as string) ||
    !isWithin(path.resolve(target.rootPath as string), path.resolve(p.libraryRoot)) ||
    !isWithin(path.resolve(p.libraryRoot), path.resolve(part.target)) ||
    (target.relativePath as string)
      .split("/")
      .some((p) => !p || p === "." || p === ".." || p.includes("\\")) ||
    path.resolve(target.rootRealPath as string, ...(target.relativePath as string).split("/")) !==
      path.resolve(part.target) ||
    !exactKeys(g, [
      "authorityRevision",
      "sourceRepresentationId",
      "sourcePolicy",
      "sources",
      "provenance",
      "planDigest",
    ]) ||
    !hash(g.authorityRevision) ||
    !uuid(g.sourceRepresentationId) ||
    !hash(g.planDigest) ||
    !["retain", "recycle"].includes(g.sourcePolicy as string) ||
    !Array.isArray(g.sources) ||
    !record(g.provenance)
  )
    throw conflict();
  checkGeneratedSourceBudget(g.sources as GeneratedSource[]);
  const ids = new Set(),
    paths = new Set(),
    parts = new Set(),
    assets = new Set();
  for (const s of g.sources) {
    if (
      !record(s) ||
      !exactKeys(s, ["partId", "fileAssetId", "path", "reviewed"]) ||
      !uuid(s.partId) ||
      !uuid(s.fileAssetId) ||
      !text(s.path, 8192) ||
      !path.isAbsolute(s.path) ||
      !record(s.reviewed)
    )
      throw conflict();
    const r = s.reviewed,
      e = r.expectedSource;
    if (
      !exactKeys(r, ["intentId", "expectedSource", "sha256", "expectedMtime"]) ||
      !uuid(r.intentId) ||
      !hash(r.sha256) ||
      !text(r.expectedMtime, 40) ||
      !Number.isFinite(Date.parse(r.expectedMtime)) ||
      !record(e) ||
      !exactKeys(e, ["deviceId", "inode", "type", "sizeBytes", "linkCount"]) ||
      e.type !== "file" ||
      ![e.deviceId, e.inode].every((v) => typeof v === "string" && /^\d{1,64}$/.test(v)) ||
      !Number.isSafeInteger(e.sizeBytes) ||
      (e.sizeBytes as number) < 0 ||
      !Number.isSafeInteger(e.linkCount) ||
      (e.linkCount as number) < 1 ||
      ids.has(r.intentId) ||
      paths.has(s.path) ||
      parts.has(s.partId) ||
      assets.has(s.fileAssetId)
    )
      throw conflict();
    ids.add(r.intentId);
    paths.add(s.path);
    parts.add(s.partId);
    assets.add(s.fileAssetId);
  }
  const v = g.provenance;
  if (
    !exactKeys(v, [
      "sourceFiles",
      "sourceRepresentationId",
      "tool",
      "toolVersion",
      "options",
      "timestamp",
      "outputChecksum",
      "chapterSource",
    ]) ||
    v.sourceRepresentationId !== g.sourceRepresentationId ||
    v.tool !== "ffmpeg" ||
    !hash(v.outputChecksum) ||
    !(v.toolVersion === null || text(v.toolVersion, 8192)) ||
    !text(v.timestamp, 40) ||
    !Number.isFinite(Date.parse(v.timestamp)) ||
    !text(v.chapterSource, 32) ||
    !Array.isArray(v.options) ||
    v.options.length > 8192 ||
    !v.options.every((x) => text(x, 8192)) ||
    !Array.isArray(v.sourceFiles) ||
    JSON.stringify(v.sourceFiles) !== JSON.stringify(g.sources.map((s: GeneratedSource) => s.path))
  )
    throw conflict();
  return p as unknown as GeneratedAudiobookPayload;
}

async function readIntent(db: Db, planId: string, editionId: string) {
  const row = await db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", planId)
    .where("edition_identity_id", "=", editionId)
    .where(cellBytes(db, "payload"), "<=", MAX_GENERATED_FULFILLMENT_BYTES)
    .where(cellBytes(db, "plan_id"), "<=", 36)
    .where(cellBytes(db, "edition_identity_id"), "<=", 36)
    .where(cellBytes(db, "representation_id"), "<=", 36)
    .where(cellBytes(db, "created_at"), "<=", 40)
    .where(cellBytes(db, "completed_at"), "<=", 40)
    .where("status", "in", ["pending", "completed"])
    .executeTakeFirst();
  if (!row || !uuid(row.plan_id) || !uuid(row.edition_identity_id)) throw conflict();
  return row;
}

/** Registration only. No probe, generator, executor, receipt repair or recycler is called here. */
export async function fulfillGeneratedAudiobook(
  db: Db,
  planId: string,
  editionId: string,
  libraryRoot: string,
  authorize: AuthorizeAudiobookMetadata,
  onCompletion?: (completion: GeneratedAudiobookCompletion) => void
) {
  if (db.isTransaction) throw conflict();
  await requireAudiobookMetadata(authorize);
  const seed = await readIntent(db, planId, editionId);
  const payload = parseGeneratedFulfillment(seed.payload);
  const persistedTotalDuration = requirePersistedAudiobookDurationSeconds(
    payload.totalDurationSeconds
  );
  const persistedPartDuration = requirePersistedAudiobookDurationSeconds(
    payload.parts[0]!.durationSeconds
  );
  // Old SQLite receipts may retain exact measured fractions; new recipes require normalized SQL values.
  const legacySqliteDuration =
    !Object.hasOwn(payload, "durationStorageVersion") && !isPostgresDb(db);
  const matchesDuration = (actual: number | null, measured: number | null, stored: number | null) =>
    actual === stored || (legacySqliteDuration && actual === measured);
  if (path.resolve(libraryRoot) !== path.resolve(payload.libraryRoot)) throw conflict();
  const proof = await readBoundedImportJournal(db, planId);
  let plan: ImportPlan;
  try {
    plan = JSON.parse(proof.journal.plan) as ImportPlan;
  } catch {
    throw conflict();
  }
  if (
    plan.id !== planId ||
    generationDigest(plan) !== payload.generation.planDigest ||
    plan.files.length !== 1 ||
    plan.files[0]!.targetPath !== payload.parts[0]!.target ||
    plan.files[0]!.sourceContentSha256 !== payload.generation.provenance.outputChecksum
  )
    throw conflict();
  const receipt = await readCompletedImportReceipt(db, plan);
  const file = payload.parts[0]!.target,
    containment = payload.targets[0]!;
  if (!(await verifyTargetContainment(containment))) throw conflict();
  // Complete byte verification never holds a SQL writer lock.
  const snapshot = await sourceContentSnapshot(file, receipt).catch(() => null);
  if (!snapshot || snapshot.sha256 !== receipt.sha256) throw conflict();
  const identity = await statIdentity(file);
  const objectCheck = async () => {
    const s = await lstat(file, { bigint: true }).catch(() => null);
    if (
      !(await verifyTargetContainment(containment)) ||
      !s?.isFile() ||
      String(s.dev) !== receipt.deviceId ||
      String(s.ino) !== receipt.inode ||
      Number(s.size) !== receipt.sizeBytes ||
      String(s.mtimeNs) !== snapshot.mtimeNs ||
      String(s.ctimeNs) !== snapshot.ctimeNs
    )
      throw conflict();
  };
  await requireAudiobookMetadata(authorize);
  return db.transaction().execute(async (trx) => {
    // Match admission's parent-before-intent order; concurrent recoverers serialize on Edition.
    await lockAudiobookImportParents(trx, editionId);
    await trx
      .updateTable("audiobook_import_fulfillments")
      .set({ status: sql.ref("status") })
      .where("plan_id", "=", planId)
      .execute();
    const current = await readIntent(trx, planId, editionId);
    if (current.payload !== seed.payload) throw conflict();
    const repo = new AudiobookRepository(trx);
    const originallyPending = current.status === "pending";
    const originalCheck = async (connection: Db = trx, checkAuthority = originallyPending) => {
      const intent = await readIntent(connection, planId, editionId);
      if (intent.payload !== seed.payload || intent.created_at !== seed.created_at)
        throw conflict();
      if (checkAuthority) {
        const authority = await readGenerationAuthority(connection, editionId);
        if (
          authority.revision !== payload.generation.authorityRevision ||
          authority.binding !== payload.binding
        )
          throw conflict();
      }
      if (
        JSON.stringify(await readBoundedImportJournal(connection, planId, plan)) !==
        JSON.stringify(proof)
      )
        throw conflict();
      await readCompletedImportReceipt(connection, plan);
      await objectCheck();
      return intent;
    };
    await originalCheck();
    let repId: string;
    if (current.status === "completed") {
      if (!uuid(current.representation_id)) throw conflict();
      repId = current.representation_id;
    } else {
      if (current.representation_id !== null || current.completed_at !== null) throw conflict();
      if (
        (await trx
          .selectFrom("file_assets")
          .select("id")
          .where("path", "=", file)
          .limit(1)
          .executeTakeFirst()) ||
        (await trx
          .selectFrom("ownership_claims")
          .select("id")
          .where("path", "=", file)
          .where("owner_kind", "=", "library")
          .where("active", "=", 1)
          .limit(1)
          .executeTakeFirst())
      )
        throw conflict();
      const now = nowIso(),
        assetId = randomUUID();
      await trx
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: file,
          size_bytes: identity.sizeBytes,
          mtime: identity.mtime,
          device_id: identity.deviceId,
          inode: identity.inode,
          link_count: identity.linkCount,
          verified_at: now,
          missing_since: null,
          import_quality: null,
          import_revision: null,
          media_info: null,
          quick_hash: null,
          post_processing_until: null,
          discovered_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await new OwnershipGraph(trx).ingestLibraryFile(assetId, file, identity);
      repId = await repo.createRepresentation({
        editionIdentityId: editionId,
        kind: "single-file",
        container: payload.container,
        quality: payload.quality,
        source: "generated",
        isDefault: payload.isDefault,
        provenance: payload.generation.provenance,
      });
      const part = payload.parts[0]!;
      await repo.addPart({
        representationId: repId,
        disc: part.disc,
        part: 1,
        title: part.title,
        durationSeconds: persistedPartDuration,
        status: "present",
        fileAssetId: assetId,
      });
      await repo.setRepresentationStatus(repId, "filled", {
        partCount: 1,
        container: payload.container,
        totalDurationSeconds: persistedTotalDuration,
      });
      const updated = await trx
        .updateTable("audiobook_import_fulfillments")
        .set({ status: "completed", representation_id: repId, completed_at: nowIso() })
        .where("plan_id", "=", planId)
        .where("status", "=", "pending")
        .where("payload", "=", seed.payload)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) throw conflict();
    }
    const mappingCheck = async (connection: Db = trx, checkAuthority = originallyPending) => {
      const intent = await originalCheck(connection, checkAuthority);
      if (
        intent.status !== "completed" ||
        intent.representation_id !== repId ||
        !intent.completed_at
      )
        throw conflict();
      const reps = await connection
        .selectFrom("audiobook_representations")
        .select([
          "id",
          "edition_identity_id",
          "source",
          "kind",
          "container",
          "quality",
          "status",
          "part_count",
          "total_duration_seconds",
          boundedCell(connection, "provenance", 131072).as("provenance"),
        ])
        .where("id", "=", repId)
        .where(cellBytes(connection, "container"), "<=", 1000)
        .where(cellBytes(connection, "quality"), "<=", 1000)
        .where("source", "=", "generated")
        .where("kind", "=", "single-file")
        .where("status", "=", "filled")
        .executeTakeFirst();
      if (
        !reps ||
        reps.edition_identity_id !== editionId ||
        reps.container !== payload.container ||
        reps.quality !== payload.quality ||
        reps.part_count !== 1 ||
        !matchesDuration(
          reps.total_duration_seconds,
          payload.totalDurationSeconds,
          persistedTotalDuration
        ) ||
        reps.provenance !== JSON.stringify(payload.generation.provenance)
      )
        throw conflict();
      const rows = await connection
        .selectFrom("audiobook_parts as p")
        .innerJoin("file_assets as a", "a.id", "p.file_asset_id")
        .select([
          "p.id",
          "p.file_asset_id",
          "p.part_number",
          "p.disc_number",
          "p.status",
          "p.duration_seconds",
          boundedCell(connection, "p.title", 8192).as("title"),
          boundedCell(connection, "a.path", 8192).as("path"),
          boundedCell(connection, "a.device_id", 64).as("device"),
          boundedCell(connection, "a.inode", 64).as("inode"),
          "a.size_bytes",
          "a.missing_since",
          "a.post_processing_until",
        ])
        .where("p.representation_id", "=", repId)
        .limit(2)
        .execute();
      const r = rows[0],
        part = payload.parts[0]!;
      if (
        rows.length !== 1 ||
        !r ||
        r.part_number !== 1 ||
        r.disc_number !== 1 ||
        r.status !== "present" ||
        r.title !== part.title ||
        !matchesDuration(r.duration_seconds, part.durationSeconds, persistedPartDuration) ||
        r.path !== file ||
        r.device !== receipt.deviceId ||
        r.inode !== receipt.inode ||
        r.size_bytes !== receipt.sizeBytes ||
        r.missing_since !== null ||
        r.post_processing_until !== null
      )
        throw conflict();
      if (
        (
          await connection
            .selectFrom("audiobook_parts")
            .select("id")
            .where("file_asset_id", "=", r.file_asset_id)
            .limit(2)
            .execute()
        ).length !== 1
      )
        throw conflict();
      if (await hasOtherAudiobookPartReferences(connection, r.file_asset_id!, r.id))
        throw conflict();
      const owners = await connection
        .selectFrom("ownership_claims as c")
        .innerJoin("physical_files as f", "f.id", "c.physical_file_id")
        .select([
          boundedCell(connection, "c.owner_ref", 36).as("owner"),
          boundedCell(connection, "c.path", 8192).as("path"),
          boundedCell(connection, "f.device_id", 64).as("device"),
          boundedCell(connection, "f.inode", 64).as("inode"),
          "f.size_bytes",
        ])
        .where("c.path", "=", file)
        .where("c.owner_kind", "=", "library")
        .where("c.active", "=", 1)
        .limit(2)
        .execute();
      if (
        owners.length !== 1 ||
        owners[0]!.owner !== r.file_asset_id ||
        owners[0]!.device !== receipt.deviceId ||
        owners[0]!.inode !== receipt.inode ||
        owners[0]!.size_bytes !== receipt.sizeBytes
      )
        throw conflict();
      await objectCheck();
    };
    await mappingCheck();
    await requireAudiobookMetadata(authorize, trx);
    await mappingCheck();
    if (onCompletion) {
      const completedIntent = JSON.stringify(await readIntent(trx, planId, editionId));
      const completion = Object.freeze({}) as GeneratedAudiobookCompletion;
      completionChecks.set(completion, async (connection) => {
        if (JSON.stringify(await readIntent(connection, planId, editionId)) !== completedIntent)
          throw conflict();
        await mappingCheck(connection, false);
      });
      onCompletion(completion);
    }
    return {
      representationId: repId,
      chapterCount: (await getAudiobookChapterMetadata(trx, editionId)).chapters.length,
      files: [file],
      purpose: "generated-m4b" as const,
    };
  });
}

/** SQL receipts are historical evidence, never claims about current physical availability. */
async function generationInspection(db: Db, p: GeneratedAudiobookPayload, editionId: string) {
  const g = p.generation;
  const rep = await db
    .selectFrom("audiobook_representations")
    .select([boundedCell(db, "edition_identity_id", 36).as("edition")])
    .where("id", "=", g.sourceRepresentationId)
    .executeTakeFirst();
  const counts = {
    notRecordedCount: 0,
    plannedCount: 0,
    recycledCount: 0,
    restoredCount: 0,
    purgedCount: 0,
    uncertainCount: 0,
  };
  const evidence: unknown[] = [];
  for (const source of g.sources) {
    const id = source.reviewed.intentId!;
    const i = await db
      .selectFrom("recycle_intents")
      .select([
        boundedCell(db, "original_path", 8192).as("original"),
        boundedCell(db, "recycle_path", 8192).as("destination"),
        boundedCell(db, "expected", 16384).as("expected"),
        boundedCell(db, "sha256", 64).as("sha"),
        boundedCell(db, "state", 32).as("state"),
        boundedCell(db, "reason", 1024).as("reason"),
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    const r = await db
      .selectFrom("recycle_items")
      .select([
        boundedCell(db, "original_path", 8192).as("original"),
        boundedCell(db, "recycle_path", 8192).as("destination"),
        boundedCell(db, "reason", 1024).as("reason"),
        boundedCell(db, "restored_at", 40).as("restored"),
        boundedCell(db, "purged_at", 40).as("purged"),
        "size_bytes",
        sql<number>`case when ${cellBytes(db, "restored_at")} > 40 or ${cellBytes(db, "purged_at")} > 40 then 1 else 0 end`.as(
          "invalid"
        ),
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    evidence.push([i ?? null, r ?? null]);
    if (!i && !r) {
      counts.notRecordedCount++;
      continue;
    }
    let expected: unknown;
    try {
      expected = i?.expected ? JSON.parse(i.expected) : null;
    } catch {
      expected = null;
    }
    const reason = `superseded by generated M4B for edition ${editionId}`;
    if (
      !i ||
      !record(expected) ||
      !exactKeys(expected, expected.requireActiveFence === true ? ["source", "mtime", "requireActiveFence"] : ["source", "mtime"]) ||
      JSON.stringify(expected.source) !== JSON.stringify(source.reviewed.expectedSource) ||
      expected.mtime !== source.reviewed.expectedMtime ||
      i.sha !== source.reviewed.sha256 ||
      i.original !== source.path ||
      !i.destination ||
      i.reason !== reason ||
      !["planned", "completed"].includes(i.state ?? "") ||
      (r &&
        (r.original !== source.path ||
          r.destination !== i.destination ||
          r.size_bytes !== source.reviewed.expectedSource.sizeBytes ||
          r.reason !== reason ||
          r.invalid !== 0)) ||
      (i.state === "completed" && !r) ||
      (i.state === "planned" && !!r)
    ) {
      counts.uncertainCount++;
      continue;
    }
    if (!r) counts.plannedCount++;
    else if (
      (r.restored !== null && r.purged !== null) ||
      (r.restored !== null && !Number.isFinite(Date.parse(r.restored))) ||
      (r.purged !== null && !Number.isFinite(Date.parse(r.purged)))
    )
      counts.uncertainCount++;
    else if (r.restored !== null) counts.restoredCount++;
    else if (r.purged !== null) counts.purgedCount++;
    else counts.recycledCount++;
  }
  return {
    sourceRepresentationId: g.sourceRepresentationId,
    sourceRepresentation: !rep
      ? ("absent" as const)
      : rep.edition === editionId
        ? ("present" as const)
        : ("unavailable" as const),
    sourcePolicy: g.sourcePolicy,
    sourceCount: g.sources.length,
    ...counts,
    revision: generationDigest({ payload: p, rep: rep ?? null, evidence }),
  };
}

/** Historical SQL readiness only. Does not inspect files or authorize source effects. */
export async function hasRecordedGeneratedRetirement(
  db: Db,
  payload: GeneratedAudiobookPayload,
  editionId: string
): Promise<boolean> {
  const state = await generationInspection(db, payload, editionId);
  return (
    state.sourcePolicy === "recycle" &&
    state.sourceRepresentation === "absent" &&
    state.notRecordedCount === 0 &&
    state.plannedCount === 0 &&
    state.uncertainCount === 0 &&
    state.recycledCount + state.restoredCount + state.purgedCount === state.sourceCount
  );
}

export async function listAudiobookImportFulfillments(
  db: Db,
  editionId: string,
  libraryRoot: string,
  approveRoot?: (root: string) => Promise<boolean>
) {
  const rows = await db
    .selectFrom("audiobook_import_fulfillments as f")
    .leftJoin("import_plans as j", "j.id", "f.plan_id")
    .select([
      boundedCell(db, "f.plan_id", 36).as("planId"),
      boundedCell(db, "f.payload", MAX_GENERATED_FULFILLMENT_BYTES).as("payload"),
      boundedCell(db, "f.status", 32).as("status"),
      boundedCell(db, "f.created_at", 40).as("createdAt"),
      boundedCell(db, "f.completed_at", 40).as("completedAt"),
      boundedCell(db, "f.representation_id", 36).as("representationId"),
      boundedCell(db, "j.status", 32).as("journalStatus"),
    ])
    .where("f.edition_identity_id", "=", editionId)
    .orderBy("f.status", "desc")
    .orderBy("f.created_at", "desc")
    .orderBy("f.plan_id")
    .limit(51)
    .execute();
  type Item = {
    planId: string;
    status: string;
    journalStatus: string;
    createdAt: string;
    completedAt: string | null;
    representationId: string | null;
    partCount: number;
    files: string[];
    purpose?: "generated-m4b";
    generation?: Awaited<ReturnType<typeof generationInspection>>;
  };
  type Review = {
    planId: string | null;
    reason: "unavailable-evidence" | "unsupported-purpose" | "evidence-budget-exceeded";
  };
  const fulfillments: Item[] = [],
    reviewOnlyRecords: Review[] = [];
  let payloadBytes = 0,
    inspectedSources = 0,
    listedFiles = 0;
  for (const row of rows.slice(0, 50)) {
    let reason: Review["reason"] = "unavailable-evidence";
    try {
      if (row.payload === null || (payloadBytes += Buffer.byteLength(row.payload)) > 1_048_576) {
        reason = "evidence-budget-exceeded";
        throw conflict();
      }
      if (
        !uuid(row.planId) ||
        !row.payload ||
        !["pending", "completed"].includes(row.status ?? "") ||
        !row.createdAt ||
        !Number.isFinite(Date.parse(row.createdAt)) ||
        !["planned", "executing", "completed", "failed", "needs_review", "invalidated"].includes(
          row.journalStatus ?? ""
        ) ||
        (row.completedAt !== null && !Number.isFinite(Date.parse(row.completedAt))) ||
        (row.representationId !== null && !uuid(row.representationId))
      )
        throw conflict();
      const raw: unknown = JSON.parse(row.payload);
      if (!record(raw)) throw conflict();
      let generated: GeneratedAudiobookPayload | undefined;
      if (Object.hasOwn(raw, "purpose")) {
        reason = "unsupported-purpose";
        if (raw.purpose !== "generated-m4b") throw conflict();
        reason = "unavailable-evidence";
        generated = parseGeneratedFulfillment(row.payload);
      } else if (
        Object.hasOwn(raw, "generation") ||
        raw.version !== 1 ||
        (Object.hasOwn(raw, "bindingVersion") && raw.bindingVersion !== 2) ||
        !text(raw.binding, 262144) ||
        !Array.isArray(raw.parts) ||
        !raw.parts.length ||
        raw.parts.length > 4096 ||
        !raw.parts.every((v) => record(v) && text(v.target, 8192)) ||
        !Array.isArray(raw.targets) ||
        !raw.targets.length
      )
        throw conflict();
      const p = (generated ?? raw) as unknown as AudiobookFulfillmentPayload;
      if (
        typeof libraryRoot !== "string" ||
        !path.isAbsolute(libraryRoot) ||
        Buffer.byteLength(libraryRoot) > 4096 ||
        libraryRoot.includes("\0") ||
        typeof p.libraryRoot !== "string" ||
        !path.isAbsolute(p.libraryRoot) ||
        Buffer.byteLength(p.libraryRoot) > 4096 ||
        p.libraryRoot.includes("\0") ||
        !isWithin(path.resolve(libraryRoot), path.resolve(p.libraryRoot)) ||
        (approveRoot
          ? (await approveRoot(p.libraryRoot)) !== true
          : path.resolve(p.libraryRoot) !== path.resolve(libraryRoot))
      )
        throw conflict();
      let generation: Awaited<ReturnType<typeof generationInspection>> | undefined;
      if (generated) {
        inspectedSources += generated.generation.sources.length;
        if (inspectedSources > 4096) {
          reason = "evidence-budget-exceeded";
          throw conflict();
        }
        reason = "unavailable-evidence";
        const proof = await readBoundedImportJournal(db, row.planId);
        const plan = JSON.parse(proof.journal.plan) as ImportPlan;
        if (plan.id !== row.planId || generationDigest(plan) !== generated.generation.planDigest)
          throw conflict();
        if (proof.journal.status === "completed") await readCompletedImportReceipt(db, plan);
        generation = await generationInspection(db, generated, editionId);
      }
      listedFiles += p.parts.length;
      if (listedFiles > 4096) {
        reason = "evidence-budget-exceeded";
        throw conflict();
      }
      if (
        (row.status === "pending" && (row.completedAt !== null || row.representationId !== null)) ||
        (row.status === "completed" &&
          (!row.completedAt || !uuid(row.representationId) || row.journalStatus !== "completed"))
      )
        throw conflict();
      fulfillments.push({
        planId: row.planId,
        status: row.status!,
        journalStatus: row.journalStatus!,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
        representationId: row.representationId,
        partCount: p.parts.length,
        files: p.parts.map((p) => path.basename(p.target)),
        ...(generation ? { purpose: "generated-m4b" as const, generation } : {}),
      });
    } catch {
      reviewOnlyRecords.push({ planId: uuid(row.planId) ? row.planId : null, reason });
    }
  }
  return { fulfillments, reviewOnlyRecords, truncated: rows.length > 50 };
}
