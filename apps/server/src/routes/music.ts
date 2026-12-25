import {
  AppError,
  ErrorCode,
  artistAlbumUpgradeStatusQuerySchema,
  artistAlbumUpgradeStatusSchema,
  musicTrackMappingsParamsSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { successReason } from "@mediarr/contracts/success-messages";
import {
  MBID,
  getMusicSearchArtistsByMbidReleaseGroupsParamsSchema,
  postMusicArtistsBodySchema,
  getMusicAlbumsByAlbumIdRepresentationsReadinessParamsSchema,
  postMusicArtistsFromMusicbrainzBodySchema_f8ee,
  getMusicAlbumsByAlbumIdRepresentationsReadinessQuerySchema,
  getMusicTracksByTrackIdLyricsParamsSchema,
  patchMusicArtistsByIdBodySchema,
  patchMusicAlbumsByAlbumIdBodySchema,
  getMusicSearchArtistsQuerySchema,
  getMusicSearchArtistsByMbidReleaseGroupsQuerySchema,
  getMusicAlbumsByAlbumIdRepresentationsByRepresentationIdTracksQuerySchema,
  postMusicAlbumsByAlbumIdReleaseBodySchema,
  getMusicAlbumsQuerySchema,
  getMusicAlbumsByAlbumIdReleasesParamsSchema,
  postMusicArtistsFromMusicbrainzBodySchema,
  postMusicArtistsFromMusicbrainzBodySchema_62d5,
  getMusicAlbumsByAlbumIdRepresentationsByRepresentationIdTracksParamsSchema,
  getMusicArtistsByIdParamsSchema,
  postMusicArtistsFromMusicbrainzBodySchema_7cea,
} from "@mediarr/contracts/requests/music";
import { sql, type Db } from "@mediarr/database";
import {
  IdentityRepository,
  LibraryMetadataError,
  MusicEditionWriteError,
  MusicRepository,
} from "@mediarr/domain";
import { SafeHttpClient, sanitizeForEgress } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { detailActivity } from "../services/detailActivity.js";
import { ChromaprintProvider, verifyTrackFingerprint } from "../services/fingerprint.js";
import { libraryDiskSizes } from "../services/library-disk-size.js";
import { cachedListSummary } from "../services/listSummaryCache.js";
import {
  embeddedLyricsProvider,
  lyricsForTrack,
  sidecarLyricsProvider,
} from "../services/lyrics.js";
import { getMusicTrackMappings } from "../services/music-track-mappings.js";
import {
  adoptMusicBrainz,
  musicAdoptionArtistMetadataSchema,
  musicAdoptionMetadataSchema,
  type MusicBrainzAdoptionInput,
} from "../services/musicAdoption.js";
import { artistSortNameUpdateSchema, setArtistSortName } from "../services/musicArtistSortName.js";
import { setAlbumMonitoring, setArtistMonitoring } from "../services/musicMonitoring.js";
import { listRecordingDuplicates } from "../services/musicRecordingDuplicates.js";
import { compareMusicAlbums } from "../services/musicAlbumComparison.js";
import { musicAlbumQualities } from "../services/musicAlbumQuality.js";
import { listMusicUpcoming } from "../services/musicUpcoming.js";
import {
  readMusicReleaseSelectionState,
  selectMusicRelease,
} from "../services/musicReleaseSelection.js";
import { readMusicRenditionFiles } from "../services/musicRenditionFiles.js";
import { musicRenditionUpgradeEvidence } from "../services/musicRenditionSlot.js";
import { readMusicRepresentationReadiness } from "../services/musicRepresentationReadiness.js";
import type { Runtime } from "../services/runtime.js";
import { artworkPresence, searchArtworkUrl } from "./artwork.js";
import { registerMusicArtistNameRoutes } from "./musicArtistName.js";
import { registerMusicCatalogRoutes } from "./musicCatalog.js";
import { registerMusicFileAssignmentRoutes } from "./musicFileAssignments.js";
import { registerMusicImportRecoveryRoutes } from "./musicImportRecovery.js";
import { registerMusicMetadataRefreshRoutes } from "./musicMetadataRefresh.js";
import { registerMusicQualityPolicyRoutes } from "./musicQualityPolicy.js";
import { registerMusicRenditionAcquisitionRoutes } from "./musicRenditionAcquisition.js";
import { registerMusicRenditionDesiredRoutes } from "./musicRenditionDesired.js";
import { registerMusicRenditionOrganizationRoutes } from "./musicRenditionOrganization.js";
import { registerMusicRenditionSetupRoutes } from "./musicRenditionSetup.js";
import { registerMusicRenditionSlotRoutes } from "./musicRenditionSlot.js";
import { registerMusicRenditionTrackFilesRoutes } from "./musicRenditionTrackFiles.js";
import { registerMusicRetagRoutes } from "./musicRetag.js";
import { registerMusicTrackFilesRoutes } from "./musicTrackFiles.js";
import { registerVerifiedMusicAddRoutes } from "./musicVerifiedAdd.js";

/**
 * Music API. V3-M13 made album acquisition the guarded ingress for Soulseek/slskd; master TODO
 * 091–096 add the catalogue side: MusicBrainz artist search with disambiguation, an artist's
 * release groups, and "add from MusicBrainz" (artist + selected release groups with MBID aliases;
 * track lists resolve in a durable background job). MusicBrainz calls are paced by the provider
 * governor (1 req/s policy); nothing here talks to MusicBrainz unpaced.
 */

export function registerMusicRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  registerMusicCatalogRoutes(app, db, runtime);
  registerVerifiedMusicAddRoutes(app, db, runtime);
  registerMusicRenditionSetupRoutes(app, db, runtime);
  registerMusicRenditionAcquisitionRoutes(app, db, runtime);
  registerMusicRenditionDesiredRoutes(app, db, runtime);
  registerMusicRenditionOrganizationRoutes(app, db, runtime);
  registerMusicQualityPolicyRoutes(app, db, runtime);
  registerMusicFileAssignmentRoutes(app, db, runtime);
  registerMusicImportRecoveryRoutes(app, db, runtime);
  registerMusicMetadataRefreshRoutes(app, db, runtime);
  registerMusicTrackFilesRoutes(app, db, runtime);
  registerMusicRetagRoutes(app, db, runtime);
  registerMusicRenditionTrackFilesRoutes(app, db, runtime);
  registerMusicRenditionSlotRoutes(app, db, runtime);
  registerMusicArtistNameRoutes(app, db, runtime);
  const music = new MusicRepository(db);
  const identities = new IdentityRepository(db);

  app.get(
    "/music/albums/:albumId/representations/readiness",
    {
      schema: {
        params: getMusicAlbumsByAlbumIdRepresentationsReadinessParamsSchema,
        querystring: getMusicAlbumsByAlbumIdRepresentationsReadinessQuerySchema,
        tags: ["music"],
      },
    },
    (req) => readMusicRepresentationReadiness(db, (req.params as { albumId: string }).albumId)
  );

  app.get(
    "/music/albums/:albumId/representations/:representationId/tracks",
    {
      schema: {
        params: getMusicAlbumsByAlbumIdRepresentationsByRepresentationIdTracksParamsSchema,
        querystring: getMusicAlbumsByAlbumIdRepresentationsByRepresentationIdTracksQuerySchema,
        tags: ["music"],
      },
    },
    (req) => {
      const { albumId, representationId } = req.params as {
        albumId: string;
        representationId: string;
      };
      return readMusicRenditionFiles(
        db,
        albumId,
        representationId,
        req.query as Parameters<typeof readMusicRenditionFiles>[3]
      );
    }
  );

  app.get("/music/artists", { schema: { tags: ["music"] } }, async () => {
    const artists = await music.listArtists();
    const sizes = await libraryDiskSizes(
      db,
      "artist",
      artists.map((a) => a.identityId)
    );
    const posters = await artworkPresence(
      db,
      artists.map((a) => a.identityId),
      "poster"
    );
    return {
      artists: artists.map((a) => ({
        ...a,
        sizeBytes: sizes.get(a.identityId) ?? null,
        posterUrl: posters.has(a.identityId) ? `/api/v1/artwork/poster/${a.identityId}` : null,
      })),
    };
  });

  app.get(
    "/music/albums",
    {
      schema: {
        tags: ["music"],
        querystring: getMusicAlbumsQuerySchema,
      },
    },
    async (req) => {
      const query = req.query as {
        limit?: number;
        offset?: number;
        q?: string;
        monitored?: "all" | "true" | "false";
        sort?: "size" | "added";
        order?: "asc" | "desc";
        complete?: "incomplete";
        compilations?: "only";
        quality?: "mixed";
        decade?: number;
      };
      const page =
        query.limit === undefined
          ? null
          : await music.listAlbumsPage(
              { ...query, limit: query.limit, offset: query.offset ?? 0 },
              {
                // Only the filter decides the chip counts; paging and sorting reuse them.
                summary: (compute) =>
                  cachedListSummary(
                    db,
                    db,
                    JSON.stringify([
                      "music-albums",
                      query.q ?? null,
                      query.monitored ?? null,
                      query.complete ?? null,
                      query.compilations ?? null,
                      query.quality ?? null,
                      query.decade ?? null,
                    ]),
                    compute
                  ),
              }
            );
      const albums = page?.albums ?? (await music.listAlbums());
      const sizes = page
        ? new Map(page.albums.map((a) => [a.identityId, a.sizeBytes]))
        : await libraryDiskSizes(
            db,
            "album",
            albums.map((a) => a.identityId)
          );
      const posters = await artworkPresence(
        db,
        albums.map((a) => a.identityId),
        "poster"
      );
      // OM010: a format badge per album on a bounded page (the unpaged list stays unchanged).
      const qualities = page ? await musicAlbumQualities(db, page.albums.map((a) => a.identityId)) : null;
      return {
        ...(page
          ? {
              total: page.total,
              filteredTotal: page.filteredTotal,
              incompleteTotal: page.incompleteTotal,
              mixedTotal: page.mixedTotal,
              decadeCounts: page.decadeCounts,
              offset: page.offset,
              limit: page.limit,
            }
          : {}),
        albums: albums.map((a) => ({
          ...a,
          sizeBytes: sizes.get(a.identityId) ?? null,
          posterUrl: posters.has(a.identityId) ? `/api/v1/artwork/poster/${a.identityId}` : null,
          ...(qualities ? { quality: qualities.get(a.identityId) ?? null } : {}),
        })),
      };
    }
  );

  /**
   * OM019/OM020: an artist's MusicBrainz facts (type, active years, members) and which related
   * artists — band members and the bands this artist plays in — are already in the library.
   * Read only; one governed provider request, made only when the operator opens the panel.
   */
  app.get(
    "/music/artists/:id/profile",
    { schema: { params: getMusicArtistsByIdParamsSchema, tags: ["music"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const artist = await db.selectFrom("artists").select(["identity_id", "name"]).where("identity_id", "=", id).executeTakeFirst();
      if (!artist)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_9fffac6801"), 404);
      const alias = await db
        .selectFrom("external_aliases")
        .select("value")
        .where("identity_id", "=", id)
        .where("provider", "=", "musicbrainz")
        .where("namespace", "=", "artist")
        .executeTakeFirst();
      if (!alias) return { state: "unlinked" as const, profile: null, inLibrary: [] };
      const profile = await runtime.metadataGovernor.schedule("musicbrainz", "foreground", () =>
        runtime.musicBrainz.artistProfile(alias.value)
      );
      const related = [...profile.members, ...profile.memberOf];
      const mbids = [...new Set(related.map((entry) => entry.mbid))];
      const rows = mbids.length
        ? await db
            .selectFrom("external_aliases")
            .innerJoin("artists", "artists.identity_id", "external_aliases.identity_id")
            .select(["external_aliases.value as mbid", "artists.identity_id as artistId", "artists.name as name"])
            .where("external_aliases.provider", "=", "musicbrainz")
            .where("external_aliases.namespace", "=", "artist")
            .where(sql<string>`lower(external_aliases.value)`, "in", mbids)
            .execute()
        : [];
      const byMbid = new Map(rows.filter((row) => row.artistId !== id).map((row) => [row.mbid.toLowerCase(), row]));
      const posters = await artworkPresence(db, [...byMbid.values()].map((row) => row.artistId), "poster");
      return {
        state: "linked" as const,
        profile,
        inLibrary: related.flatMap((entry) => {
          const row = byMbid.get(entry.mbid);
          if (!row) return [];
          byMbid.delete(entry.mbid);
          return [
            {
              artistId: row.artistId,
              name: row.name,
              relation: profile.members.some((member) => member.mbid === entry.mbid) ? ("member" as const) : ("band" as const),
              posterUrl: posters.has(row.artistId) ? `/api/v1/artwork/poster/${row.artistId}` : null,
            },
          ];
        }),
      };
    }
  );

  /** Artist search with MusicBrainz's disambiguation (type, country, years, tags). */
  app.get(
    "/music/search/artists",
    {
      schema: {
        querystring: getMusicSearchArtistsQuerySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      const { q, limit } = req.query as { q: string; limit: number };
      const hits = await runtime.metadataGovernor.schedule("musicbrainz", "foreground", () =>
        runtime.musicBrainz.searchArtists(q, limit)
      );
      const known = new Map<string, string>();
      for (const h of hits) {
        const aliases = await db
          .selectFrom("external_aliases")
          .select("identity_id")
          .where("provider", "=", "musicbrainz")
          .where("namespace", "=", "artist")
          .where(sql<string>`lower(value)`, "=", h.mbid.toLowerCase())
          .execute();
        const ids = [...new Set(aliases.map((alias) => alias.identity_id))];
        if (ids.length === 1) known.set(h.mbid, ids[0]!);
      }
      const posters = await artworkPresence(db, [...known.values()], "poster");
      return {
        query: q,
        results: hits.map((h) => {
          const artistId = known.get(h.mbid) ?? null;
          return {
            ...h,
            artistId,
            coverUrl:
              artistId && posters.has(artistId) ? `/api/v1/artwork/poster/${artistId}` : null,
          };
        }),
      };
    }
  );

  /** An artist's release groups (albums, EPs, singles, compilations, live) for the add flow. */
  app.get(
    "/music/search/artists/:mbid/release-groups",
    {
      schema: {
        params: getMusicSearchArtistsByMbidReleaseGroupsParamsSchema,
        querystring: getMusicSearchArtistsByMbidReleaseGroupsQuerySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      const { mbid } = req.params as { mbid: string };
      const { offset } = req.query as { offset: number };
      // One bounded provider request per governor unit; never hide additional pages inside the task.
      const page = await runtime.metadataGovernor.schedule("musicbrainz", "foreground", () =>
        runtime.musicBrainz.listReleaseGroupsPage(mbid, offset)
      );
      const groups = [...page.releaseGroups].sort((a, b) =>
        (b.firstReleaseDate ?? "").localeCompare(a.firstReleaseDate ?? "")
      );
      const knownAlbums = new Set(
        groups.length
          ? (
              await db
                .selectFrom("external_aliases")
                .select("value")
                .where("provider", "=", "musicbrainz")
                .where("namespace", "=", "album")
                .where(
                  sql<string>`lower(value)`,
                  "in",
                  groups.map((group) => group.mbid.toLowerCase())
                )
                .execute()
            ).map((row) => row.value.toLowerCase())
          : []
      );
      return {
        ...page,
        artistMbid: mbid,
        releaseGroups: groups.map((g) => ({
          ...g,
          coverUrl: MBID.safeParse(g.mbid).success
            ? searchArtworkUrl(db, `https://coverartarchive.org/release-group/${g.mbid}/front-250`)
            : null,
          inLibrary: knownAlbums.has(g.mbid.toLowerCase()),
        })),
      };
    }
  );

  /** Plain add by name (kept for imports without a MusicBrainz match). */
  app.post(
    "/music/artists",
    {
      schema: {
        body: postMusicArtistsBodySchema,
        tags: ["music"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as { name: string; monitored?: boolean };
      const id = await music.createArtist(body);
      reply.code(201);
      return { id, resourceRef: `artist:${id}` };
    }
  );

  /**
   * Add an artist from MusicBrainz with the release groups the operator selected. Idempotent:
   * an artist already known by MBID is reused, and release groups already in the library are
   * reused. Missing track lists receive a durable `music.resolve-tracks` intent in the same transaction.
   */
  app.post(
    "/music/artists/from-musicbrainz",
    {
      schema: {
        body: z
          .object({
            mbid: MBID,
            monitored: postMusicArtistsFromMusicbrainzBodySchema,
            releaseGroups: z
              .array(
                z
                  .object({
                    mbid: MBID,
                    albumType: postMusicArtistsFromMusicbrainzBodySchema_7cea,
                    primaryType: postMusicArtistsFromMusicbrainzBodySchema_f8ee,
                    secondaryTypes: postMusicArtistsFromMusicbrainzBodySchema_62d5,
                    monitored: postMusicArtistsFromMusicbrainzBodySchema,
                  })
                  .and(musicAdoptionMetadataSchema)
              )
              .max(500)
              .default([]),
          })
          .and(musicAdoptionArtistMetadataSchema),
        tags: ["music"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      let result;
      try {
        result = await adoptMusicBrainz(db, req.body as MusicBrainzAdoptionInput, req.id);
      } catch (error) {
        if (error instanceof LibraryMetadataError)
          throw new AppError(
            error.statusCode === 404
              ? ErrorCode.NOT_FOUND
              : error.statusCode === 400
                ? ErrorCode.VALIDATION_FAILED
                : ErrorCode.CONFLICT,
            error.message,
            error.statusCode
          );
        throw error;
      }
      reply.code(result.created ? 201 : 200);
      return { ...result, resourceRef: `artist:${result.artistId}` };
    }
  );

  /** On-demand, bounded positive quality evidence; never part of artist-detail polling. */
  app.get(
    "/music/artists/:id/upgrade-status",
    {
      schema: {
        params: getMusicArtistsByIdParamsSchema,
        querystring: artistAlbumUpgradeStatusQuerySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { offset, limit } = artistAlbumUpgradeStatusQuerySchema.parse(req.query);
      const artist = await db.selectFrom("artists").select("identity_id").where("identity_id", "=", id).executeTakeFirst();
      if (!artist)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.artist_not_found_3260d51457", { apiValue0: `${id}` }),
          404
        );
      // A single statement keeps the count and page coherent, including an empty/past-end page.
      // Only the selected albums reach the per-slot evaluator; no discography materialisation.
      const page = await db
        .selectFrom(
          db.selectFrom("album_groups")
            .select((eb) => eb.fn.countAll<number>().as("total"))
            .where("artist_identity_id", "=", id)
            .as("counts")
        )
        .leftJoin(
          db.selectFrom("album_groups")
            .select(["identity_id", "title"])
            .where("artist_identity_id", "=", id)
            .orderBy("identity_id")
            .offset(offset)
            .limit(limit)
            .as("page"),
          (join) => join.onTrue()
        )
        .select(["counts.total", "page.identity_id", "page.title"])
        .orderBy("page.identity_id")
        .execute();
      const albums = page.flatMap((row) =>
        row.identity_id === null || row.title === null ? [] : [{ albumId: row.identity_id, title: row.title }]
      );
      const upgrades = await musicRenditionUpgradeEvidence(db, albums.map((album) => album.albumId));
      const refs = albums.map((album) => `album:${album.albumId}`);
      // Return one deterministic latest row per page album, not its entire search history.
      const searches = refs.length
        ? await db.selectFrom("search_attempts as sa")
            .select(["sa.resource_ref", "sa.started_at", "sa.result_count", "sa.outcome"])
            .where("sa.resource_ref", "in", refs)
            .where(sql<boolean>`not exists (
              select 1 from search_attempts newer
              where newer.resource_ref = sa.resource_ref
                and (newer.started_at > sa.started_at
                  or (newer.started_at = sa.started_at and newer.id > sa.id))
            )`)
            .execute()
        : [];
      const lastSearch = new Map(searches.map((row) => [row.resource_ref, {
        at: row.started_at,
        results: Number(row.result_count),
        outcome: row.outcome,
      }]));
      return artistAlbumUpgradeStatusSchema.parse({
        artistId: id,
        albums: albums.map((album) => ({
          ...album,
          upgrades: upgrades.get(album.albumId) ?? [],
          lastSearch: lastSearch.get(`album:${album.albumId}`) ?? null,
        })),
        offset,
        limit,
        total: Number(page[0]?.total ?? 0),
      });
    }
  );

  /** Artist detail: the artist with its albums, track/file counts and deduplicated disk totals. */
  app.get(
    "/music/artists/:id",
    { schema: { params: getMusicArtistsByIdParamsSchema, tags: ["music"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const artist = await music.getArtist(id);
      if (!artist)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.artist_not_found_3260d51457", { apiValue0: `${id}` }),
          404
        );
      const aliases = await identities.listAliases(id);
      const albums = await music.listAlbumsForArtist(id);
      const posters = await artworkPresence(db, [id, ...albums.map((album) => album.identityId)], "poster");
      const sizes = await libraryDiskSizes(
        db,
        "album",
        albums.map((album) => album.identityId)
      );
      const artistSizes = await libraryDiskSizes(db, "artist", [id]);
      const qualities = await musicAlbumQualities(db, albums.map((album) => album.identityId));
      // W11: lets the page poll fast only while a search/download/import touches this artist.
      const activity = await detailActivity(db, [
        `artist:${id}`,
        ...albums.map((album) => `album:${album.identityId}`),
      ]);
      return {
        activity,
        artist: {
          ...artist,
          sizeBytes: artistSizes.get(id) ?? null,
          posterUrl: posters.has(id) ? `/api/v1/artwork/poster/${id}` : null,
          musicbrainzId:
            aliases.find((a) => a.provider === "musicbrainz" && a.namespace === "artist")?.value ??
            null,
        },
        albums: albums.map((album) => ({
          ...album,
          posterUrl: posters.has(album.identityId) ? `/api/v1/artwork/poster/${album.identityId}` : null,
          sizeBytes: sizes.get(album.identityId) ?? null,
          quality: qualities.get(album.identityId) ?? null,
        })),
      };
    }
  );

  app.patch(
    "/music/artists/:id",
    {
      schema: {
        params: getMusicArtistsByIdParamsSchema,
        body: patchMusicArtistsByIdBodySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return setArtistMonitoring(
        db,
        id,
        req.body as { expectedMonitored: boolean; monitored: boolean }
      );
    }
  );

  app.put(
    "/music/artists/:id/sort-name",
    {
      schema: {
        params: getMusicArtistsByIdParamsSchema,
        body: artistSortNameUpdateSchema,
        tags: ["music"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return setArtistSortName(db, id, req.body as z.infer<typeof artistSortNameUpdateSchema>);
    }
  );

  /** Editions to choose from: every official release of the album's release group (master TODO 096). */
  app.get(
    "/music/albums/:albumId/releases",
    { schema: { params: getMusicAlbumsByAlbumIdReleasesParamsSchema, tags: ["music"] } },
    async (req) => {
      const { albumId } = req.params as { albumId: string };
      const reviewed = await readMusicReleaseSelectionState(db, albumId);
      const rg = reviewed.releaseGroupMbid;
      const releases = await runtime.metadataGovernor.schedule("musicbrainz", "foreground", () =>
        runtime.musicBrainz.releasesForGroup(rg)
      );
      const fresh = await readMusicReleaseSelectionState(db, albumId);
      if (fresh.releaseGroupMbid !== rg)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.album_identity_changed_while_loading_9be738854d"),
          409
        );
      const current = fresh.currentReleaseMbid;
      return {
        albumId,
        releaseGroupMbid: rg,
        currentReleaseMbid: current,
        locked: fresh.locked,
        releases: releases.map((r) => ({ ...r, current: r.releaseMbid === current })),
      };
    }
  );

  /** Use a specific release as the album's edition: its track list replaces the current one. */
  app.post(
    "/music/albums/:albumId/release",
    {
      schema: {
        params: getMusicAlbumsByAlbumIdReleasesParamsSchema,
        body: postMusicAlbumsByAlbumIdReleaseBodySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId } = req.params as { albumId: string };
      const { releaseMbid } = req.body as { releaseMbid: string };
      try {
        return await selectMusicRelease(db, runtime, {
          albumId,
          releaseMbid,
          actorUserId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        if (error instanceof MusicEditionWriteError)
          throw new AppError(
            error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
            error.message,
            error.statusCode
          );
        throw error;
      }
    }
  );

  app.patch(
    "/music/albums/:albumId",
    {
      schema: {
        params: getMusicAlbumsByAlbumIdReleasesParamsSchema,
        body: patchMusicAlbumsByAlbumIdBodySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { albumId } = req.params as { albumId: string };
      return setAlbumMonitoring(
        db,
        albumId,
        req.body as {
          expectedMonitored: boolean;
          expectedArtistId: string;
          expectedArtistMonitored: boolean;
          monitored: boolean;
        }
      );
    }
  );

  // Same recording held on several releases (TODO 344): review only, never an automatic removal.
  app.get("/music/recording-duplicates", { schema: { tags: ["music"] } }, () =>
    listRecordingDuplicates(db)
  );

  // OM006: two albums that share recordings, side by side. Read-only; never a removal.
  app.get(
    "/music/albums/:albumId/compare/:otherAlbumId",
    {
      schema: {
        params: z.object({ albumId: z.string().uuid(), otherAlbumId: z.string().uuid() }).strict(),
        tags: ["music"],
      },
    },
    async (req) => {
      const { albumId, otherAlbumId } = req.params as { albumId: string; otherAlbumId: string };
      const comparison = await compareMusicAlbums(db, albumId, otherAlbumId);
      if (!comparison)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.album_not_found_9b39601b46"),
          404
        );
      return comparison;
    }
  );

  // OM008: new (30 days) and upcoming (60 days) releases of followed artists, from stored dates.
  app.get("/music/upcoming", { schema: { tags: ["music"] } }, () => listMusicUpcoming(db));

  // Read-only lyrics for one track (TODO 343): sidecar .lrc/.txt first, then the embedded tag.
  const lyricsProviders = [sidecarLyricsProvider, embeddedLyricsProvider()];
  app.get(
    "/music/tracks/:trackId/lyrics",
    { schema: { params: getMusicTracksByTrackIdLyricsParamsSchema, tags: ["music"] } },
    (req) =>
      lyricsForTrack(db, {
        trackId: (req.params as { trackId: string }).trackId,
        musicRoot: runtime.musicLibraryRoot,
        providers: lyricsProviders,
      })
  );

  // Optional, review-only fingerprint verification (TODO 149): Chromaprint + the owner's AcoustID key.
  const fingerprints = new ChromaprintProvider(new SafeHttpClient({ allowPrivateHosts: [] }), () =>
    runtime.metadataCredentials.resolve("acoustid", "ACOUSTID_API_KEY")
  );
  app.get(
    "/music/tracks/:trackId/fingerprint",
    { schema: { params: getMusicTracksByTrackIdLyricsParamsSchema, tags: ["music"] } },
    async (req) => {
      requireAdmin(req);
      const trackId = (req.params as { trackId: string }).trackId;
      if (!(await runtime.metadataCredentials.resolve("acoustid", "ACOUSTID_API_KEY"))) {
        return { trackId, verdict: "unavailable" as const, ...successReason("successMessage.fingerprint.keyNotConfigured") };
      }
      try {
        return await verifyTrackFingerprint(db, {
          trackId,
          musicRoot: runtime.musicLibraryRoot,
          provider: fingerprints,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return {
          trackId,
          verdict: "unavailable" as const,
          ...(code === "ENOENT"
            ? successReason("successMessage.fingerprint.nativeToolsMissing")
            : { reason: sanitizeForEgress(error instanceof Error ? error.message : String(error)).value }),
        };
      }
    }
  );

  app.get(
    "/music/albums/:albumId/track-mappings",
    { schema: { params: musicTrackMappingsParamsSchema, tags: ["music"] } },
    (req) => getMusicTrackMappings(db, (req.params as { albumId: string }).albumId)
  );

  app.get(
    "/music/albums/:albumId",
    { schema: { params: getMusicAlbumsByAlbumIdReleasesParamsSchema, tags: ["music"] } },
    async (req) => {
      const { albumId } = req.params as { albumId: string };
      const album = await music.getAlbum(albumId);
      if (!album)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.album_not_found_ca7393575d", { apiValue0: `${albumId}` }),
          404
        );
      return album;
    }
  );

  app.post(
    "/music/albums/:albumId/acquire",
    { schema: { params: getMusicAlbumsByAlbumIdReleasesParamsSchema, tags: ["music"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { albumId } = req.params as { albumId: string };
      const album = await music.getAlbum(albumId);
      if (!album)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.album_not_found_ca7393575d", { apiValue0: `${albumId}` }),
          404
        );
      // guarded ingress → enqueues soulseek.acquire (no direct runtime.soulseek call)
      const result = await runtime.commands.requestMusicAcquisition(albumId, req.id);
      if (!result.enqueued) {
        reply.code(409);
        return { enqueued: false, reason: result.reason, mode: result.mode };
      }
      reply.code(202);
      return { enqueued: true, jobId: result.jobId, mode: result.mode };
    }
  );
}
