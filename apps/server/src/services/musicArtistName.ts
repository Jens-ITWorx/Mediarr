import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  MetadataRepository,
  readAlbumMetadataReadiness,
  withLibraryMetadataWrite,
  withRepresentationWrite,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";

type NameRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;
const validName = z
  .string()
  .min(1)
  .max(1000)
  .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const artistNameChangeSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("save"),
      expectedRevision: revision,
      name: validName.transform((value) => value.trim()),
    })
    .strict(),
  z.object({ action: z.literal("unlock"), expectedRevision: revision }).strict(),
]);
const conflict = (
  message = "Artist name changed or is being edited; refresh and review again."
) => {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
};
const uuid = z.string().uuid();
const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql`octet_length(${sql.ref(column)})`
    : sql`length(cast(${sql.ref(column)} as blob))`;
const bounded = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${bytes(db, column)} <= ${max} then ${sql.ref(column)} else null end`;

async function authority(db: Db, runtime: NameRuntime, actorUserId: string) {
  const verify = async () => {
    let user = db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actorUserId)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (isPostgresDb(db)) user = user.forShare().noWait();
    if (!(await user.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    let modes = db
      .selectFrom("app_settings")
      .select(["key", bounded(db, "value", 32).as("value")])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (isPostgresDb(db)) modes = modes.forShare().noWait();
    for (const setting of await modes.execute()) {
      if (
        (setting.key === "runtime.denyAllSideEffects" && setting.value !== "0") ||
        (setting.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(setting.value ?? ""))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.artist_name_changes_are_currently_de8304471a"),
          503
        );
    }
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "music.artist-name.update");
  if (!grant)
    throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.artist_name_changes_are_currently_de8304471a"), 503);
  assertCapability(grant, "DB_MUTATE", "music.artist-name.update");
  await verify();
}

async function descendants(db: Db, artistId: string, lock = false) {
  let query = db
    .selectFrom("album_groups")
    .select(bounded(db, "identity_id", 36).as("id"))
    .where("artist_identity_id", "=", artistId)
    .orderBy("identity_id")
    .limit(257);
  if (lock && isPostgresDb(db)) query = query.forUpdate().noWait();
  const rows = await query.execute();
  if (rows.length > 256 || rows.some((row) => !uuid.safeParse(row.id).success))
    conflict("Artist album evidence is incomplete or exceeds the name-review limit.");
  return rows.map((row) => row.id!);
}

async function readiness(db: Db, albums: string[]) {
  for (const albumId of albums) {
    const state = await readAlbumMetadataReadiness(db, albumId);
    if (!state.canChange) return state.reason;
  }
  if (albums.length) {
    const refs = albums.map((id) => `album:${id}`);
    const transfer = await db
      .selectFrom("soulseek_transfers")
      .select(sql<number>`1`.as("present"))
      .where("album_identity_id", "in", albums)
      .where((eb) =>
        eb.or([eb("state", "not in", ["imported", "failed"]), eb("state", "is", null)])
      )
      .limit(1)
      .executeTakeFirst();
    if (transfer)
      return "Finish or review the active Music transfer before changing the Artist name.";
    const job = await db
      .selectFrom("jobs")
      .select(sql<number>`1`.as("present"))
      .where("status", "in", ["queued", "running"])
      .where("type", "in", [
        "music.title-copy",
        "music.title-copy-recover",
        "music.title-copy-retire",
        "music.rendition.acquire",
        "soulseek.acquire",
        "music.import-continue",
      ])
      .where((eb) =>
        eb.or([
          eb("resource_ref", "in", refs),
          eb.exists(
            eb
              .selectFrom("music_representations as r")
              .innerJoin("album_editions as e", "e.id", "r.edition_id")
              .select(sql<number>`1`.as("present"))
              .where("e.album_group_identity_id", "in", albums)
              .where(sql<boolean>`jobs.resource_ref = 'music-rendition:' || r.id`)
          ),
          eb.exists(
            eb
              .selectFrom("soulseek_transfers as t")
              .select(sql<number>`1`.as("present"))
              .where("t.album_identity_id", "in", albums)
              .where(sql<boolean>`jobs.resource_ref = 'soulseek:' || t.id`)
          ),
        ])
      )
      .limit(1)
      .executeTakeFirst();
    if (job) return "Finish the active Music job before changing the Artist name.";
    const rename = await db
      .selectFrom("rename_operations")
      .select(sql<number>`1`.as("present"))
      .where("resource_ref", "in", refs)
      .where((eb) =>
        eb.or([
          eb("active_file_asset_id", "is not", null),
          eb("status", "not in", ["completed", "cancelled"]),
          eb("status", "is", null),
        ])
      )
      .limit(1)
      .executeTakeFirst();
    if (rename)
      return "Finish or cancel the unresolved Music rename or organization before changing the Artist name.";
    const copy = await db
      .selectFrom("staged_derivations")
      .select(sql<number>`1`.as("present"))
      .where("resource_ref", "in", refs)
      .where((eb) =>
        eb.or([
          eb("active_source_file_asset_id", "is not", null),
          eb("execution_token", "is not", null),
          eb("phase", "not in", ["completed", "cancelled"]),
          eb("phase", "is", null),
        ])
      )
      .limit(1)
      .executeTakeFirst();
    if (copy) return "Finish the unresolved Music copy before changing the Artist name.";
  }
  return null;
}

async function snapshot(db: Db, artistId: string) {
  const identity = await db
    .selectFrom("media_identities")
    .select(sql<number>`case when kind = 'artist' then 1 else 0 end`.as("valid"))
    .where("id", "=", artistId)
    .executeTakeFirst();
  if (identity && identity.valid !== 1) conflict("Artist identity requires review.");
  const artist = await db
    .selectFrom("artists")
    .select(bounded(db, "name", 4000).as("name"))
    .where("identity_id", "=", artistId)
    .executeTakeFirst();
  if (!artist) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_9fffac6801"), 404);
  if (!identity) conflict("Artist identity requires review.");
  if (!validName.safeParse(artist.name).success)
    conflict("Artist name is invalid or exceeds the review limit.");
  const raw = await db
    .selectFrom("metadata_fields")
    .select(["locked", "stale", "confidence"])
    .select([
      bounded(db, "value", 8192).as("value"),
      bounded(db, "source_provider", 256).as("source_provider"),
      bounded(db, "fetched_at", 64).as("fetched_at"),
      bounded(db, "source_id", 1024).as("source_id"),
      bounded(db, "locked_at", 64).as("locked_at"),
      sql<number>`case when source_id is null or ${bytes(db, "source_id")} <= 1024 then 1 else 0 end`.as(
        "source_bounded"
      ),
      sql<number>`case when locked_at is null or ${bytes(db, "locked_at")} <= 64 then 1 else 0 end`.as(
        "lock_bounded"
      ),
    ])
    .where("identity_id", "=", artistId)
    .where("field", "=", "name")
    .executeTakeFirst();
  let field = null;
  if (raw) {
    const source = z
      .string()
      .min(1)
      .max(1024)
      .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
    if (
      typeof raw.value !== "string" ||
      !source.safeParse(raw.source_provider).success ||
      typeof raw.fetched_at !== "string" ||
      !Number.isFinite(Date.parse(raw.fetched_at)) ||
      ![0, 1].includes(raw.locked) ||
      ![0, 1].includes(raw.stale) ||
      !Number.isFinite(raw.confidence) ||
      raw.confidence < 0 ||
      raw.confidence > 1 ||
      raw.source_bounded !== 1 ||
      raw.lock_bounded !== 1 ||
      (raw.source_id !== null && !source.safeParse(raw.source_id).success) ||
      (raw.locked_at !== null &&
        (typeof raw.locked_at !== "string" || !Number.isFinite(Date.parse(raw.locked_at))))
    )
      conflict("Artist name provenance is invalid or exceeds the review limit.");
    let value: unknown;
    try {
      value = JSON.parse(raw.value!);
    } catch {
      conflict("Artist name provenance is invalid.");
    }
    if (!validName.safeParse(value).success) conflict("Artist name provenance is invalid.");
    field = {
      value: value as string,
      sourceProvider: raw.source_provider!,
      sourceId: raw.source_id,
      fetchedAt: raw.fetched_at!,
      confidence: raw.confidence,
      locked: raw.locked === 1,
      stale: raw.stale === 1,
    };
  }
  const albums = await descendants(db, artistId);
  const reason = await readiness(db, albums);
  return {
    artistId,
    name: artist.name!,
    albumCount: albums.length,
    field,
    revision: createHash("sha256")
      .update(JSON.stringify({ artistId, artist, raw: raw ?? null, albums }))
      .digest("hex"),
    access: { canEdit: reason === null, reason },
  };
}

export async function readMusicArtistName(
  db: Db,
  runtime: NameRuntime,
  artistId: string,
  actorUserId: string
) {
  const read = async (trx: Db) => {
    const current = await snapshot(trx, artistId);
    try {
      await authority(trx, runtime, actorUserId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { ...current, access: { canEdit: false, reason: error.message } };
    }
    return current;
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

export async function editMusicArtistName(
  db: Db,
  runtime: NameRuntime,
  input: { artistId: string; actorUserId: string; correlationId: string; change: unknown }
) {
  const parsed = artistNameChangeSchema.safeParse(input.change);
  if (
    !parsed.success ||
    !uuid.safeParse(input.artistId).success ||
    !uuid.safeParse(input.actorUserId).success
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_artist_name_review_8b603747e6"), 400);
  let event: DomainEvent | undefined;
  const result = await withRepresentationWrite(db, async (trx) => {
    if (isPostgresDb(trx) && (await hasConsistentReadIsolation(trx))) conflict();
    let artist = trx
      .selectFrom("artists")
      .select("identity_id")
      .where("identity_id", "=", input.artistId);
    if (isPostgresDb(trx)) artist = artist.forUpdate().noWait();
    if (!(await artist.executeTakeFirst()))
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_9fffac6801"), 404);
    const albums = await descendants(trx, input.artistId, true);
    // All parents are locked before editions. NOWAIT avoids cycles with existing file-first writers.
    for (const albumId of albums)
      await withLibraryMetadataWrite(trx, albumId, async (_admitted, domain) => {
        if (domain !== "album") conflict();
      });
    await authority(trx, runtime, input.actorUserId);
    const before = await snapshot(trx, input.artistId);
    if (!before.access.canEdit || before.revision !== parsed.data.expectedRevision)
      conflict(before.access.reason ?? "Artist name changed; review current values.");
    const metadata = new MetadataRepository(trx);
    if (parsed.data.action === "save") {
      await metadata.setField(input.artistId, "name", parsed.data.name, { provider: "manual" });
      await trx
        .updateTable("artists")
        .set({ name: parsed.data.name, updated_at: nowIso() })
        .where("identity_id", "=", input.artistId)
        .execute();
    } else await metadata.unlockField(input.artistId, "name");
    await authority(trx, runtime, input.actorUserId);
    const after = await snapshot(trx, input.artistId);
    if (!after.access.canEdit) conflict(after.access.reason!);
    event = await new EventLog(trx).append("music.artist-name.updated", {
      resourceRef: `artist:${input.artistId}`,
      correlationId: input.correlationId,
      payload: {
        actorUserId: input.actorUserId,
        artistId: input.artistId,
        action: parsed.data.action,
        reviewedRevision: before.revision,
        revision: after.revision,
      },
    });
    await authority(trx, runtime, input.actorUserId);
    const committed = await snapshot(trx, input.artistId);
    if (!committed.access.canEdit || committed.revision !== after.revision) conflict();
    return committed;
  }).catch((error: unknown) => {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (
      ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "55P03", "40001", "40P01"].includes(
        code
      )
    )
      conflict();
    throw error;
  });
  if (event)
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Committed audit is authoritative. */
    }
  return result;
}
