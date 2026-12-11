import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, type Db } from "@mediarr/database";
import { IdentityRepository, MusicRepository, withMusicEditionWrite } from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";

const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function assertCurrentAdmin(db: Db, actorUserId: string) {
  let query = db.selectFrom("users").select("id")
    .where("id", "=", actorUserId).where("role", "=", "admin")
    .where("disabled_at", "is", null);
  if (isPostgresDb(db)) query = query.forShare();
  if (!(await query.executeTakeFirst()))
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
}

async function readReview(db: Db, albumId: string, listing = false) {
  const album = await db
    .selectFrom("album_groups")
    .selectAll()
    .where("identity_id", "=", albumId)
    .executeTakeFirst();
  if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_not_found_9b39601b46"), 404);
  const editions = await db
    .selectFrom("album_editions")
    .selectAll()
    .where("album_group_identity_id", "=", albumId)
    .orderBy("id")
    .limit(65)
    .execute();
  const defaults = editions.filter((edition) => edition.is_default === 1);
  const edition =
    defaults.length === 1 ? defaults[0] : editions.length === 1 ? editions[0] : undefined;
  if (!edition || defaults.length > 1 || editions.length > 64)
    throw conflict(applicationMessage("apiMessage.album_edition_selection_is_missing_c3f89e4cac"));
  const tracks = await db
    .selectFrom("tracks")
    .selectAll()
    .where("album_edition_id", "=", edition.id)
    .orderBy("id")
    .limit(10_001)
    .execute();
  if (tracks.length > 10_000) throw conflict(applicationMessage("apiMessage.album_track_evidence_exceeds_the_beed5e867a"));
  const aliases = await db
    .selectFrom("external_aliases")
    .selectAll()
    .where("identity_id", "=", albumId)
    .where("provider", "=", "musicbrainz")
    .where("namespace", "in", ["album", "release"])
    .orderBy("id")
    .limit(65)
    .execute();
  const releaseGroup = aliases.filter((alias) => alias.namespace === "album");
  if (listing && aliases.length <= 64 && releaseGroup.length === 0)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_has_no_musicbrainz_release_64b277c281"), 404);
  if (aliases.length > 64 || releaseGroup.length !== 1 || !MBID.test(releaseGroup[0]!.value))
    throw conflict(applicationMessage("apiMessage.album_has_no_unambiguous_musicbrainz_134163df6a"));
  const prepared = await db.selectFrom("music_representations").select("id")
    .where("edition_id", "=", edition.id).limit(1).executeTakeFirst();
  const mapped = await db.selectFrom("track_file_mappings as mapping")
    .innerJoin("tracks as track", "track.id", "mapping.track_id")
    .select("mapping.file_asset_id").where("track.album_edition_id", "=", edition.id)
    .limit(1).executeTakeFirst();
  return {
    editionId: edition.id,
    releaseGroupMbid: releaseGroup[0]!.value.toLowerCase(),
    currentReleaseMbid: aliases.find((alias) => alias.namespace === "release")?.value ?? null,
    locked: Boolean(prepared || mapped),
    revision: createHash("sha256")
      .update(JSON.stringify({ album, editions, tracks, aliases }))
      .digest("hex"),
  };
}

/** Read-only ownership hint, not mutation authority. Refresh after provider I/O. */
export async function readMusicReleaseSelectionState(db: Db, albumId: string) {
  const project = async (trx: Db) => {
    const review = await readReview(trx, albumId, true);
    return {
      releaseGroupMbid: review.releaseGroupMbid,
      currentReleaseMbid: review.currentReleaseMbid,
      locked: review.locked,
    };
  };
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db)))
      throw conflict(applicationMessage("apiMessage.release_ownership_requires_a_consistent_e7ee1b38a3"));
    return project(db);
  }
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction)
    .execute(project);
}

