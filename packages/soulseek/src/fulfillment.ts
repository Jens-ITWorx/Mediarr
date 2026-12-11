import { randomUUID } from "node:crypto";
import path from "node:path";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  MusicRepository,
  withMusicEditionWrite,
  withMusicFileWrite,
  withLibraryMetadataWrite,
} from "@mediarr/domain";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  isWithin,
  OwnershipGraph,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  captureTargetContainment,
  readMusicReceiptChain,
  type ImportPlan,
  type TargetContainmentEvidence,
  type TargetReceipt,
} from "@mediarr/storage";
import {
  assertMusicImportBinding,
  assertCompletedMusicImportBinding,
  type MusicImportBinding,
} from "./binding.js";
import type { TrackFulfillment } from "./import.js";
import { MusicFulfillmentConflict, readMusicImportJournal } from "./journal.js";
import { assertMusicImportExecution, type MusicImportExecutionOwner } from "./execution-claim.js";
export { MusicFulfillmentConflict, readMusicImportJournal } from "./journal.js";

export interface MusicImportAuthority {
  authorizeMutate?: (transaction?: Db) => Promise<EffectCapability | null>;
  assertActive?: () => Promise<void>;
  assertTransactionActive?: (transaction: Db) => Promise<void>;
}

export interface MusicFulfillmentPayload {
  version: 1;
  binding: MusicImportBinding;
  libraryRoot: string;
  containment: TargetContainmentEvidence;
  source: string;
  fulfillment: TrackFulfillment;
}

const MAX_PAYLOAD_BYTES = 8_000_000;

