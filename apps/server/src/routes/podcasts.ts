import path from "node:path";
import { FEED_EXTRAS_MAX_BYTES, parseFeedChapters, transcriptKind, transcriptText } from "../services/podcastFeedExtras.js";
import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  patchPodcastsByIdBodySchema_4c78,
  postPodcastsByIdBackfillBodySchema,
  postPodcastsPreviewBodySchema,
  requestSchema_3ac039cd62,
  deletePodcastsByIdEpisodesByEpisodeIdFileBodySchema,
  postPodcastsByIdEpisodesByEpisodeIdSkipBodySchema,
  postPodcastsByIdEpisodesByEpisodeIdPublishBodySchema,
  getPodcastsByIdEpisodesByEpisodeIdParamsSchema,
  patchPodcastsByIdBodySchema,
  patchPodcastsByIdBodySchema_0407,
  requestSchema_70714b44c3,
  requestSchema_894f1ca624,
  postPodcastsBodySchema,
  putTranscriptionSettingsBodySchema,
  getPodcastsSearchQuerySchema,
  postPodcastsBodySchema_e4a2,
  postPodcastsBodySchema_9631,
  requestSchema_dc96876a22,
  postPodcastsBodySchema_ef1d,
  requestSchema_fa226a6cfe,
} from "@mediarr/contracts/requests/podcasts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { podcastBackfillEstimate } from "../services/podcastBackfillEstimate.js";
import { AcquisitionExclusionRepository } from "@mediarr/domain";
import { SafeHttpClient } from "@mediarr/networking";
import {
  fetchFeed as fetchFeedDocument,
  parseCategories,
  parsePodcastFeed,
  parseShowExtras,
  PodcastRepository,
  readRetentionInputs,
  selectRetentionCandidates,
  splitFeedCredentials,
  type EpisodeFilter,
  type EpisodeSort,
  type FeedAuth,
} from "@mediarr/podcasts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import { detailActivity } from "../services/detailActivity.js";
import { feedFetchFailureMessage } from "../services/feedFetchError.js";
import { libraryDiskSizes } from "../services/library-disk-size.js";
import type { Runtime } from "../services/runtime.js";
import { openColumn, sealColumn } from "../services/secret-fields.js";
import {
  readTranscriptionSettings,
  writeTranscriptionSettings,
} from "../services/transcription.js";
import { podcastArtworkUrl, searchArtworkUrl } from "./artwork.js";

/**
 * Podcasts API (M38, extended for master TODO 106–123). Thin surface over the composed
 * foundations: subscribing fetches + parses the feed, creates the show on the identity graph, and
 * registers a MonitorableSource of kind "podcast" — the SHARED monitor.tick then discovers
 * episodes and the durable job downloads them. No podcast-specific scheduler.
 *
 * Search uses Apple's public, keyless Podcast Search API; it returns feed URLs, which is all a
 * subscription needs — no Apple account, no key, nothing stored. Override the base URL with
 * MEDIARR_PODCAST_SEARCH_URL (tests point it at a local stub).
 */
const DEFAULT_SEARCH_URL = "https://itunes.apple.com/search";

interface ItunesResult {
  collectionId?: number;
  collectionName?: string;
  artistName?: string;
  feedUrl?: string;
  artworkUrl600?: string;
  artworkUrl100?: string;
  genres?: string[];
  trackCount?: number;
  releaseDate?: string;
  collectionExplicitness?: string;
  country?: string;
}

