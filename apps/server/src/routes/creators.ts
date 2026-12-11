import { PREVIEW_ITEM_LIMIT, creatorPreviewLocator, measuredCreatorBytesPerSecond, monthlyEstimate } from "../services/creatorAddPreview.js";
import { creatorRecentQuerySchema, creatorRecentResponseSchema } from "@mediarr/contracts/requests/creator-recent";
import { currentCreatorReadScope, readCreatorRecentFeed } from "../services/creatorRecentFeed.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { CreatorPolicyFacts, MediaDetailResponse } from "@mediarr/contracts/list-responses";
import type { filterSchema } from "@mediarr/contracts/requests/creators";
import {
  policySchema,
  putCreatorsExtractorUpdatesSettingsBodySchema,
  getCreatorsSourcesByIdItemsQuerySchema,
  postCreatorMediaBodySchema,
  postCreatorsSubscribeBodySchema,
  postCreatorMediaByIdAcquireBodySchema,
  getCreatorsSourcesByIdItemsParamsSchema,
} from "@mediarr/contracts/requests/creators";
import {
  CreatorRepository,
  GENERIC_SITE_NAMES,
  resolveGenericMediaUrl,
  resolveGenericSourceUrl,
  resolveYouTubeUrl,
  YTDLP_STALE_AFTER_DAYS,
  ytdlpReleaseAgeDays,
  type CreatorSourcePolicy,
} from "@mediarr/creator";
import type { Db, MonitoringMode } from "@mediarr/database";
import { isPostgresDb, nowIso, sql } from "@mediarr/database";
import { TombstoneService } from "@mediarr/metadata";
import type { BackfillMode, MonitorFilter } from "@mediarr/monitoring";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  DIRECT_PROVIDER,
  isPublicMediaTarget,
  resolveDirectMediaUrl,
} from "../services/directMediaExtractor.js";
import { libraryDiskSizes } from "../services/library-disk-size.js";
import type { Runtime } from "../services/runtime.js";
import { YTDLP_AUTO_UPDATE_SETTING } from "../services/ytdlpUpdate.js";

/**
 * Creator / web-media (YouTube) API (M28). A thin surface over the SHARED foundations: subscribing
 * resolves a channel/playlist/handle to a stable provider identity and registers a MonitorableSource
 * — the ONE monitor.tick then discovers media and the durable creator.acquire job runs the shared
 * journaled pipeline. There is NO YouTube-specific dashboard or scheduler; this reuses the same
 * monitoring, identity, policy, representation and review primitives as podcasts and comics.
 */

// creator future mode → the shared engine's monitoring mode (initial-history is a separate policy)
const FUTURE_MODE_TO_MONITOR: Record<string, MonitoringMode> = {
  discover: "discover_only",
  review: "review",
  auto: "auto_future",
  "auto-filtered": "future_filtered",
  paused: "paused",
};

function historyRequest(
  history: CreatorSourcePolicy["initialHistory"],
  filter: MonitorFilter
): BackfillMode {
  const mode = history.kind === "review" ? "review" : "auto_future";
  if (history.kind === "future-only") return { kind: "none" };
  if (history.kind === "newest") return { kind: "newest", count: history.count!, mode, filter };
  // Playlists can be manually ordered; inspect every page rather than stop at the first older item.
  if (history.kind === "since")
    return {
      kind: "all",
      mode,
      filter: {
        ...filter,
        requireKnownMetadata: true,
        sinceDate:
          filter.sinceDate && filter.sinceDate > history.sinceDate!
            ? filter.sinceDate
            : history.sinceDate!,
      },
    };
  return { kind: "all", mode, filter };
}

function normalizedFilter(input: z.infer<typeof filterSchema>): MonitorFilter {
  return {
    ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
    requireKnownMetadata: true,
  } as MonitorFilter;
}

// All three read surfaces join the current canonical asset with this fixed alias.
function currentMediaSizeSql() {
  return sql<number | null>`case
    when disk_file.id is null or disk_file.missing_since is not null then 0
    when disk_file.size_bytes is null or disk_file.size_bytes < 0
      or disk_file.size_bytes > ${Number.MAX_SAFE_INTEGER}
      or disk_file.size_bytes <> cast(disk_file.size_bytes as bigint) then null
    else disk_file.size_bytes end`;
}