/** Filter at the database boundary: oversized legacy/corrupt evidence never enters the driver result. */
export async function readMusicImportIntent(db: Db, planId: string, transferId?: string) {
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(payload)`
    : sql<number>`length(cast(payload as blob))`;
  const ownerBytes = (column: string) =>
    isPostgresDb(db)
      ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
      : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
  let query = db
    .selectFrom("music_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", planId)
    .where(bytes, "<=", MAX_PAYLOAD_BYTES)
    .where(ownerBytes("execution_token"), "<=", 256)
    .where(ownerBytes("execution_owner"), "<=", 256)
    .where(ownerBytes("execution_phase"), "<=", 8)
    .where("status", "in", ["pending", "completed"])
    .where(ownerBytes("plan_id"), "<=", 256)
    .where(ownerBytes("transfer_id"), "<=", 256)
    .where(ownerBytes("edition_id"), "<=", 36)
    .where(ownerBytes("track_id"), "<=", 36)
    .where(ownerBytes("file_asset_id"), "<=", 36)
    .where(ownerBytes("created_at"), "<=", 40)
    .where(ownerBytes("completed_at"), "<=", 40)
    .where((eb) =>
      eb.or([
        eb("execution_phase", "is", null),
        eb("execution_phase", "in", ["physical", "metadata"]),
      ])
    );
  if (transferId !== undefined) query = query.where("transfer_id", "=", transferId);
  const intent = await query.executeTakeFirst();
  if (!intent)
    throw new MusicFulfillmentConflict(
      "Music import intent is missing or exceeds its evidence limit; review required"
    );
  return intent;
}

export async function requireMusicMetadata(authority: MusicImportAuthority, trx?: Db): Promise<void> {
  if (!trx) await authority.assertActive?.();
  else await authority.assertTransactionActive?.(trx);
  assertCapability(await authority.authorizeMutate?.(trx), "DB_MUTATE", "music.import.fulfill");
}

export async function assertUnoccupiedMusicTrack(db: Db, trackId: string): Promise<void> {
  const mapping = await db.selectFrom("track_file_mappings").select("track_id")
    .where("track_id", "=", trackId).executeTakeFirst();
  if (mapping) throw new MusicFulfillmentConflict("Music track already has a file; upgrades require review");
}

async function assertUnownedMusicPath(db: Db, target: string): Promise<void> {
  if (await db.selectFrom("file_assets").select("id").where("path", "=", target).executeTakeFirst() ||
      await db.selectFrom("ownership_claims").select("id").where("path", "=", target)
        .where("owner_kind", "=", "library").where("active", "=", 1).executeTakeFirst())
    throw new MusicFulfillmentConflict("Music target path already has canonical ownership; review required");
}

/** Called in createPlan's transaction: no filesystem or provider work inside this admission. */
export async function admitMusicImport(
  db: Db, planId: string, transferId: string, payload: MusicFulfillmentPayload, authority: MusicImportAuthority,
): Promise<void> {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES)
    throw new MusicFulfillmentConflict("Music import evidence exceeds its recovery limit");
  await withMusicEditionWrite(db, payload.binding.editionId, async (trx) => {
    await requireMusicMetadata(authority, trx);
    await assertMusicImportBinding(trx, payload.binding);
    if (!payload.binding.tracks.some((track) => track.id === payload.fulfillment.trackId))
      throw new MusicFulfillmentConflict();
    await assertUnoccupiedMusicTrack(trx, payload.fulfillment.trackId);
    await assertUnownedMusicPath(trx, payload.fulfillment.file);
    const active = await trx.selectFrom("music_import_fulfillments").select("plan_id")
      .where("edition_id", "=", payload.binding.editionId).where("status", "=", "pending").executeTakeFirst();
    if (active) throw new MusicFulfillmentConflict("Music import is already pending; review or recover that journal first");
    await trx.insertInto("music_import_fulfillments").values({
      plan_id: planId, transfer_id: transferId, edition_id: payload.binding.editionId,
      track_id: payload.fulfillment.trackId, payload: serialized, status: "pending",
      file_asset_id: null, created_at: nowIso(), completed_at: null,
    }).execute();
  });
}

/** Repeat before every executor effect. A pending intent is retained on any conflict. */
export async function verifyMusicImportTarget(
  db: Db, planId: string, payload: MusicFulfillmentPayload, authority: MusicImportAuthority,
  owner: MusicImportExecutionOwner,
): Promise<boolean> {
  try {
    await requireMusicMetadata(authority);
    await assertMusicImportExecution(db, planId, owner);
    const intent = await readMusicImportIntent(db, planId);
    if (intent?.status !== "pending" || intent.payload !== JSON.stringify(payload)) return false;
    await assertMusicImportBinding(db, payload.binding);
    await assertUnoccupiedMusicTrack(db, payload.fulfillment.trackId);
    await assertUnownedMusicPath(db, payload.fulfillment.file);
    return await verifyTargetContainment(payload.containment);
  } catch { return false; }
}

/** Recover exact journaled bytes, never re-probe/re-move the source or infer a new track binding. */
export async function fulfillMusicImport(
  db: Db,
  planId: string,
  transferId: string,
  albumId: string,
  libraryRoot: string,
  authority: MusicImportAuthority,
  expectedBinding?: MusicImportBinding,
  review?: {
    admit: (transaction: Db) => Promise<void>;
    completed: (transaction: Db, fileAssetId: string) => Promise<void>;
  }
): Promise<TrackFulfillment> {
  await requireMusicMetadata(authority);
  const seed = await readMusicImportIntent(db, planId, transferId);
  const payload = JSON.parse(seed.payload) as MusicFulfillmentPayload;
  if (expectedBinding && JSON.stringify(expectedBinding) !== JSON.stringify(payload.binding))
    throw new MusicFulfillmentConflict(
      "Music transfer binding changed; review required before recovery"
    );
  if (
    payload.version !== 1 ||
    payload.binding.albumIdentityId !== albumId ||
    payload.binding.editionId !== seed.edition_id ||
    payload.fulfillment.trackId !== seed.track_id ||
    !payload.binding.tracks.some((track) => track.id === seed.track_id) ||
    path.resolve(payload.libraryRoot) !== path.resolve(libraryRoot) ||
    !isWithin(path.resolve(libraryRoot), path.resolve(payload.fulfillment.file)) ||
    path.resolve(payload.containment.targetPath) !== path.resolve(payload.fulfillment.file)
  )
    throw new MusicFulfillmentConflict();
  if (seed.status === "completed") {
    if (
      !seed.file_asset_id ||
      !seed.completed_at ||
      seed.execution_token !== null ||
      seed.execution_owner !== null ||
      seed.execution_phase !== null
    )
      throw new MusicFulfillmentConflict(
        "Completed Music import has inconsistent execution evidence"
      );
  } else {
    if (seed.status !== "pending") throw new MusicFulfillmentConflict();
    await assertMusicImportBinding(db, payload.binding);
  }
  const { journal, steps } = await readMusicImportJournal(db, planId);
  const plan = JSON.parse(journal.plan) as ImportPlan;
  const file = plan.files[0];
  if (
    journal.status !== "completed" ||
    !plan.captureTargetIdentity ||
    journal.op_count !== steps.length ||
    !steps.length ||
    !steps.every((step) => step.state === "done") ||
    plan.files.length !== 1 ||
    !file ||
    file.targetPath !== payload.fulfillment.file ||
    file.sourcePath !== payload.source
  )
    throw new MusicFulfillmentConflict(
      "Music import journal is incomplete; review required before recovery"
    );
  const placements = steps.filter(
    (step) =>
      step.target_path === file.targetPath && ["hardlink", "reflink", "place"].includes(step.kind)
  );
  const originalReceipt =
    placements.length === 1
      ? (JSON.parse(placements[0]!.expected) as { targetReceipt?: TargetReceipt }).targetReceipt
      : null;
  if (
    !originalReceipt ||
    originalReceipt.type !== "file" ||
    !/^[a-f0-9]{64}$/.test(originalReceipt.sha256) ||
    originalReceipt.sha256 !== file.sourceContentSha256 ||
    !(await verifyTargetContainment(payload.containment))
  )
    throw new MusicFulfillmentConflict(
      "Music import target receipt or containment changed; review required"
    );
  const readChain = async (connection: Db) => {
    try {
      const result = await readMusicReceiptChain(connection, seed.file_asset_id!);
      if (
        !result ||
        result.importPlanId !== planId ||
        result.albumId !== albumId ||
        result.editionId !== seed.edition_id ||
        result.trackId !== seed.track_id ||
        path.resolve(result.libraryRoot) !== path.resolve(libraryRoot)
      )
        throw new MusicFulfillmentConflict();
      return result;
    } catch {
      throw new MusicFulfillmentConflict("Music import rename chain changed; review its receipts");
    }
  };
  const chain = seed.status === "completed" ? await readChain(db) : null;
  if (chain && !(await verifyTargetContainment(chain.currentContainment)))
    throw new MusicFulfillmentConflict("Music rename root receipt changed; review required");
  const currentPath = chain?.currentPath ?? file.targetPath;
  const receipt = chain?.receipt ?? originalReceipt;
  const currentContainment = chain
    ? await captureTargetContainment(libraryRoot, currentPath)
    : payload.containment;
  const snapshot = await sourceContentSnapshot(currentPath, {
    deviceId: receipt.deviceId,
    inode: receipt.inode,
    type: "file",
    sizeBytes: receipt.sizeBytes,
  }).catch(() => null);
  if (!snapshot || snapshot.sha256 !== receipt.sha256)
    throw new MusicFulfillmentConflict(
      "Music import placed object or bytes changed; review required"
    );
  const identity = await statIdentity(currentPath);
  if (
    identity.deviceId !== receipt.deviceId ||
    identity.inode !== receipt.inode ||
    identity.sizeBytes !== receipt.sizeBytes ||
    !(await verifyTargetContainment(currentContainment))
  )
    throw new MusicFulfillmentConflict();

  // Bulk hashing, probing and moving are complete. A short ownership stat fence remains under edition locks.
  await requireMusicMetadata(authority);
  const admit = <T>(edit: (trx: Db) => Promise<T>): Promise<T> =>
    seed.status === "completed"
      ? withMusicFileWrite(db, seed.file_asset_id!, (trx) =>
          withLibraryMetadataWrite(trx, albumId, (admitted, domain) => {
            if (domain !== "album") throw new MusicFulfillmentConflict();
            return withMusicEditionWrite(admitted, seed.edition_id, edit);
          })
        )
      : withMusicEditionWrite(db, seed.edition_id, edit);
  return admit(async (trx) => {
    await trx
      .updateTable("music_import_fulfillments")
      .set({ status: sql.ref("status") })
      .where("plan_id", "=", planId)
      .execute();
    const intent = await readMusicImportIntent(trx, planId, transferId);
    if (
      intent.payload !== seed.payload ||
      intent.transfer_id !== transferId ||
      intent.edition_id !== seed.edition_id ||
      intent.track_id !== seed.track_id ||
      intent.execution_token !== seed.execution_token ||
      intent.execution_owner !== seed.execution_owner ||
      intent.execution_phase !== seed.execution_phase ||
      intent.status !== seed.status ||
      intent.file_asset_id !== seed.file_asset_id ||
      intent.completed_at !== seed.completed_at
    )
      throw new MusicFulfillmentConflict();
    await requireMusicMetadata(authority, trx);
    if (intent.status === "completed")
      await assertCompletedMusicImportBinding(trx, payload.binding);
    else await assertMusicImportBinding(trx, payload.binding);
    await review?.admit(trx);
    const { journal: currentJournal, steps: currentSteps } = await readMusicImportJournal(
      trx,
      planId
    );
    if (
      JSON.stringify(currentJournal) !== JSON.stringify(journal) ||
      JSON.stringify(currentSteps) !== JSON.stringify(steps)
    )
      throw new MusicFulfillmentConflict();
    if (intent.status === "completed") {
      if (JSON.stringify(await readChain(trx)) !== JSON.stringify(chain))
        throw new MusicFulfillmentConflict("Music import rename chain changed during admission");
      const anchor = await trx
        .selectFrom("music_file_assignments")
        .select(["album_identity_id", "edition_id"])
        .where("file_asset_id", "=", intent.file_asset_id!)
        .executeTakeFirst();
      if (anchor && (anchor.album_identity_id !== albumId || anchor.edition_id !== seed.edition_id))
        throw new MusicFulfillmentConflict(
          "Completed Music import retained scope changed; review required"
        );
      const linked = intent.file_asset_id
        ? await trx
            .selectFrom("track_file_mappings")
            .innerJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
            .select([
              "file_assets.id",
              "file_assets.path",
              "file_assets.device_id",
              "file_assets.inode",
              "file_assets.size_bytes",
              "file_assets.missing_since",
            ])
            .where("track_id", "=", intent.track_id)
            .where("file_asset_id", "=", intent.file_asset_id)
            .executeTakeFirst()
        : null;
      if (
        !linked ||
        linked.path !== currentPath ||
        linked.device_id !== receipt.deviceId ||
        linked.inode !== receipt.inode ||
        Number(linked.size_bytes) !== receipt.sizeBytes ||
        linked.missing_since
      )
        throw new MusicFulfillmentConflict(
          "Completed Music import mapping changed; review required"
        );
      await requireMusicMetadata(authority, trx);
      await assertCompletedMusicImportBinding(trx, payload.binding);
      if (
        JSON.stringify(await readChain(trx)) !== JSON.stringify(chain) ||
        !(await verifyTargetContainment(chain!.originalContainment)) ||
        !(await verifyTargetContainment(chain!.currentContainment)) ||
        !(await verifyTargetContainment(currentContainment))
      )
        throw new MusicFulfillmentConflict();
      return { ...payload.fulfillment, file: currentPath };
    }
    if (intent.status !== "pending") throw new MusicFulfillmentConflict();
    await assertUnoccupiedMusicTrack(trx, intent.track_id);
    await assertUnownedMusicPath(trx, file.targetPath);
    const id = randomUUID();
    const now = nowIso();
    await trx
      .insertInto("file_assets")
      .values({
        id,
        path: file.targetPath,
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
    // Recheck the current object against the preverified receipt identity before recording ownership.
    await new OwnershipGraph(trx).ingestLibraryFile(id, file.targetPath, identity);
    await new MusicRepository(trx).mapFileToTracks(id, [intent.track_id]);
    await requireMusicMetadata(authority, trx);
    await trx
      .updateTable("music_import_fulfillments")
      .set({
        status: "completed",
        file_asset_id: id,
        completed_at: nowIso(),
        execution_token: null,
        execution_owner: null,
        execution_phase: null,
      })
      .where("plan_id", "=", planId)
      .where("status", "=", "pending")
      .execute();
    await review?.completed(trx, id);
    return payload.fulfillment;
  });
}
