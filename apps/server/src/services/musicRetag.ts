import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  AppError,
  ErrorCode,
  musicRetagApplyResultSchema,
  musicRetagApplySchema,
  musicRetagPreviewSchema,
  musicRetagWriterFields,
  musicTaggingProfileSaveSchema,
  musicTaggingProfileViewSchema,
  type MusicRetagApplyResult,
  type MusicRetagTrackPreview,
} from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { LibraryMetadataError, MusicEditionWriteError, MusicFileWriteError } from "@mediarr/domain";
import { ImportJournalProofConflict, StagedDerivationConflict } from "@mediarr/storage";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import { queueMusicTitleCopy, readMusicTitleCopyCandidate, type CopyRuntime } from "./musicTitleCopy.js";
import { MUSIC_TAGGING_PROFILE_KEY, readMusicTaggingProfile } from "./musicRetagPlan.js";

/**
 * Album-level, profile-driven retag (master TODO 277). The preview is read-only; apply only queues
 * the existing reviewed tag-copy per previewed file (owned copy, preservation/audio proof, original
 * retained, journaled placement) and records a provenance receipt in the same transaction.
 */
const MAX_TRACKS = 500;
const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function bounded(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const size = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${size} <= ${max} then ${ref} else null end`;
}
function modeFor(filePath: string | null): "tags" | "mp3-tags" | null {
  const extension = path.extname(filePath ?? "").toLowerCase();
  return extension === ".flac" ? "tags" : extension === ".mp3" ? "mp3-tags" : null;
}

async function profileAuthority(db: Db, runtime: Pick<CopyRuntime, "authorizeDatabaseMutation">, actorUserId: string) {
  const verify = async () => {
    let user = db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actorUserId)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (isPostgresDb(db)) user = user.forShare();
    if (!(await user.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    const modes = await db
      .selectFrom("app_settings")
      .select(["key", bounded(db, "value", 32).as("value")])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"])
      .execute();
    for (const setting of modes)
      if (
        (setting.key === "runtime.denyAllSideEffects" && setting.value !== "0") ||
        (setting.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(setting.value ?? ""))
      )
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.tagging_profile_changes_are_disabled_21297c23aa"), 503);
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "music.tagging-profile.save");
  if (!grant)
    throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.tagging_profile_changes_are_currently_e7300c42c1"), 503);
  assertCapability(grant, "DB_MUTATE", "music.tagging-profile.save");
  await verify();
}

export async function getMusicTaggingProfile(db: Db) {
  const current = await readMusicTaggingProfile(db);
  return musicTaggingProfileViewSchema.parse({
    ...current,
    writerFields: { flac: [...musicRetagWriterFields.flac], mp3: [...musicRetagWriterFields.mp3] },
  });
}

export async function saveMusicTaggingProfile(
  db: Db,
  runtime: Pick<CopyRuntime, "authorizeDatabaseMutation" | "events">,
  input: { body: unknown; actorUserId: string; correlationId: string }
) {
  const parsed = musicTaggingProfileSaveSchema.safeParse(input.body);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_tagging_profile_0d385381e0"), 400);
  let event: DomainEvent | undefined;
  await db.transaction().execute(async (trx) => {
    await profileAuthority(trx, runtime, input.actorUserId);
    const current = await readMusicTaggingProfile(trx);
    if (current.revision !== parsed.data.expectedRevision)
      throw conflict(applicationMessage("apiMessage.the_tagging_profile_changed_reload_cf8d44148e"));
    // Admitted copies are bound to their sealed reviews; still, never change the profile under them.
    const active = await trx
      .selectFrom("jobs")
      .select("id")
      .where("type", "in", ["music.title-copy", "music.title-copy-recover"])
      .where("status", "in", ["queued", "running"])
      .limit(1)
      .executeTakeFirst();
    if (active)
      throw conflict(applicationMessage("apiMessage.a_tagged_copy_job_is_1893185d3a"));
    const value = JSON.stringify(parsed.data.profile);
    await trx
      .insertInto("app_settings")
      .values({ key: MUSIC_TAGGING_PROFILE_KEY, value, updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
      .execute();
    event = await new EventLog(trx).append("music.tagging-profile.changed", {
      resourceRef: "configuration:music-tagging",
      correlationId: input.correlationId,
      payload: { profile: parsed.data.profile, actorUserId: input.actorUserId },
    });
    await profileAuthority(trx, runtime, input.actorUserId);
  });
  if (event)
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* The committed save remains valid. */
    }
  return getMusicTaggingProfile(db);
}

async function albumTrackFiles(db: Db, albumId: string) {
  const album = await db
    .selectFrom("album_groups")
    .select("identity_id")
    .where("identity_id", "=", albumId)
    .executeTakeFirst();
  if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_not_found_9b39601b46"), 404);
  return db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("track_file_mappings as m", "m.track_id", "t.id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select([
      "e.id as editionId",
      "t.id as trackId",
      "f.id as fileId",
      "t.disc_number as discNumber",
      "t.track_number as trackNumber",
      bounded(db, "t.title", 1000).as("title"),
      bounded(db, "f.path", 8192).as("path"),
    ])
    .where("e.album_group_identity_id", "=", albumId)
    .orderBy("e.is_default", "desc")
    .orderBy("e.id")
    .orderBy("t.disc_number")
    .orderBy("t.track_number")
    .orderBy("f.id")
    .limit(MAX_TRACKS + 1)
    .execute();
}

async function latestOperation(db: Db, fileId: string) {
  const row = await db
    .selectFrom("staged_derivations")
    .select([bounded(db, "id", 128).as("id"), bounded(db, "phase", 64).as("phase")])
    .where("source_file_asset_id", "=", fileId)
    .where("kind", "in", ["flac_tags", "mp3_tags"])
    .orderBy("updated_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.id && row.phase ? { derivationId: row.id, phase: row.phase } : null;
}

async function trackPreview(
  db: Db,
  runtime: CopyRuntime,
  albumId: string,
  actorUserId: string,
  row: Awaited<ReturnType<typeof albumTrackFiles>>[number]
): Promise<MusicRetagTrackPreview> {
  const mode = modeFor(row.path);
  const base = {
    editionId: row.editionId,
    trackId: row.trackId,
    fileId: row.fileId,
    discNumber: row.discNumber,
    trackNumber: row.trackNumber,
    title: row.title ?? "Untitled track",
    fileName: path.basename((row.path ?? "unknown").replaceAll("\\", "/")).slice(0, 255),
    mode,
    operation: await latestOperation(db, row.fileId),
  };
  const held = (reason: string) => ({
    ...base,
    status: "held" as const,
    reason,
    expectedRevision: null,
    token: null,
    fieldsDigest: null,
    fields: [],
  });
  if (!mode) return held("Profile retag supports native FLAC and MP3 files");
  try {
    const candidate = await readMusicTitleCopyCandidate(db, runtime, {
      albumId,
      editionId: row.editionId,
      trackId: row.trackId,
      fileId: row.fileId,
      actorUserId,
      mode,
    });
    const fields = candidate.retag?.fields ?? [];
    const ready = candidate.dto.status === "ready" && !!candidate.retag;
    const current = candidate.dto.reason === "The recorded tags already match the tagging profile";
    return {
      ...base,
      status: ready ? "ready" : current ? "current" : "held",
      reason: ready ? null : (candidate.dto.reason ?? "Retag requires review"),
      expectedRevision: candidate.data.revision,
      token: ready ? candidate.token : null,
      fieldsDigest: ready ? candidate.retag!.digest : null,
      fields,
    };
  } catch (error) {
    if (error instanceof AppError && [403, 404, 409, 503].includes(error.statusCode))
      return held(error.message);
    throw error;
  }
}

/** Read-only: catalog, provenance and recorded evidence only; never reads or writes media files. */
export async function getMusicRetagPreview(
  db: Db,
  runtime: CopyRuntime,
  input: { albumId: string; actorUserId: string }
) {
  const read = async (trx: Db) => {
    const profile = await readMusicTaggingProfile(trx);
    const rows = await albumTrackFiles(trx, input.albumId);
    const tracks: MusicRetagTrackPreview[] = [];
    for (const row of rows.slice(0, MAX_TRACKS))
      tracks.push(await trackPreview(trx, runtime, input.albumId, input.actorUserId, row));
    return musicRetagPreviewSchema.parse({
      albumId: input.albumId,
      profile: profile.profile,
      profileRevision: profile.revision,
      tracks,
      truncated: rows.length > MAX_TRACKS,
      originalRetained: true,
    });
  };
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction).execute(
    read
  );
}

export async function applyMusicRetag(
  db: Db,
  runtime: CopyRuntime,
  input: { albumId: string; actorUserId: string; correlationId: string; body: unknown }
): Promise<MusicRetagApplyResult> {
  const parsed = musicRetagApplySchema.safeParse(input.body);
  if (!parsed.success) throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_retag_review_f053eae8c9"), 400);
  const body = parsed.data;
  if ((await readMusicTaggingProfile(db)).revision !== body.profileRevision)
    throw conflict(applicationMessage("apiMessage.the_tagging_profile_changed_preview_f2394658ed"));
  const results: MusicRetagApplyResult["results"] = [];
  const events: DomainEvent[] = [];
  for (const item of body.items) {
    const derivationId = `flac-title-${item.token}`;
    const refused = (reason: string) =>
      results.push({ trackId: item.trackId, fileId: item.fileId, status: "refused", jobId: null, derivationId: null, reason });
    // Idempotent retry: a copy this exact review already produced is reported, never redone.
    const existing = await db
      .selectFrom("staged_derivations")
      .select([bounded(db, "phase", 64).as("phase"), bounded(db, "execution_job_id", 36).as("jobId")])
      .where("id", "=", derivationId)
      .where("source_file_asset_id", "=", item.fileId)
      .executeTakeFirst();
    if (existing) {
      const jobId = existing.jobId && /^[0-9a-f-]{36}$/.test(existing.jobId) ? existing.jobId : null;
      if (existing.phase === "completed")
        results.push({
          trackId: item.trackId,
          fileId: item.fileId,
          status: "reused",
          jobId,
          derivationId,
          reason: "This reviewed retag already produced its corrected copy",
        });
      else
        results.push({
          trackId: item.trackId,
          fileId: item.fileId,
          status: "refused",
          jobId,
          derivationId,
          reason: `This reviewed retag stopped in phase ${existing.phase ?? "unknown"}; recover or retire it from the track's files panel`,
        });
      continue;
    }
    const file = await db
      .selectFrom("file_assets as f")
      .innerJoin("track_file_mappings as m", "m.file_asset_id", "f.id")
      .innerJoin("tracks as t", "t.id", "m.track_id")
      .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
      .select(bounded(db, "f.path", 8192).as("path"))
      .where("f.id", "=", item.fileId)
      .where("t.id", "=", item.trackId)
      .where("e.id", "=", item.editionId)
      .where("e.album_group_identity_id", "=", input.albumId)
      .executeTakeFirst();
    const mode = modeFor(file?.path ?? null);
    if (!file || !mode) {
      refused("The reviewed file is no longer part of this album");
      continue;
    }
    let receipt: DomainEvent | undefined;
    try {
      const ack = await queueMusicTitleCopy(
        db,
        runtime,
        {
          albumId: input.albumId,
          editionId: item.editionId,
          trackId: item.trackId,
          fileId: item.fileId,
          actorUserId: input.actorUserId,
          mode,
          expectedRevision: item.expectedRevision,
          token: item.token,
          correlationId: input.correlationId,
        },
        {
          beforeCommit: async (trx, queued, reviewed) => {
            const profile = await readMusicTaggingProfile(trx);
            // Bind the write to exactly the previewed fields, values and provenance.
            if (
              profile.revision !== body.profileRevision ||
              !reviewed.retag ||
              reviewed.retag.digest !== item.fieldsDigest
            )
              throw conflict(applicationMessage("apiMessage.the_previewed_retag_fields_changed_ef69e42d8f"));
            if (queued.disposition !== "queued") return;
            const writes = reviewed.retag.fields.filter((field) => field.action === "write");
            receipt = await new EventLog(trx).append("music.retag.queued", {
                resourceRef: `album:${input.albumId}`,
                correlationId: input.correlationId,
                payload: {
                  version: 1,
                  albumId: input.albumId,
                  editionId: item.editionId,
                  trackId: item.trackId,
                  fileId: item.fileId,
                  derivationId: queued.derivationId,
                  jobId: queued.jobId,
                  actorUserId: input.actorUserId,
                  mode,
                  expectedRevision: item.expectedRevision,
                  profileRevision: body.profileRevision,
                  profile: profile.profile,
                  fieldsDigest: item.fieldsDigest,
                  receiptDigest: digest({ writes, tags: reviewed.retag.writerTags }),
                  writerTags: reviewed.retag.writerTags,
                  fields: reviewed.retag.fields.map((field) => ({
                    field: field.field,
                    action: field.action,
                    from: field.current,
                    to: field.proposed,
                    provenance: field.provenance,
                    reason: field.reason,
                  })),
                  originalRetained: true,
                },
              });
          },
        }
      );
      if (receipt) events.push(receipt);
      results.push({
        trackId: item.trackId,
        fileId: item.fileId,
        status: ack.disposition === "reused" ? "reused" : "queued",
        jobId: ack.jobId,
        derivationId: ack.derivationId,
        reason: null,
      });
    } catch (error) {
      // Authority and Observe refusals stop the whole review; evidence drift refuses one file.
      if (error instanceof AppError && [403, 503].includes(error.statusCode)) throw error;
      if (error instanceof AppError && [404, 409].includes(error.statusCode)) {
        refused(error.message);
        continue;
      }
      if (
        error instanceof StagedDerivationConflict ||
        error instanceof ImportJournalProofConflict ||
        error instanceof LibraryMetadataError ||
        error instanceof MusicEditionWriteError ||
        error instanceof MusicFileWriteError
      ) {
        refused("Retag evidence changed or is busy; preview the album again");
        continue;
      }
      throw error;
    }
  }
  for (const event of events)
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Durable receipt already committed. */
    }
  return musicRetagApplyResultSchema.parse({ albumId: input.albumId, results });
}
