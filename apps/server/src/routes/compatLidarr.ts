import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import { MusicRepository } from "@mediarr/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  listTags,
  numericIdsFor,
  qualityProfileDtos,
  refForNumericId,
  rootFolderDto,
} from "../services/compat.js";
import { validateToken } from "../services/tokens.js";

/**
 * Lidarr-compatible persona (master TODO 192) — READ-ONLY. Lidarr clients (dashboards, request
 * tools, scrobbler helpers) can list artists, albums, profiles and the root folder with a
 * `compat:lidarr` token. Nothing here mutates: add/monitor/search stay first-party Mediarr commands,
 * and an unregistered verb is a plain 404. Ids are the shared stable compat numeric ids.
 */
const METADATA_PROFILE = { id: 1, name: "Standard" };

type ArtistRow = Awaited<ReturnType<MusicRepository["listArtists"]>>[number];

const percent = (files: number, tracks: number) =>
  tracks ? Math.round((files / tracks) * 1000) / 10 : 0;

export function registerLidarrCompat(
  app: FastifyInstance,
  db: Db,
  options: { musicRoot: string }
): void {
  const music = new MusicRepository(db);
  const rawApiKey = (req: FastifyRequest): string =>
    (req.headers["x-api-key"] as string | undefined) ??
    (req.query as { apikey?: string }).apikey ??
    "";

  async function mbids(ids: string[], namespace: "artist" | "album") {
    if (ids.length === 0) return new Map<string, string>();
    const rows = await db
      .selectFrom("external_aliases")
      .select(["identity_id", "value"])
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", namespace)
      .where("identity_id", "in", ids)
      .execute();
    return new Map(rows.map((row) => [row.identity_id, row.value]));
  }

  async function artistIdentityFor(numericId: number) {
    const ref = await refForNumericId(db, numericId);
    return ref?.startsWith("artist:") ? ref.slice("artist:".length) : null;
  }

  async function artistDtos(rows: ArtistRow[]) {
    const ids = await numericIdsFor(
      db,
      rows.map((row) => `artist:${row.identityId}`)
    );
    const foreign = await mbids(
      rows.map((row) => row.identityId),
      "artist"
    );
    const [profile] = await qualityProfileDtos(db);
    return rows.map((row) => ({
      id: ids.get(`artist:${row.identityId}`)!,
      artistName: row.name,
      sortName: row.sortName,
      foreignArtistId: foreign.get(row.identityId) ?? null,
      monitored: row.monitored,
      status: "continuing",
      path: null,
      rootFolderPath: options.musicRoot,
      qualityProfileId: profile?.id ?? 0,
      metadataProfileId: METADATA_PROFILE.id,
      tags: [],
      images: [],
      statistics: { albumCount: row.albumCount },
    }));
  }

  function albumDto(
    album: {
      identityId: string;
      title: string;
      albumType: string;
      monitored: boolean;
      releaseDate: string | null;
    },
    id: number,
    artistId: number,
    mbid: string | undefined,
    counts?: { trackCount: number; fileCount: number }
  ) {
    return {
      id,
      title: album.title,
      foreignAlbumId: mbid ?? null,
      artistId,
      albumType: album.albumType,
      monitored: album.monitored,
      releaseDate: album.releaseDate,
      images: [],
      ...(counts
        ? {
            statistics: {
              trackCount: counts.trackCount,
              trackFileCount: counts.fileCount,
              totalTrackCount: counts.trackCount,
              percentOfTracks: percent(counts.fileCount, counts.trackCount),
            },
          }
        : {}),
    };
  }

  app.register(
    async (instance) => {
      instance.addHook("onRequest", async (req) => {
        const token = await validateToken(db, rawApiKey(req), "compat:lidarr", req.ip);
        if (!token)
          throw new AppError(
            ErrorCode.UNAUTHENTICATED,
            applicationMessage("apiMessage.lidarr_persona_invalid_api_key_1e339248fd"),
            401
          );
      });

      instance.get("/api/v1/system/status", { schema: { hide: true } }, async () => ({
        appName: "Lidarr",
        instanceName: "Mediarr (lidarr, read-only)",
        version: "2.9.6.0",
        buildTime: "2026-01-01T00:00:00Z",
        isDocker: true,
        authentication: "apikey",
        urlBase: "/compat/lidarr",
        mediarr: true,
        readOnly: true,
      }));

      instance.get("/api/v1/artist", { schema: { hide: true } }, async () =>
        artistDtos(await music.listArtists())
      );

      instance.get("/api/v1/artist/:id", { schema: { hide: true } }, async (req) => {
        const identityId = await artistIdentityFor(Number((req.params as { id: string }).id));
        const artist = identityId
          ? (await music.listArtists()).find((row) => row.identityId === identityId)
          : undefined;
        if (!artist)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.artist_not_found_9fffac6801"),
            404
          );
        const [dto] = await artistDtos([artist]);
        const albums = await music.listAlbumsForArtist(artist.identityId);
        const trackCount = albums.reduce((sum, album) => sum + album.trackCount, 0);
        const fileCount = albums.reduce((sum, album) => sum + album.fileCount, 0);
        return {
          ...dto!,
          statistics: {
            albumCount: albums.length,
            trackCount,
            trackFileCount: fileCount,
            totalTrackCount: trackCount,
            percentOfTracks: percent(fileCount, trackCount),
          },
        };
      });

      instance.get("/api/v1/album", { schema: { hide: true } }, async (req) => {
        const artistParam = (req.query as { artistId?: string }).artistId;
        if (artistParam !== undefined) {
          const artistId = Number(artistParam);
          const identityId = await artistIdentityFor(artistId);
          if (!identityId) return [];
          const albums = await music.listAlbumsForArtist(identityId);
          const ids = await numericIdsFor(
            db,
            albums.map((album) => `album:${album.identityId}`)
          );
          const foreign = await mbids(
            albums.map((album) => album.identityId),
            "album"
          );
          return albums.map((album) =>
            albumDto(
              {
                ...album,
                releaseDate:
                  album.firstReleaseDate ??
                  (album.releaseYear ? `${album.releaseYear}-01-01` : null),
              },
              ids.get(`album:${album.identityId}`)!,
              artistId,
              foreign.get(album.identityId),
              album
            )
          );
        }
        // Library-wide listing: one query and no per-album track statistics; ask per artist for those.
        const rows = await db
          .selectFrom("album_groups")
          .select([
            "identity_id",
            "title",
            "artist_identity_id",
            "release_year",
            "album_type",
            "monitored",
          ])
          .orderBy("title")
          .execute();
        const ids = await numericIdsFor(db, [
          ...rows.map((row) => `album:${row.identity_id}`),
          ...rows.map((row) => `artist:${row.artist_identity_id}`),
        ]);
        const foreign = await mbids(
          rows.map((row) => row.identity_id),
          "album"
        );
        return rows.map((row) =>
          albumDto(
            {
              identityId: row.identity_id,
              title: row.title,
              albumType: row.album_type,
              monitored: row.monitored === 1,
              releaseDate: row.release_year ? `${row.release_year}-01-01` : null,
            },
            ids.get(`album:${row.identity_id}`)!,
            ids.get(`artist:${row.artist_identity_id}`)!,
            foreign.get(row.identity_id)
          )
        );
      });

      instance.get("/api/v1/qualityprofile", { schema: { hide: true } }, async () =>
        qualityProfileDtos(db)
      );
      instance.get("/api/v1/metadataprofile", { schema: { hide: true } }, async () => [
        METADATA_PROFILE,
      ]);
      instance.get("/api/v1/rootfolder", { schema: { hide: true } }, async () => [
        rootFolderDto(1, options.musicRoot),
      ]);
      instance.get("/api/v1/tag", { schema: { hide: true } }, async () => listTags(db));
    },
    { prefix: "/compat/lidarr" }
  );
}
