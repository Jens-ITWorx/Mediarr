import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { audioRenditionObservation } from "@mediarr/contracts";
import {
  withMusicRepresentationWrite,
  hasMusicRepresentationWriteAdmission,
} from "@mediarr/domain";
import {
  OwnershipGraph,
  isWithin,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  readCompletedImportReceipt,
  readMusicReceiptChain,
  assertExclusiveMusicFileInventory,
  type ImportPlan,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
import {
  assertMusicRenditionBinding,
  validateSavedMusicRenditionBinding,
  type MusicRenditionBinding,
} from "./rendition-binding.js";
import { assertCompletedMusicImportBinding } from "./binding.js";
import {
  readMusicImportIntent,
  requireMusicMetadata,
  type MusicImportAuthority,
} from "./fulfillment.js";
import { assertMusicImportExecution, type MusicImportExecutionOwner } from "./execution-claim.js";
import { MusicFulfillmentConflict, readMusicImportJournal } from "./journal.js";
import type { TrackFulfillment } from "./import.js";
import {
  assertFreshMusicDesiredRenditionBinding,
  validateSavedMusicDesiredRenditionBinding,
  type MusicDesiredRenditionBinding,
} from "./desired-rendition-binding.js";
import { parseDesiredRenditionTransferEnvelope } from "./desired-rendition-transfer-envelope.js";

export interface MusicRenditionFulfillmentPayload {
  version: 2;
  binding: MusicRenditionBinding;
  libraryRoot: string;
  containment: TargetContainmentEvidence;
  source: string;
  fulfillment: TrackFulfillment;
}
export interface MusicDesiredRenditionFulfillmentPayload extends Omit<
  MusicRenditionFulfillmentPayload,
  "version"
> {
  version: 3;
  desiredBinding: MusicDesiredRenditionBinding;
  transferIntegrity: string;
  transferCorrelationId: string | null;
}
type RenditionPayload = MusicRenditionFulfillmentPayload | MusicDesiredRenditionFulfillmentPayload;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const scope = (binding: MusicRenditionBinding) => ({
  albumId: binding.albumIdentityId,
  editionId: binding.editionId,
  representationId: binding.representationId,
});
/** Keep exact-slot lock proof alive across all callbacks in the caller's journal transaction. */
export function withMusicRenditionImportWrite<T>(
  db: Db,
  binding: MusicRenditionBinding,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  return hasMusicRepresentationWriteAdmission(db, binding.representationId)
    ? edit(db)
    : withMusicRepresentationWrite(db, scope(binding), edit);
}
function requireValid(value: unknown): asserts value {
  if (!value) throw new MusicFulfillmentConflict();
}

/** Only completed, exact v4 batches may enter the desired import consumer. */
export async function readDesiredRenditionImportTransfer(db: Db, transferId: string) {
  requireValid(typeof transferId === "string" && /^[0-9a-f-]{36}$/i.test(transferId));
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(candidate)`
    : sql<number>`length(cast(candidate as blob))`;
  const row = await db
    .selectFrom("soulseek_transfers")
    .select([
      "id",
      "resource_ref",
      "album_identity_id",
      "username",
      "state",
      "completed_path",
      "correlation_id",
    ])
    .select(
      sql<string | null>`case when ${bytes} <= ${64 * 1024 * 1024} then candidate else null end`.as(
        "candidate"
      )
    )
    .where("id", "=", transferId)
    .executeTakeFirst();
  requireValid(row?.candidate);
  const envelope = parseDesiredRenditionTransferEnvelope(row.candidate);
  requireValid(
    row.resource_ref === `music-rendition-desired:${envelope.binding.representationId}` &&
      row.album_identity_id === envelope.binding.albumIdentityId &&
      row.username === envelope.candidate.username &&
      ["completed", "needs_review", "imported"].includes(row.state) &&
      row.completed_path === envelope.destination &&
      (row.correlation_id === null || row.correlation_id.length <= 256)
  );
  return { envelope, correlationId: row.correlation_id };
}

async function assertDesiredTransfer(db: Db, transferId: string, payload: RenditionPayload) {
  if (payload.version !== 3) return;
  const saved = await readDesiredRenditionImportTransfer(db, transferId);
  requireValid(
    saved.envelope.integrity === payload.transferIntegrity &&
      saved.correlationId === payload.transferCorrelationId &&
      same(saved.envelope.binding, payload.binding) &&
      same(saved.envelope.desiredBinding, payload.desiredBinding)
  );
}

async function assertUnoccupied(db: Db, payload: RenditionPayload) {
  requireValid(
    !(await db
      .selectFrom("music_representation_files")
      .select("file_asset_id")
      .where("representation_id", "=", payload.binding.representationId)
      .where("track_id", "=", payload.fulfillment.trackId)
      .executeTakeFirst())
  );
  requireValid(
    !(await db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", payload.fulfillment.file)
      .executeTakeFirst())
  );
  requireValid(
    !(await db
      .selectFrom("ownership_claims")
      .select("id")
      .where("path", "=", payload.fulfillment.file)
      .where("owner_kind", "=", "library")
      .where("active", "=", 1)
      .executeTakeFirst())
  );
}
async function assertAnchor(db: Db, planId: string, payload: RenditionPayload) {
  const anchor = await db
    .selectFrom("music_rendition_imports")
    .selectAll()
    .where("plan_id", "=", planId)
    .executeTakeFirst();
  requireValid(
    anchor &&
      anchor.representation_id === payload.binding.representationId &&
      anchor.edition_id === payload.binding.editionId &&
      anchor.track_id === payload.fulfillment.trackId
  );
}
async function assertPayload(db: Db, payload: RenditionPayload, fresh = true) {
  validateSavedMusicRenditionBinding(payload.binding);
  const desired =
    payload.version === 3
      ? validateSavedMusicDesiredRenditionBinding(payload.desiredBinding)
      : undefined;
  const track = payload.binding.tracks.find((entry) => entry.id === payload.fulfillment.trackId);
  requireValid(
    [2, 3].includes(payload.version) &&
      path.resolve(payload.libraryRoot) === path.resolve((desired ?? payload.binding).root.path) &&
      track &&
      track.discNumber === payload.fulfillment.discNumber &&
      track.trackNumber === payload.fulfillment.trackNumber &&
      track.title === payload.fulfillment.title &&
      isWithin(path.resolve(payload.libraryRoot), path.resolve(payload.fulfillment.file)) &&
      isWithin(path.resolve(payload.containment.rootPath), path.resolve(payload.libraryRoot)) &&
      path.resolve(payload.containment.targetPath) === path.resolve(payload.fulfillment.file)
  );
  if (desired)
    requireValid(
      same(desired.preparedBinding, payload.binding) &&
        desired.track.id === payload.fulfillment.trackId &&
        audioRenditionObservation(desired.audioGoal, [payload.fulfillment.codec]).status ===
          "matches"
    );
  if (fresh) {
    if (desired) await assertFreshMusicDesiredRenditionBinding(db, desired);
    else await assertMusicRenditionBinding(db, payload.binding);
  }
}

/** Completed SQL ownership proof only, after journal and exact physical receipt verification. */
async function assertCompletedScope(db: Db, binding: MusicRenditionBinding) {
  await assertCompletedMusicImportBinding(db, {
    version: 1,
    albumIdentityId: binding.albumIdentityId,
    editionId: binding.editionId,
    revision: binding.contentRevision,
    artist: binding.artist,
    title: binding.title,
    releaseYear: binding.releaseYear,
    tracks: binding.tracks,
  });
  const row = await db
    .selectFrom("music_representations")
    .select([
      "edition_id",
      "profile_id",
      "root_folder_id",
      "slot_key",
      "audio_target",
      "configuration_revision",
      "status",
    ])
    .where("id", "=", binding.representationId)
    .executeTakeFirst();
  requireValid(
    row &&
      row.edition_id === binding.editionId &&
      row.profile_id === binding.profileId &&
      row.root_folder_id === binding.root.id &&
      row.slot_key === binding.slotKey &&
      row.configuration_revision === binding.preparedConfigurationRevision &&
      row.status === "prepared" &&
      row.audio_target.length <= 1024 &&
      same(JSON.parse(row.audio_target), binding.audioGoal)
  );
  const root = await db
    .selectFrom("root_folders")
    .select(["domain", "path"])
    .where("id", "=", binding.root.id)
    .where(sql<number>`length(path)`, "<=", 8192)
    .executeTakeFirst();
  requireValid(
    root && root.domain === "music" && path.resolve(root.path) === path.resolve(binding.root.path)
  );
}

/** Called in createPlan's transaction, before any physical effect. */
export async function admitMusicRenditionImport(
  db: Db,
  planId: string,
  transferId: string,
  payload: RenditionPayload,
  authority: MusicImportAuthority
): Promise<void> {
  const serialized = JSON.stringify(payload);
  requireValid(Buffer.byteLength(serialized) <= 8_000_000);
  await withMusicRenditionImportWrite(db, payload.binding, async (trx) => {
    await requireMusicMetadata(authority, trx);
    await assertPayload(trx, payload);
    await assertDesiredTransfer(trx, transferId, payload);
    await assertUnoccupied(trx, payload);
    const pending = await trx
      .selectFrom("music_import_fulfillments as intent")
      .leftJoin("music_rendition_imports as anchor", "anchor.plan_id", "intent.plan_id")
      .select("intent.plan_id")
      .where("intent.edition_id", "=", payload.binding.editionId)
      .where("intent.status", "=", "pending")
      .where((eb) =>
        eb.or([
          eb("anchor.representation_id", "is", null),
          eb("anchor.representation_id", "=", payload.binding.representationId),
        ])
      )
      .executeTakeFirst();
    requireValid(!pending);
    await trx
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: planId,
        transfer_id: transferId,
        edition_id: payload.binding.editionId,
        track_id: payload.fulfillment.trackId,
        payload: serialized,
        status: "pending",
        file_asset_id: null,
        created_at: nowIso(),
        completed_at: null,
      })
      .execute();
    await trx
      .insertInto("music_rendition_imports")
      .values({
        plan_id: planId,
        representation_id: payload.binding.representationId,
        edition_id: payload.binding.editionId,
        track_id: payload.fulfillment.trackId,
      })
      .execute();
  });
}

/** Existing journal ownership plus current configuration, authority and containment, not prepared flags. */
export async function verifyMusicRenditionImportTarget(
  db: Db,
  planId: string,
  payload: RenditionPayload,
  authority: MusicImportAuthority,
  owner: MusicImportExecutionOwner
): Promise<boolean> {
  try {
    await requireMusicMetadata(authority);
    await assertMusicImportExecution(db, planId, owner);
    const intent = await readMusicImportIntent(db, planId);
    requireValid(intent.status === "pending" && intent.payload === JSON.stringify(payload));
    await assertAnchor(db, planId, payload);
    await assertPayload(db, payload);
    await assertDesiredTransfer(db, intent.transfer_id, payload);
    await assertUnoccupied(db, payload);
    return await verifyTargetContainment(payload.containment);
  } catch {
    return false;
  }
}

/** Terminal confirmation never plans, probes, moves or silently restores detached mappings. */
export async function fulfillMusicRenditionImport(
  db: Db,
  planId: string,
  transferId: string,
  albumId: string,
  libraryRoot: string,
  authority: MusicImportAuthority,
  expectedBinding?: MusicRenditionBinding,
  confirmOnly = false,
  expectedDesiredBinding?: MusicDesiredRenditionBinding
): Promise<TrackFulfillment> {
  if (!confirmOnly) await requireMusicMetadata(authority);
  const seed = await readMusicImportIntent(db, planId, transferId);
  requireValid(!confirmOnly || seed.status === "completed");
  const payload = JSON.parse(seed.payload) as RenditionPayload;
  requireValid(
    expectedDesiredBinding
      ? payload.version === 3 && same(payload.desiredBinding, expectedDesiredBinding)
      : payload.version === 2
  );
  requireValid(
    expectedBinding &&
      same(payload.binding, expectedBinding) &&
      payload.binding.albumIdentityId === albumId &&
      payload.binding.editionId === seed.edition_id &&
      payload.fulfillment.trackId === seed.track_id &&
      path.resolve(libraryRoot) === path.resolve(payload.libraryRoot)
  );
  await assertPayload(db, payload, seed.status !== "completed");
  await assertDesiredTransfer(db, transferId, payload);
  await assertAnchor(db, planId, payload);
  const proof = await readMusicImportJournal(db, planId);
  const plan = JSON.parse(proof.journal.plan) as ImportPlan;
  const file = plan.files[0];
  requireValid(
    plan.id === planId &&
      plan.files.length === 1 &&
      file &&
      file.sourcePath === payload.source &&
      file.targetPath === payload.fulfillment.file
  );
  if (payload.version === 3) requireValid(plan.preserveSource === true && file.strategy !== "move");
  const receipt = await readCompletedImportReceipt(db, plan);
  requireValid(await verifyTargetContainment(payload.containment));
  const readChain = async (connection: Db) => {
    requireValid(seed.file_asset_id);
    if (payload.version === 3) {
      // Desired origins have no authorized rename/derivation continuation yet.
      // Confirm the original receipt only; never interpret it as a legacy v2 chain.
      const origins = await connection
        .selectFrom("music_import_fulfillments")
        .select("plan_id")
        .where("file_asset_id", "=", seed.file_asset_id)
        .limit(2)
        .execute();
      requireValid(origins.length === 1 && origins[0]!.plan_id === planId);
      const mappings = await connection
        .selectFrom("music_representation_files")
        .selectAll()
        .where("file_asset_id", "=", seed.file_asset_id)
        .limit(2)
        .execute();
      requireValid(
        mappings.length === 1 &&
          mappings[0]!.representation_id === payload.binding.representationId &&
          mappings[0]!.edition_id === seed.edition_id &&
          mappings[0]!.track_id === seed.track_id
      );
      requireValid(
        !(await connection
          .selectFrom("rename_operations")
          .select("plan_id")
          .where("file_asset_id", "=", seed.file_asset_id)
          .limit(1)
          .executeTakeFirst())
      );
      requireValid(
        !(await connection
          .selectFrom("staged_derivations")
          .select("id")
          .where((eb) =>
            eb.or([
              eb("source_file_asset_id", "=", seed.file_asset_id!),
              eb("active_source_file_asset_id", "=", seed.file_asset_id!),
              eb("derived_file_asset_id", "=", seed.file_asset_id!),
            ])
          )
          .limit(1)
          .executeTakeFirst())
      );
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
        requireValid(
          !(await connection
            .selectFrom(table)
            .select("file_asset_id")
            .where("file_asset_id", "=", seed.file_asset_id)
            .limit(1)
            .executeTakeFirst())
        );
      const root = await connection
        .selectFrom("root_folders")
        .select(["domain", "path"])
        .where("id", "=", payload.desiredBinding.root.id)
        .where(sql<number>`length(path)`, "<=", 8192)
        .executeTakeFirst();
      requireValid(root?.domain === "music" && root.path === payload.desiredBinding.root.path);
      await assertExclusiveMusicFileInventory(
        connection,
        seed.file_asset_id,
        file.targetPath,
        receipt
      );
      return { currentPath: file.targetPath, currentContainment: payload.containment };
    }
    const current = await readMusicReceiptChain(connection, seed.file_asset_id, {
      scope: {
        version: 2,
        albumId,
        editionId: seed.edition_id,
        representationId: payload.binding.representationId,
        trackId: seed.track_id,
      },
    });
    requireValid(
      current &&
        current.importPlanId === planId &&
        same(current.originalBinding, payload.binding) &&
        current.originalPath === file.targetPath &&
        path.resolve(current.libraryRoot) === path.resolve(libraryRoot)
    );
    return current;
  };
  const chain = seed.status === "completed" ? await readChain(db) : null;
  const currentPath = chain?.currentPath ?? file.targetPath;
  const currentContainment = chain?.currentContainment ?? payload.containment;
  requireValid(await verifyTargetContainment(currentContainment));
  const snapshot = await sourceContentSnapshot(currentPath, {
    deviceId: receipt.deviceId,
    inode: receipt.inode,
    type: "file",
    sizeBytes: receipt.sizeBytes,
  });
  requireValid(snapshot.sha256 === receipt.sha256);
  const identity = await statIdentity(currentPath);
  requireValid(
    identity.deviceId === receipt.deviceId &&
      identity.inode === receipt.inode &&
      identity.sizeBytes === receipt.sizeBytes
  );
  // Compare a cheap no-follow nanosecond fence to the full-byte snapshot outside SQL locks.
  const assertTargetStable = async () => {
    const current = await lstat(currentPath, { bigint: true });
    requireValid(
      current.isFile() &&
        String(current.dev) === snapshot.identity.deviceId &&
        String(current.ino) === snapshot.identity.inode &&
        Number(current.size) === snapshot.identity.sizeBytes &&
        String(current.mtimeNs) === snapshot.mtimeNs &&
        String(current.ctimeNs) === snapshot.ctimeNs
    );
  };

  const verifyTerminal = async (trx: Db): Promise<TrackFulfillment> => {
    const intent = await readMusicImportIntent(trx, planId, transferId);
    requireValid(
      same(intent, seed) &&
        intent.status === "completed" &&
        intent.file_asset_id &&
        intent.completed_at &&
        intent.execution_token === null &&
        intent.execution_owner === null &&
        intent.execution_phase === null
    );
    await assertAnchor(trx, planId, payload);
    await assertPayload(trx, payload, false);
    await assertDesiredTransfer(trx, transferId, payload);
    await assertCompletedScope(trx, payload.binding);
    const mapping = await trx
      .selectFrom("music_representation_files as mapping")
      .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select([
        "asset.id",
        "asset.path",
        "asset.device_id",
        "asset.inode",
        "asset.size_bytes",
        "asset.missing_since",
        "asset.post_processing_until",
      ])
      .where("mapping.representation_id", "=", payload.binding.representationId)
      .where("mapping.edition_id", "=", seed.edition_id)
      .where("mapping.track_id", "=", seed.track_id)
      .where("asset.id", "=", intent.file_asset_id)
      .executeTakeFirst();
    requireValid(
      mapping &&
        mapping.path === currentPath &&
        mapping.device_id === receipt.deviceId &&
        mapping.inode === receipt.inode &&
        Number(mapping.size_bytes) === receipt.sizeBytes &&
        mapping.missing_since === null
    );
    if (payload.version === 3) requireValid(mapping.post_processing_until === null);
    requireValid(
      await trx
        .selectFrom("ownership_claims as claim")
        .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
        .select("claim.id")
        .where("claim.owner_kind", "=", "library")
        .where("claim.owner_ref", "=", intent.file_asset_id)
        .where("claim.path", "=", currentPath)
        .where("claim.active", "=", 1)
        .where("physical.device_id", "=", receipt.deviceId)
        .where("physical.inode", "=", receipt.inode)
        .executeTakeFirst()
    );
    requireValid(
      same(await readMusicImportJournal(trx, planId), proof) &&
        same(await readCompletedImportReceipt(trx, plan), receipt) &&
        same(await readChain(trx), chain) &&
        (await verifyTargetContainment(payload.containment)) &&
        (await verifyTargetContainment(currentContainment))
    );
    await assertTargetStable();
    return { ...payload.fulfillment, file: currentPath };
  };
  if (seed.status === "completed") {
    // Read-only, coherent SQL confirmation. No database mutation or writer frame is opened.
    const { isPostgresDb, hasConsistentReadIsolation } = await import("@mediarr/database");
    if (db.isTransaction) {
      requireValid(await hasConsistentReadIsolation(db));
      return verifyTerminal(db);
    }
    const tx = db.transaction();
    return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(
      verifyTerminal
    );
  }
  return withMusicRepresentationWrite(db, scope(payload.binding), async (trx) => {
    await requireMusicMetadata(authority, trx);
    await trx
      .updateTable("music_import_fulfillments")
      .set({ status: sql.ref("status") })
      .where("plan_id", "=", planId)
      .execute();
    requireValid(same(await readMusicImportIntent(trx, planId, transferId), seed));
    await assertAnchor(trx, planId, payload);
    await assertPayload(trx, payload);
    await assertDesiredTransfer(trx, transferId, payload);
    await assertUnoccupied(trx, payload);
    requireValid(
      same(await readMusicImportJournal(trx, planId), proof) &&
        same(await readCompletedImportReceipt(trx, plan), receipt) &&
        (await verifyTargetContainment(payload.containment))
    );
    await assertTargetStable();
    const current = await statIdentity(file.targetPath);
    requireValid(
      current.deviceId === identity.deviceId &&
        current.inode === identity.inode &&
        current.sizeBytes === identity.sizeBytes &&
        current.mtime === identity.mtime
    );
    const id = randomUUID(),
      now = nowIso();
    if (payload.version === 3) {
      // Recheck after the final authority callback, while the desired track is still unmapped.
      await requireMusicMetadata(authority, trx);
      await assertPayload(trx, payload);
      await assertDesiredTransfer(trx, transferId, payload);
      await assertUnoccupied(trx, payload);
      requireValid(same(await readMusicImportIntent(trx, planId, transferId), seed));
      await assertAnchor(trx, planId, payload);
      requireValid(
        same(await readMusicImportJournal(trx, planId), proof) &&
          same(await readCompletedImportReceipt(trx, plan), receipt) &&
          (await verifyTargetContainment(payload.containment))
      );
      await assertTargetStable();
    }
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
    await new OwnershipGraph(trx).ingestLibraryFile(id, file.targetPath, current);
    await trx
      .insertInto("music_representation_files")
      .values({
        representation_id: payload.binding.representationId,
        edition_id: seed.edition_id,
        track_id: seed.track_id,
        file_asset_id: id,
      })
      .execute();
    if (payload.version === 2) {
      await requireMusicMetadata(authority, trx);
      await assertPayload(trx, payload);
    }
    const completion = await trx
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
      .executeTakeFirst();
    requireValid(completion.numUpdatedRows === 1n);
    await assertTargetStable();
    return payload.fulfillment;
  });
}
