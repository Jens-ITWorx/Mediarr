import { randomUUID } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import { withMusicEditionWrite, type IdentityRepository, type MusicRepository } from "@mediarr/domain";
import { parseIssueIdentifier, type ComicRepository } from "@mediarr/comics";
import type { ArtistPayload } from "./apply.js";
import type { ComicSeriesPayload } from "./mylar.js";
import type { PlanItem } from "./types.js";

/**
 * Writes what `library-match` found: the ids and the monitoring of the source app go onto the rows
 * Mediarr's scan already made. Monitoring is only ever switched on, because a scan leaves everything
 * unmonitored and an unmonitored donor item is no reason to undo a choice made in Mediarr. Files are
 * never touched, and a row that got an id since the preview is left alone.
 */

type ArtistAlbum = NonNullable<ArtistPayload["albums"]>[number];

const changed = (what: string) =>
  new Error(`This ${what} changed in the library since the preview. Preview the source again.`);

async function hasAlias(db: Db, identityId: string, provider: string, namespaces: string[]): Promise<boolean> {
  return !!(await db
    .selectFrom("external_aliases")
    .select("id")
    .where("identity_id", "=", identityId)
    .where("provider", "=", provider)
    .where("namespace", "in", namespaces)
    .executeTakeFirst());
}

export async function linkScannedArtist(
  db: Db,
  identities: IdentityRepository,
  item: PlanItem,
  payload: ArtistPayload
): Promise<string> {
  const artistId = item.existingIdentityId;
  const artist = artistId
    ? await db.selectFrom("artists").select("identity_id").where("identity_id", "=", artistId).executeTakeFirst()
    : undefined;
  if (!artistId || !artist || !payload.musicbrainzId || (await hasAlias(db, artistId, "musicbrainz", ["artist"])))
    throw changed("artist");
  const alias = await identities.setExternalAlias(artistId, {
    provider: "musicbrainz",
    namespace: "artist",
    value: payload.musicbrainzId,
  });
  if (alias.conflictId) throw changed("artist");
  if (payload.monitored)
    await db.updateTable("artists").set({ monitored: 1, updated_at: nowIso() }).where("identity_id", "=", artistId).execute();
  return artistId;
}

export async function linkScannedAlbum(
  db: Db,
  repos: { identities: IdentityRepository; music: MusicRepository },
  artistId: string,
  album: ArtistAlbum
): Promise<void> {
  const albumId = album.existingAlbumId!;
  const row = await db
    .selectFrom("album_groups")
    .select(["artist_identity_id", "release_year"])
    .where("identity_id", "=", albumId)
    .executeTakeFirst();
  if (!row || (await hasAlias(db, albumId, "musicbrainz", ["album"]))) throw changed("album");
  const alias = await repos.identities.setExternalAlias(albumId, {
    provider: "musicbrainz",
    namespace: "album",
    value: album.musicbrainzId!,
  });
  if (alias.conflictId) throw changed("album");
  await db
    .updateTable("album_groups")
    .set({
      artist_identity_id: artistId,
      ...(row.release_year == null && album.releaseYear != null ? { release_year: album.releaseYear } : {}),
      ...(album.monitored ? { monitored: 1 } : {}),
    })
    .where("identity_id", "=", albumId)
    .execute();
  const editions = await db
    .selectFrom("album_editions")
    .select(["id", "disc_count"])
    .where("album_group_identity_id", "=", albumId)
    .execute();
  const editionIds = editions.map((edition) => edition.id);
  if (album.monitored && editionIds.length)
    await db.updateTable("tracks").set({ monitored: 1 }).where("album_edition_id", "in", editionIds).execute();
  const target = editions.find((edition) => edition.id === album.existingEditionId);
  if (album.tracks.length) {
    if (!target) throw changed("album");
    await withMusicEditionWrite(db, target.id, async (trx) => {
      for (const track of album.tracks) {
        if (track.existingTrackId) {
          await trx
            .updateTable("tracks")
            .set({ recording_external_id: track.recordingId })
            .where("id", "=", track.existingTrackId)
            .where("album_edition_id", "in", editionIds)
            .where("recording_external_id", "is", null)
            .execute();
          continue;
        }
        await trx
          .insertInto("tracks")
          .values({
            id: randomUUID(),
            album_edition_id: target.id,
            disc_number: track.disc,
            track_number: track.track,
            title: track.title,
            recording_external_id: track.recordingId,
            duration_seconds: track.durationSeconds,
            monitored: album.monitored ? 1 : 0,
          })
          .onConflict((oc) => oc.columns(["album_edition_id", "disc_number", "track_number"]).doNothing())
          .execute();
      }
      const discs = Math.max(target.disc_count, ...album.tracks.map((track) => track.disc));
      if (discs > target.disc_count)
        await trx.updateTable("album_editions").set({ disc_count: discs }).where("id", "=", target.id).execute();
    });
  }
  if (row.artist_identity_id !== artistId) await removeEmptyArtist(db, row.artist_identity_id);
}