/** Provider I/O stays outside the transaction; current evidence is rechecked under edition admission. */
export async function selectMusicRelease(
  db: Db,
  runtime: Runtime,
  input: { albumId: string; releaseMbid: string; actorUserId: string; correlationId: string }
) {
  const transaction = db.transaction();
  const reviewed = await (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => readReview(trx, input.albumId));
  if (reviewed.locked)
    throw conflict(applicationMessage("apiMessage.registered_files_or_prepared_representations_04d9e9a6e5"));
  const release = await runtime.metadataGovernor.schedule("musicbrainz", "foreground", () =>
    runtime.musicBrainz.releaseTracks(input.releaseMbid)
  );
  if (
    release.releaseMbid.toLowerCase() !== input.releaseMbid.toLowerCase() ||
    release.releaseGroupMbid !== reviewed.releaseGroupMbid
  )
    throw conflict(applicationMessage("apiMessage.selected_release_does_not_prove_6449838612"));
  if (release.tracks.length === 0 || release.tracks.length > 10_000)
    throw conflict(applicationMessage("apiMessage.selected_release_has_no_complete_a565538556"));
  const positions = new Set<string>();
  for (const track of release.tracks) {
    const position = `${track.disc}:${track.track}`;
    if (
      !Number.isSafeInteger(track.disc) ||
      track.disc < 1 ||
      !Number.isSafeInteger(track.track) ||
      track.track < 1 ||
      positions.has(position) ||
      !track.title.trim()
    )
      throw conflict(applicationMessage("apiMessage.selected_release_has_invalid_or_ed31f0bb5b"));
    positions.add(position);
  }
  const label =
    [release.country, release.date?.slice(0, 4), release.formats.join("+")]
      .filter(Boolean)
      .join(" \u00b7 ") || null;
  const result = await withMusicEditionWrite(db, reviewed.editionId, async (trx) => {
    await assertCurrentAdmin(trx, input.actorUserId);
    if (!(await runtime.authorizeDatabaseMutation(trx, "music.album.release")))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_edition_changes_are_currently_418f0432ce"),
        503
      );
    await assertCurrentAdmin(trx, input.actorUserId);
    const current = await readReview(trx, input.albumId);
    if (current.editionId !== reviewed.editionId || current.revision !== reviewed.revision)
      throw conflict(applicationMessage("apiMessage.album_edition_changed_while_loading_6bfb6f8060"));
    const changed = await new MusicRepository(trx).replaceEditionTracks(
      reviewed.editionId,
      release.tracks,
      {
        discCount: release.discCount,
        externalReleaseId: release.releaseMbid,
        artistCredits: release.editionCredits ?? null,
        name: label,
      }
    );
    if (!changed.replaced) throw conflict(changed.reason ?? "Album edition cannot be replaced");
    await new IdentityRepository(trx).setExternalAlias(input.albumId, {
      provider: "musicbrainz",
      namespace: "release",
      value: release.releaseMbid,
    });
    if (!(await runtime.authorizeDatabaseMutation(trx, "music.album.release")))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_edition_changes_are_currently_418f0432ce"),
        503
      );
    await assertCurrentAdmin(trx, input.actorUserId);
    const event = await new EventLog(trx).append("music.album.release.changed", {
      resourceRef: `album:${input.albumId}`,
      correlationId: input.correlationId,
      payload: {
        editionId: reviewed.editionId,
        releaseMbid: release.releaseMbid,
        tracks: changed.tracks,
        actorUserId: input.actorUserId,
      },
    });
    if (!(await runtime.authorizeDatabaseMutation(trx, "music.album.release")))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_edition_changes_are_currently_418f0432ce"),
        503
      );
    await assertCurrentAdmin(trx, input.actorUserId);
    return {
      response: {
        ok: true,
        releaseMbid: release.releaseMbid,
        tracks: changed.tracks,
        edition: label,
      },
      event,
    };
  });
  try {
    await runtime.events.publishCommitted(result.event);
  } catch {
    /* Committed metadata cannot be undone by notification failure. */
  }
  return result.response;
}