export function registerCreatorRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const repo = new CreatorRepository(db);

  app.get("/creators/extractor", { schema: { tags: ["creators"] } }, async () => {
    const capabilities = await runtime.creatorExtractor.capabilities();
    const ageDays = ytdlpReleaseAgeDays(capabilities.version);
    return {
      ...capabilities,
      // Diagnostics (master TODO 317): an old release is the usual cause of extraction failures.
      releaseAgeDays: ageDays,
      stale: ageDays !== null && ageDays > YTDLP_STALE_AFTER_DAYS,
      staleAfterDays: YTDLP_STALE_AFTER_DAYS,
      checkedAt: nowIso(),
    };
  });
  // yt-dlp version strategy (TODO 317): weekly verified update into appdata, bundled fallback.
  app.get("/creators/extractor/updates", { schema: { tags: ["creators"] } }, async (req) => {
    requireAdmin(req);
    const updates = runtime.ytdlpUpdates;
    const [state, active, bundledVersion, autoUpdate, decision] = await Promise.all([
      updates.state(),
      updates.resolve(),
      updates.bundledVersion(),
      updates.autoUpdateEnabled(),
      runtime.mutationGuard.authorize("creator.ytdlp-update", "mutate"),
    ]);
    return {
      autoUpdate,
      bundledVersion,
      activeVersion: active.version,
      activeSource: active.source,
      installed: state.installed,
      previous: state.previous,
      latestSeen: state.latestSeen,
      lastCheckAt: state.lastCheckAt,
      lastResult: state.lastResult,
      lastError: state.lastError,
      // Observe/deny-all blocks the install job; say so instead of silently not updating.
      blocked: decision.allowed ? null : decision.reason,
    };
  });
  app.post("/creators/extractor/updates/run", { schema: { tags: ["creators"] } }, async (req) => {
    requireAdmin(req);
    const decision = await runtime.mutationGuard.authorize("creator.ytdlp-update", "mutate");
    if (!decision.allowed)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.yt_dlp_update_is_blocked_a82b87ff56", {
          apiValue0: `${decision.reason}`,
        }),
        503
      );
    const jobId = await runtime.engine.enqueue(
      "creator.ytdlp-update",
      { manual: true },
      { idempotencyKey: "creator-ytdlp-update-manual" }
    );
    return { queued: true, jobId };
  });
  app.put(
    "/creators/extractor/updates/settings",
    {
      schema: { body: putCreatorsExtractorUpdatesSettingsBodySchema, tags: ["creators"] },
    },
    async (req) => {
      requireAdmin(req);
      const { autoUpdate } = req.body as { autoUpdate: boolean };
      const value = autoUpdate ? "1" : "0";
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "creator.ytdlp-settings")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
            503
          );
        await trx
          .insertInto("app_settings")
          .values({ key: YTDLP_AUTO_UPDATE_SETTING, value, updated_at: nowIso() })
          .onConflict((conflict) =>
            conflict.column("key").doUpdateSet({ value, updated_at: nowIso() })
          )
          .execute();
      });
      return { autoUpdate };
    }
  );
  app.get("/creators/sources", { schema: { tags: ["creators"] } }, async () => ({
    sources: (
      await db
        .selectFrom("monitorable_sources")
        .selectAll()
        .where("provider", "=", "creator-extractor")
        .orderBy("created_at", "desc")
        .execute()
    ).map((source) => ({
      id: source.id,
      label: source.label,
      locator: source.locator,
      paused: source.paused === 1,
      policy: JSON.parse(source.policy) as CreatorSourcePolicy,
      filter: JSON.parse(source.filter) as MonitorFilter,
      lastCheckAt: source.last_check_at,
      nextCheckAt: source.next_check_at,
      lastError: source.last_error,
      backfill: source.backfill_state ? (JSON.parse(source.backfill_state) as unknown) : null,
    })),
  }));
  app.get(
    "/creators/sources/:id/items",
    {
      schema: {
        params: getCreatorsSourcesByIdItemsParamsSchema,
        querystring: getCreatorsSourcesByIdItemsQuerySchema,
        tags: ["creators"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { state, offset, sort } = req.query as {
        state?: "review" | "skipped" | "discovered";
        offset: number;
        sort: "newest" | "size-asc" | "size-desc";
      };
      const source = await db
        .selectFrom("monitorable_sources")
        .select("id")
        .where("id", "=", id)
        .where("provider", "=", "creator-extractor")
        .executeTakeFirst();
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.creator_subscription_not_found_b5b346fe71"),
          404
        );
      let query = db.selectFrom("discovered_items as item").where("item.source_id", "=", id);
      if (state) query = query.where("item.state", "=", state);
      const count = await query
        .select((eb) => eb.fn.countAll().as("total"))
        .executeTakeFirstOrThrow();
      let page = query
        .leftJoin("creator_media as media", (join) =>
          join
            .onRef("media.provider_media_id", "=", "item.external_id")
            .on("media.provider", "=", "youtube")
        )
        .leftJoin("file_assets as disk_file", "disk_file.id", "media.file_asset_id")
        .select([
          "item.id",
          "item.title",
          "item.state",
          "item.reason",
          "media.identity_id as mediaId",
          currentMediaSizeSql().as("sizeBytes"),
        ]);
      if (sort === "newest") page = page.orderBy("item.discovered_at", "desc");
      else
        page = page
          .orderBy(sql`case when ${currentMediaSizeSql()} is null then 1 else 0 end`)
          .orderBy(currentMediaSizeSql(), sort === "size-asc" ? "asc" : "desc");
      const rows = await page.orderBy("item.id").offset(offset).limit(100).execute();
      return { items: rows, total: Number(count.total), offset };
    }
  );
  app.patch(
    "/creators/sources/:id",
    {
      schema: {
        params: getCreatorsSourcesByIdItemsParamsSchema,
        body: policySchema,
        tags: ["creators"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const source = await db
        .selectFrom("monitorable_sources")
        .selectAll()
        .where("id", "=", id)
        .where("provider", "=", "creator-extractor")
        .executeTakeFirst();
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.creator_subscription_not_found_b5b346fe71"),
          404
        );
      const body = req.body as z.infer<typeof policySchema>;
      const filter = normalizedFilter(body.filter);
      const policy = {
        ...(JSON.parse(source.policy) as CreatorSourcePolicy),
        futureMode: body.futureMode,
        initialHistory: body.initialHistory,
        filter,
        representationProfileId: body.representation,
        upgrades: body.upgrades,
        ...(body.retention ? { retention: body.retention } : {}),
        ...(body.liveArchival ? { liveArchival: body.liveArchival } : {}),
        ...(body.extras ? { extras: body.extras } : {}),
      };
      await db
        .updateTable("monitorable_sources")
        .set({
          policy: JSON.stringify(policy),
          filter: JSON.stringify(filter),
          mode: FUTURE_MODE_TO_MONITOR[body.futureMode]!,
          paused: body.futureMode === "paused" ? 1 : 0,
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .execute();
      return { ok: true };
    }
  );
  app.post(
    "/creators/sources/:id/backfill",
    { schema: { params: getCreatorsSourcesByIdItemsParamsSchema, tags: ["creators"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const source = await db
        .selectFrom("monitorable_sources")
        .selectAll()
        .where("id", "=", id)
        .where("provider", "=", "creator-extractor")
        .executeTakeFirst();
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.creator_subscription_not_found_b5b346fe71"),
          404
        );
      const policy = JSON.parse(source.policy) as CreatorSourcePolicy;
      if (source.paused === 1 || policy.initialHistory.kind === "future-only")
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.choose_a_history_policy_and_be84cd3665"),
          400
        );
      await runtime.monitor.requestBackfill(
        id,
        historyRequest(policy.initialHistory, JSON.parse(source.filter) as MonitorFilter)
      );
      await runtime.engine.enqueue(
        "monitor.backfill",
        {},
        { idempotencyKey: `creator-backfill:${id}` }
      );
      return { queued: true };
    }
  );

  app.get("/creators/recent", { schema: { querystring: creatorRecentQuerySchema, response: { 200: creatorRecentResponseSchema }, tags: ["creators"] } }, async (req, reply) => {
    const controller = new AbortController();
    const abort = () => controller.abort(new Error("Recent creator read disconnected"));
    const disconnected = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", disconnected);
    if (req.raw.aborted || reply.raw.destroyed) abort();
    try { return await readCreatorRecentFeed(db, req.query, () => currentCreatorReadScope(req, db), undefined, controller.signal); }
    finally { req.raw.off("aborted", abort); reply.raw.off("close", disconnected); }
  });

  app.get("/creators", { schema: { tags: ["creators"] } }, async () => {
    const creators = await db.selectFrom("creators").selectAll().orderBy("name").execute();
    const sizes = await libraryDiskSizes(
      db,
      "creator",
      creators.map((c) => c.identity_id)
    );
    return {
      creators: creators.map((c) => ({ ...c, sizeBytes: sizes.get(c.identity_id) ?? null, posterUrl: c.image_url || sizes.has(c.identity_id) ? `/api/v1/artwork/poster/${c.identity_id}` : null })),
    };
  });

  /**
   * Subscribe to a channel/playlist/handle. The URL is resolved to a stable-identity source type;
   * a handle/vanity URL is stored as the locator and resolved to a channel id during discovery
   * (the handle is an alias, never the canonical identity). initialHistory is INDEPENDENT of the
   * future monitoring mode — "subscribe" never means "download the entire channel".
   */
  // OM118: preview a channel before subscribing: latest videos plus a measured space estimate.
  // Read-only: one flat listing through the configured extractor, no rows written.
  app.get("/creators/preview", { schema: { tags: ["creators"] } }, async (req) => {
    requireAdmin(req);
    const raw = (req.query as { url?: unknown }).url;
    const url = typeof raw === "string" && raw.length <= 2048 ? raw : "";
    const locator = url.trim() ? creatorPreviewLocator(url) : null;
    if (!locator) return { status: "invalid" as const, items: [], estimate: null };
    let listed;
    try {
      listed = await runtime.creatorExtractor.listSource(locator, { limit: PREVIEW_ITEM_LIMIT });
    } catch {
      return { status: "unavailable" as const, items: [], estimate: null };
    }
    const items = listed.slice(0, PREVIEW_ITEM_LIMIT).map((item) => ({
      title: item.title,
      publishedAt: item.publishedAt,
      durationSeconds: item.durationSeconds,
    }));
    const rate = await measuredCreatorBytesPerSecond(db);
    return { status: "ok" as const, items, estimate: monthlyEstimate(items, rate, Date.now()) };
  });

  app.post(
    "/creators/subscribe",
    {
      schema: {
        body: policySchema.and(postCreatorsSubscribeBodySchema),
        tags: ["creators"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof policySchema> & {
        url: string;
        contentKinds?: CreatorSourcePolicy["contentKinds"];
      };
      const filter = normalizedFilter(body.filter);
      const resolved = resolveYouTubeUrl(body.url);
      // A channel/playlist on one of the generic sites (TODO 306) runs through the same monitor.
      const genericSource = resolved.type === "unknown" ? resolveGenericSourceUrl(body.url) : null;
      if (genericSource) {
        const existingGeneric = await db
          .selectFrom("monitorable_sources")
          .select("id")
          .where("provider", "=", "creator-extractor")
          .where("locator", "=", genericSource.locator)
          .executeTakeFirst();
        if (existingGeneric)
          return {
            sourceId: existingGeneric.id,
            sourceType: "generic",
            kind: "creator",
            provider: genericSource.provider,
            existed: true,
          };
        const genericPolicy: CreatorSourcePolicy & { mediaProvider: string } = {
          futureMode: body.futureMode as CreatorSourcePolicy["futureMode"],
          initialHistory: body.initialHistory,
          filter,
          ...(body.contentKinds ? { contentKinds: body.contentKinds } : {}),
          representationProfileId: body.representation,
          policyVersion: "v1",
          upgrades: body.upgrades,
          ...(body.retention ? { retention: body.retention } : {}),
          ...(body.liveArchival ? { liveArchival: body.liveArchival } : {}),
          mediaProvider: genericSource.provider,
        };
        const genericId = await runtime.monitor.createSource({
          kind: "creator",
          provider: "creator-extractor",
          locator: genericSource.locator,
          label: genericSource.label,
          mode: FUTURE_MODE_TO_MONITOR[body.futureMode] ?? "review",
          policy: genericPolicy as unknown as Record<string, unknown>,
          filter,
          startAtNow: true,
          pollIntervalSeconds: 3600,
        });
        if (body.initialHistory.kind !== "future-only") {
          await runtime.monitor.requestBackfill(
            genericId,
            historyRequest(body.initialHistory, filter)
          );
          await runtime.engine.enqueue(
            "monitor.backfill",
            {},
            { idempotencyKey: `creator-backfill:${genericId}` }
          );
        }
        reply.code(201);
        return {
          sourceId: genericId,
          sourceType: "generic",
          kind: "creator",
          provider: genericSource.provider,
        };
      }
      if (resolved.type === "unknown" || resolved.type === "video") {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.url_must_be_a_youtube_20d613aedf", {
            apiValue0: `${GENERIC_SITE_NAMES.filter((name) => name !== "Internet Archive").join(", ")}`,
          }),
          400
        );
      }
      const kind = resolved.type === "playlist" ? "youtube-playlist" : "youtube-channel";
      const label = resolved.channelId ?? resolved.playlistId ?? resolved.handle ?? body.url;
      const locator = resolved.channelId
        ? `https://www.youtube.com/channel/${encodeURIComponent(resolved.channelId)}`
        : resolved.playlistId
          ? `https://www.youtube.com/playlist?list=${encodeURIComponent(resolved.playlistId)}`
          : resolved.handle?.startsWith("@")
            ? `https://www.youtube.com/${resolved.handle}`
            : body.url.trim();
      const existing = await db
        .selectFrom("monitorable_sources")
        .select("id")
        .where("provider", "=", "creator-extractor")
        .where("locator", "=", locator)
        .executeTakeFirst();
      if (existing)
        return { sourceId: existing.id, sourceType: resolved.type, kind, resolved, existed: true };
      const policy: CreatorSourcePolicy = {
        futureMode: body.futureMode as CreatorSourcePolicy["futureMode"],
        initialHistory: body.initialHistory,
        filter,
        ...(body.contentKinds ? { contentKinds: body.contentKinds } : {}),
        representationProfileId: body.representation,
        policyVersion: "v1",
        upgrades: body.upgrades,
        ...(body.retention ? { retention: body.retention } : {}),
        ...(body.liveArchival ? { liveArchival: body.liveArchival } : {}),
      };
      const sourceId = await runtime.monitor.createSource({
        kind,
        provider: "creator-extractor",
        locator,
        label,
        mode: FUTURE_MODE_TO_MONITOR[body.futureMode] ?? "review",
        policy: policy as unknown as Record<string, unknown>,
        filter,
        // future-only initial history starts the cursor at now; a history backfill is requested
        // separately via the SHARED backfill primitive (never an implicit whole-channel download).
        startAtNow: true,
        pollIntervalSeconds: 3600,
      });
      if (body.initialHistory.kind !== "future-only") {
        await runtime.monitor.requestBackfill(
          sourceId,
          historyRequest(body.initialHistory, filter)
        );
        await runtime.engine.enqueue(
          "monitor.backfill",
          {},
          { idempotencyKey: `creator-backfill:${sourceId}` }
        );
      }
      reply.code(201);
      return { sourceId, sourceType: resolved.type, kind, resolved };
    }
  );

  /**
   * Generic yt-dlp path (master TODO 305/306) for allow-listed sites: the probe is REQUIRED (it is
   * the only source of a stable provider id), the site family is the provider identity, and the
   * shared journaled acquisition takes over.
   */
  async function acquireGenericMedia(
    generic: { provider: string; kind: "video" | "audio"; url: string },
    representation: string,
    reply: { code: (status: number) => unknown }
  ) {
    let meta: Awaited<ReturnType<typeof runtime.creatorExtractor.probe>>;
    const extractor =
      generic.provider === DIRECT_PROVIDER
        ? runtime.directMediaExtractor
        : runtime.creatorExtractor;
    try {
      meta = await extractor.probe(generic.url);
    } catch {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.the_extractor_could_not_read_e2ee01f729"),
        400
      );
    }
    const creatorId = meta.channelId
      ? await repo.findOrCreateCreator({
          provider: generic.provider,
          providerChannelId: meta.channelId,
          name: meta.channelName ?? "Creator",
        })
      : null;
    const { id: mediaId, created } = await repo.upsertMedia({
      provider: generic.provider,
      providerMediaId: meta.providerMediaId,
      creatorIdentityId: creatorId,
      title: meta.title,
      url: generic.url,
      contentKind: generic.kind === "audio" ? "audio" : meta.contentKind,
      ...(meta.publishedAt ? { publishedAt: meta.publishedAt } : {}),
      ...(meta.durationSeconds != null ? { durationSeconds: meta.durationSeconds } : {}),
    });
    await repo.addMembership(
      mediaId,
      `manual:${generic.provider}:${meta.providerMediaId}`,
      "manual"
    );
    await repo.setWanted(mediaId, true);
    await runtime.engine.enqueue(
      "creator.acquire",
      { mediaId, representation },
      { idempotencyKey: `creator:${mediaId}` }
    );
    reply.code(202);
    return { mediaId, created, queued: true, probed: true, provider: generic.provider };
  }

  /**
   * Ingest an INDIVIDUAL video by URL (acceptance journey: "individual video"). Probes the item for a
   * stable identity + metadata (best-effort — a probe failure is classified, not fatal), creates the
   * ONE canonical media identity, then enqueues the shared acquisition. No channel subscription.
   */
  app.post(
    "/creator-media",
    {
      schema: {
        body: postCreatorMediaBodySchema,
        tags: ["creators"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { url, representation } = req.body as { url: string; representation: string };
      const resolved = resolveYouTubeUrl(url);
      const generic = resolved.type === "unknown" ? resolveGenericMediaUrl(url) : null;
      if (generic) return acquireGenericMedia(generic, representation, reply);
      // A plain link to one media file: fetched through the guarded HTTP client (TODO 97/307).
      const direct = resolved.type === "unknown" ? resolveDirectMediaUrl(url) : null;
      if (direct && !isPublicMediaTarget(direct.url))
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.direct_media_links_must_point_a9a201fb19"),
          400
        );
      if (direct)
        return acquireGenericMedia(
          { provider: DIRECT_PROVIDER, kind: direct.kind, url: direct.url },
          representation,
          reply
        );
      if (resolved.type !== "video" || !resolved.videoId) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.url_must_be_a_single_159adde5c4", {
            apiValue0: `${GENERIC_SITE_NAMES.join(", ")}`,
          }),
          400
        );
      }
      let meta: Awaited<ReturnType<typeof runtime.creatorExtractor.probe>> | null = null;
      try {
        meta = await runtime.creatorExtractor.probe(url);
      } catch {
        meta = null; // best-effort — acquisition download will still fetch metadata; identity is the video id
      }
      const creatorId = meta?.channelId
        ? await repo.findOrCreateCreator({
            providerChannelId: meta.channelId,
            name: meta.channelName ?? "Creator",
          })
        : null;
      const { id: mediaId, created } = await repo.upsertMedia({
        providerMediaId: resolved.videoId,
        creatorIdentityId: creatorId,
        title: meta?.title ?? resolved.videoId,
        url,
        contentKind: meta?.contentKind ?? "unknown",
        ...(meta?.publishedAt ? { publishedAt: meta.publishedAt } : {}),
        ...(meta?.durationSeconds != null ? { durationSeconds: meta.durationSeconds } : {}),
      });
      await repo.addMembership(mediaId, `manual:${resolved.videoId}`, "manual");
      await repo.setWanted(mediaId, true);
      await runtime.engine.enqueue(
        "creator.acquire",
        { mediaId, representation },
        { idempotencyKey: `creator:${mediaId}` }
      );
      reply.code(202);
      return { mediaId, created, queued: true, probed: meta != null };
    }
  );

  app.get(
    "/creators/:id",
    { schema: { params: getCreatorsSourcesByIdItemsParamsSchema, tags: ["creators"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const read = async (trx: Db) => {
        const creator = await new CreatorRepository(trx).getCreator(id);
        if (!creator)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.creator_not_found_1998ea34b1"),
            404
          );
        const media = await trx
          .selectFrom("creator_media as media")
          .leftJoin("file_assets as disk_file", "disk_file.id", "media.file_asset_id")
          .selectAll("media")
          .select(currentMediaSizeSql().as("sizeBytes"))
          .where("media.creator_identity_id", "=", id)
          .orderBy("media.published_at", "desc")
          .orderBy("media.identity_id")
          .execute();
        const sizes = await libraryDiskSizes(trx, "creator", [id]);
        const hasLocal = media.some(item => item.file_asset_id !== null);
        return { creator: { ...creator, sizeBytes: sizes.get(id) ?? null, posterUrl: hasLocal || creator.image_url ? `/api/v1/artwork/poster/${id}` : null, backdropUrl: hasLocal ? `/api/v1/artwork/backdrop/${id}` : null }, media: media.map(item => ({ ...item, posterUrl: item.file_asset_id ? `/api/v1/artwork/poster/${item.identity_id}` : null })) };
      };
      if (db.isTransaction) return read(db);
      const transaction = db.transaction();
      return (
        isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
      ).execute(read);
    }
  );

  /**
   * Creator-media detail with the EFFECTIVE POLICY INSPECTOR: the deterministic resolved action plus
   * a per-source explanation of why (which channel/playlist contributed what) — the same primitive
   * that resolves overlapping channel + playlist membership to ONE decision, never last-source-wins.
   */
  app.get(
    "/creator-media/:id",
    { schema: { params: getCreatorsSourcesByIdItemsParamsSchema, tags: ["creators"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const media = await db
        .selectFrom("creator_media as media")
        .leftJoin("file_assets as disk_file", "disk_file.id", "media.file_asset_id")
        .selectAll("media")
        .select(currentMediaSizeSql().as("sizeBytes"))
        .where("media.identity_id", "=", id)
        .executeTakeFirst();
      if (!media)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_not_found_dafe9a7610"),
          404
        );
      const [memberships, effectivePolicy, failure, snapshots] = await Promise.all([
        repo.listMemberships(id),
        repo.effectivePolicy(id),
        repo.getFailure(id),
        repo.listSnapshots(id),
      ]);
      // OM116 — the deciding source's policy, so the page can say it in one sentence
      const decidingSource = effectivePolicy.decidedBySourceId
        ? await db
            .selectFrom("monitorable_sources")
            .select(["policy", "label"])
            .where("id", "=", effectivePolicy.decidedBySourceId)
            .executeTakeFirst()
        : undefined;
      let decidingPolicy: MediaDetailResponse["decidingPolicy"] = null;
      if (decidingSource?.policy) {
        try {
          decidingPolicy = {
            sourceLabel: decidingSource.label ?? null,
            policy: JSON.parse(decidingSource.policy) as CreatorPolicyFacts,
          };
        } catch {
          decidingPolicy = null;
        }
      }
      return {
        media,
        memberships,
        effectivePolicy,
        decidingPolicy,
        failure: failure ?? null,
        snapshots,
      } satisfies MediaDetailResponse;
    }
  );

  /** Manual acquire (respects the durable permanent-failure skip inside the shared pipeline). */
  app.post(
    "/creator-media/:id/acquire",
    {
      schema: {
        params: getCreatorsSourcesByIdItemsParamsSchema,
        body: postCreatorMediaByIdAcquireBodySchema,
        tags: ["creators"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { representation?: string; resetFailure?: boolean };
      const media = await repo.getMedia(id);
      if (!media)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_not_found_dafe9a7610"),
          404
        );
      const failure = await repo.getFailure(id);
      if (failure?.permanent === 1 && !body.resetFailure)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.resolve_the_recorded_failure_then_b5b53a907d"),
          409
        );
      const tombstone = await new TombstoneService(db).blockFor(`creator-media:${id}`);
      if (tombstone)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.this_item_s_file_was_0332d901bc"),
          409
        );
      if (body.resetFailure) await repo.clearFailure(id);
      await repo.setWanted(id, true);
      await runtime.engine.enqueue(
        "creator.acquire",
        { mediaId: id, ...(body.representation ? { representation: body.representation } : {}) },
        { idempotencyKey: `creator:${id}` }
      );
      reply.code(202);
      return { queued: true, mediaId: id };
    }
  );
}