export function registerPodcastRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts">
): void {
  const repo = new PodcastRepository(db);
  const acquisitionExclusions = new AcquisitionExclusionRepository(db);
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts ?? [] });
  const searchUrl = process.env.MEDIARR_PODCAST_SEARCH_URL || DEFAULT_SEARCH_URL;

  async function fetchFeed(
    feedUrl: string,
    auth: FeedAuth | null
  ): Promise<
    ReturnType<typeof parsePodcastFeed> & {
      finalUrl: string;
      redirected: boolean;
      permanentRedirect: boolean;
      clearAuth: boolean;
      etag: string | null;
      lastModified: string | null;
    }
  > {
    let fetched;
    try {
      fetched = await fetchFeedDocument(http, feedUrl, { auth });
    } catch (err) {
      // D6: a safe classification only — never the transport error (LAN hosts, URLs, redirects).
      throw new AppError(ErrorCode.VALIDATION_FAILED, feedFetchFailureMessage(err), 400);
    }
    const feed = parsePodcastFeed(fetched.xml);
    if (feed.episodes.length === 0 && feed.show.title === "Untitled Podcast") {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.that_url_is_not_a_ee932903b6"),
        400
      );
    }
    return {
      ...feed,
      finalUrl: fetched.finalUrl,
      redirected: fetched.redirected,
      permanentRedirect: fetched.permanentRedirect,
      clearAuth: fetched.clearAuth,
      etag: fetched.etag,
      lastModified: fetched.lastModified,
    };
  }

  function storedAuth(row: { feed_auth: string | null }): FeedAuth | null {
    const opened = openColumn(row.feed_auth, runtime.secretBox);
    if (!opened) return null;
    try {
      return JSON.parse(opened) as FeedAuth;
    } catch {
      return null;
    }
  }

  async function saveAuth(showId: string, auth: FeedAuth | null): Promise<void> {
    await db
      .updateTable("podcast_shows")
      .set({
        feed_auth: auth ? sealColumn(JSON.stringify(auth), runtime.secretBox) : null,
        updated_at: new Date().toISOString(),
      })
      .where("identity_id", "=", showId)
      .execute();
  }

  async function reportFeedAuthRequired(showId: string): Promise<void> {
    const resourceRef = `podcast:${showId}`;
    await runtime.events.append("podcast.feed.auth_required", { resourceRef, payload: { showId } });
    await runtime.attention.raise({
      fingerprint: `podcast:feed-auth:${showId}`, kind: "integration", severity: "warning",
      title: "Podcast feed moved to another server",
      detail: "The feed credentials were cleared because the subscription moved to another origin. Re-enter credentials for the new feed if it requires authentication.",
      source: "podcast-feed", affected: [resourceRef], actions: ["resolve"],
    });
  }

  async function sourceFor(showId: string) {
    return db
      .selectFrom("monitorable_sources")
      .select([
        "id",
        "paused",
        "last_check_at",
        "last_success_at",
        "last_error",
        "next_check_at",
        "backfill_state",
        "poll_interval_seconds",
        "policy",
      ])
      .where("kind", "=", "podcast")
      .where("identity_ref", "=", showId)
      .executeTakeFirst();
  }

  function sourceDto(src: Awaited<ReturnType<typeof sourceFor>>) {
    if (!src) return null;
    let backfill: { requested: boolean; done: boolean; processed: number } | null = null;
    if (src.backfill_state) {
      try {
        const st = JSON.parse(src.backfill_state) as {
          done?: boolean;
          processed?: number;
          request?: { kind?: string };
        };
        backfill = {
          requested: st.request?.kind !== "none",
          done: Boolean(st.done),
          processed: st.processed ?? 0,
        };
      } catch {
        backfill = null;
      }
    }
    return {
      id: src.id,
      paused: src.paused === 1,
      lastCheckAt: src.last_check_at,
      lastSuccessAt: src.last_success_at,
      lastError: src.last_error,
      nextCheckAt: src.next_check_at,
      pollIntervalSeconds: src.poll_interval_seconds,
      backfill,
      /** TODO 15/16: take revised enclosures automatically */
      upgrades: (() => {
        try {
          return (JSON.parse(src.policy) as { upgrades?: string }).upgrades === "on";
        } catch {
          return false;
        }
      })(),
    };
  }

  /** Library overview: every subscription with episode counts and monitoring state. */
  app.get("/podcasts", { schema: { tags: ["podcasts"] } }, async () => {
    const shows = await repo.listShowsWithCounts();
    const sizes = await libraryDiskSizes(
      db,
      "podcastShow",
      shows.map((s) => s.identityId)
    );
    const sources = await db
      .selectFrom("monitorable_sources")
      .select(["identity_ref", "paused", "last_check_at", "last_error"])
      .where("kind", "=", "podcast")
      .execute();
    const byShow = new Map(sources.map((s) => [s.identity_ref, s]));
    return {
      shows: shows.map((s) => {
        const src = byShow.get(s.identityId);
        return {
          ...s,
          sizeBytes: sizes.get(s.identityId) ?? null,
          imageUrl: podcastArtworkUrl(db, s.imageUrl),
          paused: src ? src.paused === 1 : false,
          lastCheckAt: src?.last_check_at ?? null,
          lastError: src?.last_error ?? null,
        };
      }),
    };
  });

  /** Keyless podcast search (Apple Podcast Search API); returns feed URLs to preview/subscribe. */
  app.get(
    "/podcasts/search",
    { schema: { querystring: getPodcastsSearchQuerySchema, tags: ["podcasts"] } },
    async (req) => {
      const { q, limit } = req.query as { q: string; limit: number };
      const url = new URL(searchUrl);
      url.searchParams.set("media", "podcast");
      url.searchParams.set("entity", "podcast");
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("term", q);
      let body: { results?: ItunesResult[] };
      try {
        body = (
          await http.request(url.toString(), {
            method: "GET",
            headers: { accept: "application/json" },
          })
        ).json() as { results?: ItunesResult[] };
      } catch (err) {
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.podcast_search_is_unavailable_4bf9ae58b6", {
            apiValue0: `${(err as Error).message}`,
          }),
          502
        );
      }
      const subscribed = new Set(
        (await db.selectFrom("podcast_shows").select("feed_url").execute()).map((r) => r.feed_url)
      );
      const results = (body.results ?? [])
        .filter((r) => typeof r.feedUrl === "string" && r.feedUrl.startsWith("http"))
        .map((r) => ({
          id: r.collectionId ?? null,
          title: r.collectionName ?? "Untitled",
          author: r.artistName ?? null,
          feedUrl: r.feedUrl!,
          artworkUrl: searchArtworkUrl(db, r.artworkUrl600 ?? r.artworkUrl100),
          genres: (r.genres ?? []).filter((g) => g !== "Podcasts"),
          episodeCount: r.trackCount ?? null,
          latestReleaseAt: r.releaseDate ?? null,
          explicit:
            r.collectionExplicitness === "explicit"
              ? true
              : r.collectionExplicitness === "cleaned"
                ? false
                : null,
          subscribed: subscribed.has(r.feedUrl!),
        }));
      return { query: q, results };
    }
  );

  /** Fetch + parse a feed WITHOUT subscribing: what the operator is about to add. */
  const feedAuthBody = requestSchema_fa226a6cfe;

  app.post(
    "/podcasts/preview",
    {
      schema: {
        body: z.object({ feedUrl: postPodcastsPreviewBodySchema, feedAuth: feedAuthBody }),
        tags: ["podcasts"],
      },
    },
    async (req) => {
      // D6: a server-side fetch of an operator-supplied URL is an acquisition action, like subscribe.
      authorizeAction(req, "ACQUIRE_MUTATE");
      const body = req.body as { feedUrl: string; feedAuth?: FeedAuth | null };
      const split = splitFeedCredentials(body.feedUrl);
      const feedUrl = split.url;
      const auth = body.feedAuth ?? split.auth;
      const feed = await fetchFeed(feedUrl, auth);
      const existing =
        (await repo.findShowByFeed(feedUrl)) ??
        (feed.redirected ? await repo.findShowByFeed(feed.finalUrl) : null);
      const sorted = feed.episodes
        .slice()
        .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
      return {
        feedUrl,
        show: { ...feed.show, imageUrl: podcastArtworkUrl(db, feed.show.imageUrl) },
        episodeCount: feed.episodes.length,
        latestPublishedAt: sorted[0]?.publishedAt ?? null,
        oldestPublishedAt: sorted.at(-1)?.publishedAt ?? null,
        withEnclosure: feed.episodes.filter((e) => e.enclosureUrl).length,
        hasChapters: feed.episodes.some((e) => e.chaptersUrl),
        hasTranscripts: feed.episodes.some((e) => e.transcriptUrl),
        latest: sorted
          .slice(0, 5)
          .map((e) => ({
            title: e.title,
            publishedAt: e.publishedAt,
            durationSeconds: e.durationSeconds,
            episodeType: e.episodeType,
          })),
        alreadySubscribed: existing != null,
        showId: existing,
        redirectedTo: feed.redirected ? feed.finalUrl : null,
        requiresAuth: auth != null,
      };
    }
  );

  /** Subscribe to a feed: parse → create show → register a podcast MonitorableSource. */
  app.post(
    "/podcasts",
    {
      schema: {
        body: z.object({
          feedUrl: postPodcastsPreviewBodySchema,
          retentionKeepRecent: postPodcastsBodySchema,
          backfill: postPodcastsBodySchema_9631,
          /** with backfill: only the newest N episodes (bounded catch-up); omitted = all history */
          backfillNewest: postPodcastsBodySchema_ef1d,
          monitored: postPodcastsBodySchema_e4a2,
          feedAuth: feedAuthBody,
        }),
        tags: ["podcasts"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        feedUrl: string;
        retentionKeepRecent?: number | null;
        backfill: boolean;
        backfillNewest?: number;
        monitored: boolean;
        feedAuth?: FeedAuth | null;
      };
      const split = splitFeedCredentials(body.feedUrl);
      const auth = body.feedAuth ?? split.auth;
      const feed = await fetchFeed(split.url, auth);
      // a permanently moved feed is stored under its final address (master TODO 116)
      const feedUrl = feed.permanentRedirect ? feed.finalUrl : split.url;
      const existing =
        (await repo.findShowByFeed(feedUrl)) ?? (await repo.findShowByFeed(split.url));
      if (existing) {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.already_subscribed_to_this_feed_2aa5dbec9a"),
          409
        );
      }
      const showId = await repo.createShow({
        feedUrl,
        meta: feed.show,
        monitored: body.monitored,
        ...(body.retentionKeepRecent !== undefined
          ? { retentionKeepRecent: body.retentionKeepRecent }
          : {}),
      });
      if (auth && !feed.clearAuth) await saveAuth(showId, auth);
      if (auth && feed.clearAuth) await reportFeedAuthRequired(showId);
      await db
        .updateTable("podcast_shows")
        .set({ feed_etag: feed.etag, feed_last_modified: feed.lastModified })
        .where("identity_id", "=", showId)
        .execute();
      // the catalogue is visible immediately (every episode as a row); downloads follow the
      // monitoring mode — future only, or a backfill through the SHARED history walk
      for (const ep of feed.episodes) await repo.upsertEpisode(showId, ep);
      const sourceId = await runtime.monitor.createSource({
        kind: "podcast",
        provider: "podcast-feed",
        locator: feedUrl,
        label: feed.show.title,
        identityRef: showId,
        mode: "auto_future",
        startAtNow: !body.backfill,
        pollIntervalSeconds: 3600,
      });
      if (body.backfill) {
        await runtime.monitor.requestBackfill(
          sourceId,
          body.backfillNewest ? { kind: "newest", count: body.backfillNewest } : { kind: "all" }
        );
      }
      if (!body.monitored) await runtime.monitor.setPaused(sourceId, true);
      await repo.recomputeWanted(showId);
      reply.code(201);
      return { showId, sourceId, title: feed.show.title, episodesInFeed: feed.episodes.length };
    }
  );

  const showParams = requestSchema_dc96876a22;
  const episodesQuery = requestSchema_894f1ca624;

  app.get(
    "/podcasts/:id",
    { schema: { params: showParams, querystring: episodesQuery, tags: ["podcasts"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const q = req.query as {
        filter: EpisodeFilter;
        sort: EpisodeSort;
        limit: number;
        offset: number;
      };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      const page = await repo.listEpisodesPage(id, q);
      const sizes = await libraryDiskSizes(db, "podcastShow", [id]);
      // W11: episode downloads/transcriptions carry per-episode refs, joined back to this show.
      const activity = await detailActivity(db, [`podcast:${id}`, `podcast-show:${id}`], {
        prefixJoin: {
          prefix: "podcast-episode:",
          table: "podcast_episodes",
          childIdColumn: "identity_id",
          parentColumn: "show_identity_id",
          parentId: id,
        },
      });
      return {
        activity,
        show: {
          identityId: show.identity_id,
          sizeBytes: sizes.get(id) ?? null,
          title: show.title,
          author: show.author,
          description: show.description,
          imageUrl: podcastArtworkUrl(db, show.image_url),
          language: show.language,
          link: show.link,
          feedUrl: show.feed_url,
          categories: parseCategories(show.categories),
          explicit: show.explicit == null ? null : show.explicit === 1,
          monitored: show.monitored === 1,
          retentionKeepRecent: show.retention_keep_recent,
          retentionMaxAgeDays: show.retention_max_age_days,
          retentionListenedOnly: show.retention_listened_only === 1,
          retentionListenedDays: show.retention_listened_days ?? null,
          rootFolder: show.root_folder,
          createdAt: show.created_at,
          extras: parseShowExtras(show.extras),
          feedAuthStored: Boolean(show.feed_auth),
          feedAuthUsername: storedAuth(show)?.username ?? null,
          conditional: { etag: show.feed_etag, lastModified: show.feed_last_modified },
        },
        source: sourceDto(await sourceFor(id)),
        episodes: page.episodes.map((episode) => ({
          ...episode,
          imageUrl: podcastArtworkUrl(db, episode.imageUrl),
        })),
        total: page.total,
        counts: page.counts,
        offset: page.offset,
        limit: page.limit,
        filter: q.filter,
        sort: q.sort,
      };
    }
  );

  /** Subscription settings: monitoring (pauses the source), retention window, root folder. */
  app.patch(
    "/podcasts/:id",
    {
      schema: {
        params: showParams,
        body: z.object({
          monitored: patchPodcastsByIdBodySchema,
          retentionKeepRecent: postPodcastsBodySchema,
          retentionMaxAgeDays: patchPodcastsByIdBodySchema_4c78,
          retentionListenedOnly: patchPodcastsByIdBodySchema,
          /** FE091: remove an episode this many days after it was listened to (null = off) */
          retentionListenedDays: z.number().int().min(1).max(3650).nullable().optional(),
          rootFolder: patchPodcastsByIdBodySchema_0407,
          /** null clears stored feed credentials; omitted keeps them */
          feedAuth: feedAuthBody,
          /** take revised enclosures automatically (monitor with upgrades) */
          upgrades: patchPodcastsByIdBodySchema,
        }),
        tags: ["podcasts"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as {
        monitored?: boolean;
        retentionKeepRecent?: number | null;
        retentionMaxAgeDays?: number | null;
        retentionListenedOnly?: boolean;
        retentionListenedDays?: number | null;
        rootFolder?: string | null;
        feedAuth?: FeedAuth | null;
        upgrades?: boolean;
      };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      await repo.updateShow(id, body);
      if (body.feedAuth !== undefined) await saveAuth(id, body.feedAuth);
      const src = await sourceFor(id);
      if (body.monitored != null && src) await runtime.monitor.setPaused(src.id, !body.monitored);
      if (body.upgrades !== undefined && src) {
        const policy = {
          ...(JSON.parse(src.policy) as Record<string, unknown>),
          upgrades: body.upgrades ? "on" : "off",
        };
        await db
          .updateTable("monitorable_sources")
          .set({ policy: JSON.stringify(policy), updated_at: new Date().toISOString() })
          .where("id", "=", src.id)
          .execute();
      }
      await repo.recomputeWanted(id);
      return { ok: true };
    }
  );

  /** Catch up on history through the SHARED backfill (newest N or everything). */
  app.post(
    "/podcasts/:id/backfill",
    {
      schema: { params: showParams, body: postPodcastsByIdBackfillBodySchema, tags: ["podcasts"] },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { newest, since } = req.body as { newest?: number; since?: string };
      const src = await sourceFor(id);
      if (!src)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_has_no_monitoring_source_23ac14a95d"),
          404
        );
      await runtime.monitor.requestBackfill(
        src.id,
        newest ? { kind: "newest", count: newest } : since ? { kind: "since", date: since } : { kind: "all" }
      );
      return { ok: true, sourceId: src.id };
    }
  );

  /** OM080: per backfill choice, how many episodes it would fetch and their declared size. */
  app.get(
    "/podcasts/:id/backfill-estimate",
    { schema: { params: showParams, tags: ["podcasts"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      if (!(await repo.getShow(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      return podcastBackfillEstimate(db, id);
    }
  );

  /** Re-read the feed now: refresh show metadata and the episode catalogue (no downloads). */
  app.post(
    "/podcasts/:id/refresh",
    { schema: { params: showParams, tags: ["podcasts"] } },
    async (req) => {
      authorizeAction(req, "JOB_CONTROL");
      const { id } = req.params as { id: string };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      const feed = await fetchFeed(show.feed_url, storedAuth(show));
      const moved = feed.permanentRedirect;
      const other = moved ? await repo.findShowByFeed(feed.finalUrl) : null;
      if (other && other !== id) throw new AppError(ErrorCode.CONFLICT,
        applicationMessage("apiMessage.already_subscribed_to_this_feed_2aa5dbec9a"), 409);
      await repo.updateShowMeta(id, feed.show);
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("podcast_shows")
          .set({
            feed_etag: feed.etag,
            feed_last_modified: feed.lastModified,
            ...(moved ? { feed_url: feed.finalUrl } : {}),
            ...(feed.clearAuth ? { feed_auth: null } : {}),
          })
          .where("identity_id", "=", id)
          .execute();
        if (moved)
          await trx
            .updateTable("monitorable_sources")
            .set({ locator: feed.finalUrl })
            .where("kind", "=", "podcast")
            .where("identity_ref", "=", id)
            .execute();
      });
      if (show.feed_auth && feed.clearAuth) await reportFeedAuthRequired(id);
      let upserted = 0;
      for (const ep of feed.episodes) {
        await repo.upsertEpisode(id, ep);
        upserted += 1;
      }
      const wanted = await repo.recomputeWanted(id);
      return { ok: true, episodesInFeed: upserted, wanted: wanted.length };
    }
  );

  /**
   * OM076 — point a subscription at a new feed URL after the old one broke. The new feed must
   * fetch and parse first (the same SafeHttp path as subscribe); only then do the show and its
   * monitoring source move, the stale error clears and the catalogue is re-read. Files stay put.
   */
  app.post(
    "/podcasts/:id/feed-url",
    {
      schema: {
        params: showParams,
        body: z.object({ feedUrl: postPodcastsPreviewBodySchema }),
        tags: ["podcasts"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      const split = splitFeedCredentials((req.body as { feedUrl: string }).feedUrl);
      // Existing credentials are scoped to the current origin, even for an explicit URL change.
      const auth = split.auth ?? (new URL(split.url).origin === new URL(show.feed_url).origin ? storedAuth(show) : null);
      const feed = await fetchFeed(split.url, auth);
      const feedUrl = feed.permanentRedirect ? feed.finalUrl : split.url;
      const other = await repo.findShowByFeed(feedUrl);
      if (other && other !== id)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.already_subscribed_to_this_feed_2aa5dbec9a"),
          409
        );
      const now = new Date().toISOString();
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("podcast_shows")
          .set({
            feed_url: feedUrl, feed_etag: feed.etag, feed_last_modified: feed.lastModified,
            feed_auth: auth && !feed.clearAuth ? sealColumn(JSON.stringify(auth), runtime.secretBox) : null,
          })
          .where("identity_id", "=", id)
          .execute();
        await trx
          .updateTable("monitorable_sources")
          .set({ locator: feedUrl, last_error: null, last_success_at: now, updated_at: now })
          .where("kind", "=", "podcast")
          .where("identity_ref", "=", id)
          .execute();
      });
      if ((auth && feed.clearAuth) || (show.feed_auth && !auth)) await reportFeedAuthRequired(id);
      await repo.updateShowMeta(id, feed.show);
      for (const ep of feed.episodes) await repo.upsertEpisode(id, ep);
      const wanted = await repo.recomputeWanted(id);
      return { ok: true, feedUrl, episodesInFeed: feed.episodes.length, wanted: wanted.length };
    }
  );

  /** Unsubscribe: removes the subscription and its monitoring source. Files are never deleted here. */
  app.delete(
    "/podcasts/:id",
    { schema: { params: showParams, tags: ["podcasts"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      const src = await sourceFor(id);
      if (src) await db.deleteFrom("monitorable_sources").where("id", "=", src.id).execute();
      const removed = await repo.deleteShow(id);
      return { ok: true, episodesRemoved: removed.episodes, filesKept: true };
    }
  );

  const episodeParams = requestSchema_70714b44c3;

  app.get(
    "/podcasts/:id/episodes/:episodeId",
    {
      schema: {
        params: episodeParams.extend({
          id: getPodcastsByIdEpisodesByEpisodeIdParamsSchema,
          episodeId: getPodcastsByIdEpisodesByEpisodeIdParamsSchema,
        }),
        tags: ["podcasts"],
      },
    },
    async (req) => {
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const bytes = (column: "show_identity_id" | "file_asset_id") => {
        const value = sql.ref(column);
        return isPostgresDb(db) ? sql`octet_length(${value})` : sql`length(cast(${value} as blob))`;
      };
      const episode = await db
        .selectFrom("podcast_episodes")
        .select([
          "identity_id",
          sql<
            string | null
          >`case when ${bytes("show_identity_id")} <= 800 and length(show_identity_id) between 1 and 200 then show_identity_id else null end`.as(
            "showIdentityId"
          ),
          sql<
            string | null
          >`case when ${bytes("file_asset_id")} <= 800 and length(file_asset_id) between 1 and 200 then file_asset_id else null end`.as(
            "fileAssetId"
          ),
          sql<number>`case when file_asset_id is null then 0 else 1 end`.as("attached"),
        ])
        .where("identity_id", "=", episodeId)
        .executeTakeFirst();
      if (!episode || episode.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      if (
        episode.attached &&
        (typeof episode.fileAssetId !== "string" || episode.fileAssetId.length > 200)
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.episode_attachment_identity_requires_review_e45f5dc9a2"),
          409
        );
      return {
        episode: {
          identityId: episode.identity_id,
          showIdentityId: episode.showIdentityId,
          fileAssetId: episode.fileAssetId,
        },
      };
    }
  );

  /** Queue one episode download through exclusions and the acquire gate (shared by download and revision replacement). */
  const queueEpisodeDownload = async (showId: string, episodeId: string, correlationId: string, deferWanted?: () => void) => {
    const resourceRef = `podcast-episode:${episodeId}`;
    const blocked = await acquisitionExclusions.find({ resourceRef });
    if (blocked) {
      return {
        queued: false,
        reason: `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`,
        jobId: null,
      };
    }
    const acq = await runtime.mutationGuard.authorize("podcast.download", "acquire");
    if (!acq.allowed) return { queued: false, reason: acq.reason, mode: acq.mode, jobId: null };
    await repo.setEpisodeMonitored(episodeId, true);
    if (deferWanted) deferWanted();
    else await repo.recomputeWanted(showId);
    const jobId = await runtime.engine.enqueue(
      "podcasts.download",
      { episodeId },
      { idempotencyKey: `podcast:${episodeId}`, correlationId, resourceRef }
    );
    return { queued: true, reason: null, jobId };
  };

  /**
   * OM079 — retry every failed episode of a show in one go after an outage. Each goes through the
   * same exclusion and acquire gate as a single retry, and the per-episode idempotency key keeps a
   * repeated click from queuing anything twice. Bounded to one page (200) per request.
   */
  app.post(
    "/podcasts/:id/episodes/retry-failed",
    { schema: { params: showParams, tags: ["podcasts"] } },
    async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id } = req.params as { id: string };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      const failed = await repo.listEpisodesPage(id, { filter: "failed", sort: "newest", limit: 200 });
      let queued = 0;
      let notQueued = 0;
      let reason: string | null = null;
      let wantedDirty = false;
      try {
        for (const episode of failed.episodes) {
          if (!episode.enclosureUrl || episode.fileAssetId) {
            notQueued += 1;
            continue;
          }
          const outcome = await queueEpisodeDownload(id, episode.identityId, req.id, () => { wantedDirty = true; });
          if (outcome.queued) queued += 1;
          else {
            notQueued += 1;
            reason ??= outcome.reason;
          }
        }
      } finally {
        // One show-wide recompute, also if enqueue fails after monitoring changed. Fully denied
        // batches never mutate Wanted merely because a retry was requested under Observe.
        if (wantedDirty) await repo.recomputeWanted(id);
      }
      return { requested: failed.episodes.length, failedTotal: failed.total, queued, notQueued, reason };
    }
  );

  /** Download (or retry) one episode now — a durable job; suppressed modes answer with the reason. */
  app.post(
    "/podcasts/:id/episodes/:episodeId/download",
    { schema: { params: episodeParams, tags: ["podcasts"] } },
    async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      if (!ep.enclosureUrl)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.this_episode_has_no_audio_fa1907aba5"),
          400
        );
      if (ep.fileAssetId) return { queued: false, reason: "already downloaded", jobId: null };
      return queueEpisodeDownload(id, episodeId, req.id);
    }
  );

  /**
   * Publish one downloaded episode to an Audiobookshelf podcast library now (audit 2026-12-24,
   * finding 6), as `/audiobooks/:id/publish` does for an audiobook. New episodes are published
   * automatically after import; this is the manual path, e.g. after adding the integration.
   */
  app.post(
    "/podcasts/:id/episodes/:episodeId/publish",
    {
      schema: {
        params: episodeParams,
        body: postPodcastsByIdEpisodesByEpisodeIdPublishBodySchema,
        tags: ["podcasts"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const { integrationId } = req.body as { integrationId: string };
      const integration = await db
        .selectFrom("integrations")
        .select(["kind", "enabled"])
        .where("id", "=", integrationId)
        .executeTakeFirst();
      if (!integration || integration.kind !== "audiobookshelf" || Number(integration.enabled) !== 1)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.choose_an_enabled_audiobookshelf_integration_8c45f55f4b"),
          400
        );
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      const asset = ep.fileAssetId
        ? await db
            .selectFrom("file_assets")
            .select("path")
            .where("id", "=", ep.fileAssetId)
            .where("missing_since", "is", null)
            .executeTakeFirst()
        : undefined;
      if (!asset)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.representation_has_no_placed_file_a3b1685339"),
          400
        );
      const folder = path.dirname(asset.path);
      const jobId = await runtime.engine.enqueue(
        "podcasts.publish",
        { episodeId, integrationId, folder },
        {
          idempotencyKey: `podcast-publish:${episodeId}:${integrationId}:${ep.fileAssetId}`,
          resourceRef: `podcast-episode:${episodeId}`,
          correlationId: req.id,
        }
      );
      reply.code(202);
      return { queued: true, folder, jobId };
    }
  );

  // Optional speech-to-text (TODO 297): the owner names a Whisper-compatible service; nothing is
  // sent anywhere until then, and transcripts live in the database (no file beside the media).
  app.get("/transcription/settings", { schema: { tags: ["podcasts"] } }, async (req) => {
    requireAdmin(req);
    return readTranscriptionSettings(db);
  });
  app.put(
    "/transcription/settings",
    { schema: { body: putTranscriptionSettingsBodySchema, tags: ["podcasts"] } },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { endpoint: string | null; model: string };
      await writeTranscriptionSettings(db, body);
      return readTranscriptionSettings(db);
    }
  );
  app.post(
    "/podcasts/:id/episodes/:episodeId/transcribe",
    { schema: { params: episodeParams, tags: ["podcasts"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      if (!ep.fileAssetId)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.download_the_episode_before_transcribing_41d788f131"),
          400
        );
      if (!(await readTranscriptionSettings(db)).endpoint)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.no_transcription_service_is_configured_3af82a6b54"),
          400
        );
      const jobId = await runtime.engine.enqueue(
        "podcasts.transcribe",
        { episodeId },
        {
          idempotencyKey: `transcribe:${episodeId}:${ep.fileAssetId}`,
          correlationId: req.id,
          resourceRef: `podcast-episode:${episodeId}`,
        }
      );
      reply.code(202);
      return { queued: true, jobId };
    }
  );
  app.get(
    "/podcasts/:id/episodes/:episodeId/transcript",
    { schema: { params: episodeParams, tags: ["podcasts"] } },
    async (req) => {
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      const row = await db
        .selectFrom("media_transcripts")
        .selectAll()
        .where("resource_ref", "=", `podcast-episode:${episodeId}`)
        .executeTakeFirst();
      return row
        ? {
            transcript: {
              format: row.format,
              content: row.content,
              service: row.service,
              model: row.model,
              createdAt: row.created_at,
              current: row.file_asset_id === ep.fileAssetId,
            },
          }
        : { transcript: null };
    }
  );
  // OM088: the chapters / transcript the feed itself publishes for this episode, read on demand
  // through the same SafeHttpClient as the feed (bounded, no credentials, nothing stored).
  app.get(
    "/podcasts/:id/episodes/:episodeId/feed-extras/:kind",
    { schema: { tags: ["podcasts"] } },
    async (req) => {
      const { id, episodeId, kind } = req.params as { id: string; episodeId: string; kind: string };
      if (kind !== "chapters" && kind !== "transcript")
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.episode_not_found_dcb9505c71"), 404);
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.episode_not_found_dcb9505c71"), 404);
      const url = kind === "chapters" ? ep.chaptersUrl : ep.transcriptUrl;
      if (!url || !/^https?:\/\//i.test(url)) return { kind, status: "none" as const };
      let res;
      try {
        res = await http.request(url, {
          method: "GET",
          headers: { accept: kind === "chapters" ? "application/json+chapters, application/json" : "text/vtt, application/x-subrip, application/json, text/html, text/plain" },
          timeoutMs: 15_000,
          maxResponseBytes: FEED_EXTRAS_MAX_BYTES,
        });
      } catch {
        return { kind, status: "unavailable" as const };
      }
      if (res.statusCode < 200 || res.statusCode >= 300) return { kind, status: "unavailable" as const };
      if (kind === "chapters") {
        const chapters = parseFeedChapters(res.text());
        return chapters ? { kind, status: "ok" as const, chapters } : { kind, status: "unreadable" as const };
      }
      const header = res.headers["content-type"];
      const format = transcriptKind(Array.isArray(header) ? header[0] : header, res.url || url);
      const text = format ? transcriptText(res.text(), format) : null;
      return text ? { kind, status: "ok" as const, text } : { kind, status: "unreadable" as const };
    }
  );

  /** Skip (or un-skip) one episode: skipped episodes are never wanted or downloaded automatically. */
  app.post(
    "/podcasts/:id/episodes/:episodeId/skip",
    {
      schema: {
        params: episodeParams,
        body: postPodcastsByIdEpisodesByEpisodeIdSkipBodySchema,
        tags: ["podcasts"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const { skip } = req.body as { skip: boolean };
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      await repo.setEpisodeMonitored(episodeId, !skip);
      await repo.recomputeWanted(id);
      return { ok: true, monitored: !skip };
    }
  );

  /** Favorite (never removed by retention) and listened state for one episode. */
  for (const [flag, field] of [
    ["favorite", "favorite"],
    ["listened", "listened"],
  ] as const) {
    app.post(
      `/podcasts/:id/episodes/:episodeId/${flag}`,
      {
        schema: {
          params: episodeParams,
          body: z.object({ [field]: requestSchema_3ac039cd62 }).strict(),
          tags: ["podcasts"],
        },
      },
      async (req) => {
        requireAdmin(req);
        const { id, episodeId } = req.params as { id: string; episodeId: string };
        const value = (req.body as Record<string, boolean>)[field]!;
        const ep = await repo.getEpisode(episodeId);
        if (!ep || ep.showIdentityId !== id)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
            404
          );
        if (flag === "favorite") await repo.setEpisodeFavorite(episodeId, value);
        else await repo.setEpisodeListened(episodeId, value);
        return { ok: true, [field]: value };
      }
    );
  }

  /** Keep the downloaded version of a revised episode (dismisses the revision; touches no file). */
  app.post(
    "/podcasts/:id/episodes/:episodeId/revision/dismiss",
    { schema: { params: episodeParams, tags: ["podcasts"] } },
    async (req) => {
      requireAdmin(req);
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      await repo.dismissEpisodeRevision(episodeId);
      return { ok: true };
    }
  );

  /** Read-only: which downloaded episodes the current retention rules would remove, and why. */
  app.get(
    "/podcasts/:id/retention-preview",
    {
      schema: {
        params: showParams,
        // OM077: preview an unsaved "keep recent" value before it is saved ("none" = no limit).
        querystring: z
          .object({
            keepRecent: z
              .union([z.literal("none"), z.string().regex(/^[0-9]{1,5}$/).transform(Number).pipe(z.number().int().min(1))])
              .optional(),
          })
          .strict(),
        tags: ["podcasts"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { keepRecent: hypothetical } = req.query as { keepRecent?: number | "none" };
      const show = await repo.getShow(id);
      if (!show)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.show_not_found_1e865decb8"),
          404
        );
      const eff = await runtime.policy.effectiveFor({ domain: "podcast", entityId: id });
      const override =
        typeof eff.fields.retentionKeepRecent === "number" ? eff.fields.retentionKeepRecent : null;
      const read = await readRetentionInputs(db, id, override);
      const { episodes } = read;
      const rules =
        hypothetical === undefined
          ? read.rules
          : { ...read.rules, keepRecent: hypothetical === "none" ? null : hypothetical };
      const candidates = selectRetentionCandidates(episodes, rules);
      const sizes = candidates.map((episode) => episode.file.sizeBytes);
      return {
        rules,
        // null when any candidate's size is unknown, so the total never understates what goes
        candidateBytes: sizes.every((size): size is number => typeof size === "number")
          ? sizes.reduce((sum, size) => sum + size, 0)
          : null,
        downloaded: episodes.length,
        favoritesProtected: episodes.filter((episode) => episode.favorite).length,
        candidates: candidates.slice(0, 200).map((episode) => ({
          episodeIdentityId: episode.episodeIdentityId,
          title: episode.title,
          publishedAt: episode.publishedAt,
          listened: episode.listenedAt !== null,
          reasons: episode.reasons,
        })),
        candidateCount: candidates.length,
      };
    }
  );

  /** Recycle one episode's file (reversible through the recycle bin) — a destructive op, guard-gated. */
  app.delete(
    "/podcasts/:id/episodes/:episodeId/file",
    {
      schema: {
        params: episodeParams,
        body: deletePodcastsByIdEpisodesByEpisodeIdFileBodySchema,
        tags: ["podcasts"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const ep = await repo.getEpisode(episodeId);
      if (!ep || ep.showIdentityId !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      const { expectedFileAssetId, replaceWithRevision } = (req.body ?? {}) as {
        expectedFileAssetId?: string;
        replaceWithRevision?: boolean;
      };
      if (replaceWithRevision && !ep.revision)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.the_feed_has_no_revised_ecb020ebfe"),
          409
        );
      if (expectedFileAssetId !== undefined && ep.fileAssetId !== expectedFileAssetId)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.reviewed_episode_attachment_changed_review_c0d029484e"),
          409
        );
      if (!ep.fileAssetId) return { removed: false, reason: "no file" };
      const file = await db
        .selectFrom("file_assets")
        .select(["id", "path"])
        .where("id", "=", ep.fileAssetId)
        .executeTakeFirst();
      if (!file) return { removed: false, reason: "file asset missing" };
      const result = await runtime.commands.deletePodcastEpisodeFile(
        episodeId,
        {
          file,
          showId: id,
          title: ep.title,
          createdBy: actor.id,
          ...(replaceWithRevision ? { reason: "revision_replaced" as const } : {}),
        },
        req.id
      );
      if (result.status === "reconciliation_required") {
        throw new AppError(
          ErrorCode.CONFLICT,
          result.reason ?? "episode file deletion needs review",
          409
        );
      }
      if (result.status === "plan_only") {
        return {
          removed: false,
          reason: result.reason,
          planId: result.planId ?? null,
        };
      }
      // A revision replacement downloads the revised enclosure right away (same gates as Download).
      const download = replaceWithRevision
        ? await queueEpisodeDownload(id, episodeId, req.id)
        : null;
      return {
        removed: true,
        reason: null,
        recycled: result.filesRecycled > 0 ? file.path : null,
        sharedPreserved: result.sharedPreserved ?? [],
        tombstoneId: result.tombstoneId ?? null,
        ...(download ? { download } : {}),
      };
    }
  );

  app.get(
    "/podcasts/:id/wanted",
    { schema: { params: showParams, tags: ["podcasts"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      return { wanted: await repo.listWanted(id) };
    }
  );
}