/** A second spelling the scan made ("Jay-Z" beside "JAY-Z") that no album belongs to any more. */
async function removeEmptyArtist(db: Db, artistId: string): Promise<void> {
  const artist = await db
    .selectFrom("artists")
    .select("identity_id")
    .where("identity_id", "=", artistId)
    .where("monitored", "=", 0)
    .where((eb) =>
      eb.not(eb.exists(eb.selectFrom("album_groups").select("identity_id").where("artist_identity_id", "=", artistId)))
    )
    .where((eb) => eb.not(eb.exists(eb.selectFrom("external_aliases").select("id").where("identity_id", "=", artistId))))
    .executeTakeFirst();
  if (artist) await db.deleteFrom("media_identities").where("id", "=", artistId).where("kind", "=", "artist").execute();
}

/**
 * Links a scanned comic series to its ComicVine volume and brings the other spellings of the same
 * folder under it. An issue number both spellings have stays where it is: those are two files.
 */
export async function linkScannedComics(
  db: Db,
  repos: { identities: IdentityRepository; comics: ComicRepository },
  item: PlanItem,
  payload: ComicSeriesPayload
): Promise<string> {
  const seriesId = item.existingIdentityId;
  const series = seriesId
    ? await db.selectFrom("comic_series").selectAll().where("identity_id", "=", seriesId).executeTakeFirst()
    : undefined;
  if (!seriesId || !series || (await hasAlias(db, seriesId, "comicvine", ["comic", "comic-series"])))
    throw changed("comic series");
  await repos.comics.addSeriesAlias(seriesId, "comicvine", "comic-series", payload.comicVineId);
  await db
    .updateTable("comic_series")
    .set({
      publisher: series.publisher ?? payload.publisher,
      start_year: series.start_year ?? payload.startYear,
      cover_url: series.cover_url ?? payload.coverUrl,
      total_issues: series.total_issues ?? payload.totalIssues,
      ...(series.status === "unknown" ? { status: payload.status } : {}),
      ...(payload.monitored ? { monitored: 1 } : {}),
      updated_at: nowIso(),
    })
    .where("identity_id", "=", seriesId)
    .execute();

  const keys = new Set(
    (await db.selectFrom("comic_issues").select("issue_sort_key").where("series_identity_id", "=", seriesId).execute())
      .map((issue) => issue.issue_sort_key)
  );
  for (const otherId of payload.mergeSeriesIds ?? []) {
    if (await hasAlias(db, otherId, "comicvine", ["comic", "comic-series"])) continue;
    const issues = await db
      .selectFrom("comic_issues")
      .select(["identity_id", "issue_sort_key"])
      .where("series_identity_id", "=", otherId)
      .orderBy("issue_sort_key")
      .execute();
    let left = 0;
    for (const issue of issues) {
      if (keys.has(issue.issue_sort_key)) {
        left++;
        continue;
      }
      keys.add(issue.issue_sort_key);
      await db
        .updateTable("comic_issues")
        .set({ series_identity_id: seriesId, updated_at: nowIso() })
        .where("identity_id", "=", issue.identity_id)
        .execute();
    }
    if (left === 0)
      await db.deleteFrom("media_identities").where("id", "=", otherId).where("kind", "=", "comic-series").execute();
  }

  for (const issue of payload.issues) {
    if (!keys.has(parseIssueIdentifier(issue.identifier).sortKey)) continue;
    const [current, duplicate] = await repos.comics.matchingIssues(seriesId, issue.identifier);
    if (!current || duplicate) continue;
    if (issue.comicVineId && !(await hasAlias(db, current.identity_id, "comicvine", ["comic-issue"]))) {
      const alias = await repos.identities.setExternalAlias(current.identity_id, {
        provider: "comicvine",
        namespace: "comic-issue",
        value: issue.comicVineId,
      });
      if (alias.conflictId) throw new Error("ComicVine issue already belongs to another issue. Review the volume.");
    }
    const row = await db
      .selectFrom("comic_issues")
      .select(["title", "cover_date", "store_date"])
      .where("identity_id", "=", current.identity_id)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("comic_issues")
      .set({
        title: row.title ?? issue.title,
        cover_date: row.cover_date ?? issue.coverDate,
        store_date: row.store_date ?? issue.storeDate,
        ...(issue.monitored && payload.monitored ? { monitored: 1 } : {}),
        updated_at: nowIso(),
      })
      .where("identity_id", "=", current.identity_id)
      .execute();
  }
  return seriesId;
}
