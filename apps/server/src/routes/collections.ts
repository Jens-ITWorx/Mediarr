import { availableMemberIds } from "../services/collectionPresence.js";
import type { CollectionAcquisitionPreview } from "@mediarr/contracts/list-responses";
import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { successDescriptor } from "@mediarr/contracts/success-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  expectedRevision,
  postCollectionsBodySchema_ca78,
  postCollectionsBodySchema_ea60,
  getCollectionsByIdParamsSchema,
  getCollectionsQuerySchema_69af,
  deleteCollectionsByIdBodySchema,
  putCollectionsByIdBodySchema_cd94,
  postCollectionsBodySchema_364d,
  postCollectionsBodySchema,
  getCollectionsQuerySchema,
  putCollectionsByIdMembersBodySchema,
  getCollectionsByIdQuerySchema,
  postCollectionsBodySchema_9631,
  postCollectionsBodySchema_392c,
  putCollectionsByIdBodySchema,
  postCollectionsBodySchema_d8f6,
} from "@mediarr/contracts/requests/collections";
import type { Db } from "@mediarr/database";
import {
  AcquisitionExclusionRepository,
  makeMediaTarget,
  MediaCollectionConflictError,
  MediaCollectionRepository,
  MetadataRepository,
  type MediaCollectionMemberInput,
} from "@mediarr/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin, WAVE1_ROUTE_AUTHORIZATION } from "../plugins/auth.js";
import { detailActivity } from "../services/detailActivity.js";
import type { Runtime } from "../services/runtime.js";

const DOMAINS = ["movie", "series", "anime"] as const;
const MONITOR_MODES = ["all", "future-only", "none"] as const;

function actorId(req: FastifyRequest): string | null {
  return requireAdmin(req).id;
}

function validationError(error: unknown): never {
  if (error instanceof AppError) throw error;
  if (error instanceof MediaCollectionConflictError) {
    throw new AppError(ErrorCode.CONFLICT, error.message, 409);
  }
  const message = error instanceof Error ? error.message : "collection input is invalid";
  throw new AppError(ErrorCode.VALIDATION_FAILED, message, 400);
}

function queryBoolean(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

export function registerCollectionRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const collections = new MediaCollectionRepository(db);
  const metadata = new MetadataRepository(db);
  const exclusions = new AcquisitionExclusionRepository(db);

  async function collectionView(identityId: string, includeDeleted = false) {
    const collection = await collections.get(identityId, { includeDeleted });
    if (!collection)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.collection_not_found_0b5edb8843"),
        404
      );
    const present = await availableMemberIds(db, collection.members);
    const poster = await metadata.getField<string>(identityId, "poster");
    const events = await runtime.events.list({
      resourceRef: MediaCollectionRepository.resourceRef(identityId),
      limit: 50,
    });
    // W11: collection refresh plus member-level searches/downloads keep the page polling fast.
    const activity = await detailActivity(db, [
      MediaCollectionRepository.resourceRef(identityId),
      ...collection.members.map((member) => member.resourceRef),
    ]);
    return {
      activity,
      collection: {
        ...collection,
        posterUrl:
          typeof poster?.value === "string" ? `/api/v1/artwork/poster/${identityId}` : null,
        members: collection.members.map((member) => ({
          ...member,
          available: present.has(member.memberIdentityId ?? member.resourceRef.split(":")[1] ?? ""),
          href: member.resourceRef.startsWith("movie:")
            ? `/movie/${member.resourceRef.slice("movie:".length)}`
            : member.resourceRef.startsWith("series:")
              ? `/series/${member.resourceRef.slice("series:".length)}`
              : null,
        })),
      },
      history: await collections.history(identityId),
      events,
    };
  }

  /** FS116 — up to four poster URLs of the first members (saved order) that have a poster. */
  async function memberPosterUrls(identityId: string): Promise<string[]> {
    const collection = await collections.get(identityId, { includeDeleted: true });
    const urls: string[] = [];
    for (const member of collection?.members ?? []) {
      if (urls.length >= 4) break;
      const memberId = member.memberIdentityId ?? member.resourceRef.split(":")[1] ?? "";
      if (!memberId) continue;
      const poster = await metadata.getField<string>(memberId, "poster");
      if (typeof poster?.value === "string") urls.push(`/api/v1/artwork/poster/${memberId}`);
    }
    return urls;
  }

  async function acquisitionPreview(identityId: string): Promise<CollectionAcquisitionPreview> {
    const collection = await collections.get(identityId);
    if (!collection)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.collection_not_found_0b5edb8843"),
        404
      );
    const present = await availableMemberIds(db, collection.members);
    const matcher = await exclusions.matcher();
    const statuses: CollectionAcquisitionPreview["statuses"] = [];
    for (const member of collection.members) {
      const memberId = member.memberIdentityId ?? member.resourceRef.split(":")[1] ?? "";
      if (present.has(memberId)) {
        statuses.push({
          resourceRef: member.resourceRef,
          title: member.title,
          status: "available",
        });
        continue;
      }
      if (!collection.monitored || collection.monitorMode !== "all") {
        statuses.push({
          resourceRef: member.resourceRef,
          title: member.title,
          status: "not_monitored",
          reasonMessage: !collection.monitored ? successDescriptor("successMessage.collection.disabled")
            : collection.monitorMode === "future-only" ? successDescriptor("successMessage.collection.future")
            : collection.monitorMode === "none" ? successDescriptor("successMessage.collection.none") : undefined,
          reason: !collection.monitored
            ? "collection monitoring is disabled"
            : `monitor mode is ${collection.monitorMode}`,
        });
        continue;
      }
      const blocked = await matcher.match({ resourceRef: member.resourceRef, title: member.title });
      if (blocked) {
        statuses.push({
          resourceRef: member.resourceRef,
          title: member.title,
          status: "blocked",
          reason: `${blocked.kind}: ${blocked.reason}`,
          reasonMessage: successDescriptor(blocked.kind === "exclusion" ? "successMessage.collection.excluded" : "successMessage.collection.tombstoned", { apiValue0: blocked.reason }),
        });
        continue;
      }
      if (member.resourceRef.startsWith("series:")) {
        const episodeCount = await db
          .selectFrom("episodes")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .where("series_identity_id", "=", memberId)
          .executeTakeFirstOrThrow();
        if (Number(episodeCount.n) === 0) {
          statuses.push({
            resourceRef: member.resourceRef,
            title: member.title,
            status: "not_supported",
            reasonMessage: successDescriptor("successMessage.collection.unsynchronized"),
            reason:
              "series structure is not synchronized; add episodes or a provider mapping before acquisition",
          });
          continue;
        }
      }
      statuses.push({
        resourceRef: member.resourceRef,
        title: member.title,
        status: "would_queue",
      });
    }
    return {
      collectionId: identityId,
      monitorMode: collection.monitorMode,
      monitored: collection.monitored,
      statuses,
      wouldQueue: statuses.filter((status) => status.status === "would_queue").length,
      blocked: statuses.filter((status) => status.status === "blocked").length,
      unsupported: statuses.filter((status) => status.status === "not_supported").length,
    };
  }

  // AU-J03: movies whose TMDB record names a collection that the library does not have yet, so the
  // empty Collections page can say which ones it recognised. Read-only; creating one stays the
  // reviewed catalogue flow. Only collections with at least two library movies are suggested.
  app.get(
    "/collections/suggestions",
    { schema: { tags: ["collections"] } },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.collections.read);
      const rows = await db
        .selectFrom("external_aliases as ea")
        .innerJoin("movies as m", "m.identity_id", "ea.identity_id")
        .select(["ea.value as collectionRef", "m.identity_id as identityId", "m.title as title", "m.year as year"])
        .where("ea.provider", "=", "tmdb")
        .where("ea.namespace", "=", "collection")
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("media_collections as mc")
                .select("mc.identity_id")
                .where("mc.provider", "=", "tmdb")
                .whereRef("mc.external_ref", "=", "ea.value")
                .where("mc.deleted_at", "is", null)
            )
          )
        )
        .orderBy("m.year")
        .limit(5000)
        .execute();
      const groups = new Map<string, { identityId: string; title: string; year: number | null }[]>();
      for (const row of rows) {
        const list = groups.get(row.collectionRef) ?? [];
        if (!list.some((movie) => movie.identityId === row.identityId))
          list.push({ identityId: row.identityId, title: row.title, year: row.year });
        groups.set(row.collectionRef, list);
      }
      const suggestions = [...groups]
        .filter(([, movies]) => movies.length >= 2)
        .map(([tmdbCollectionId, movies]) => ({ tmdbCollectionId, movies: movies.slice(0, 8), count: movies.length }))
        .sort((a, b) => b.count - a.count || a.movies[0]!.title.localeCompare(b.movies[0]!.title));
      return { suggestions: suggestions.slice(0, 60), total: suggestions.length };
    }
  );

  app.get(
    "/collections",
    {
      schema: {
        querystring: z.object({
          domain: z.enum(DOMAINS).optional(),
          q: getCollectionsQuerySchema,
          includeDeleted: getCollectionsQuerySchema_69af,
          limit: z.coerce.number().int().min(1).max(500).optional(),
          offset: z.coerce.number().int().min(0).optional(),
        }),
        tags: ["collections"],
      },
    },
    async (req) => {
      const viewer = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.collections.read);
      const query = req.query as {
        domain?: (typeof DOMAINS)[number];
        q?: string;
        includeDeleted?: string;
        limit?: number;
        offset?: number;
      };
      const result = await collections.list({
        ...(query.domain ? { domain: query.domain } : {}),
        ...(query.q ? { query: query.q } : {}),
        includeDeleted: viewer.role === "admin" && queryBoolean(query.includeDeleted),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.offset !== undefined ? { offset: query.offset } : {}),
      });
      const enriched = await Promise.all(
        result.items.map(async (item) => {
          const poster = await metadata.getField<string>(item.identityId, "poster");
          const own = typeof poster?.value === "string";
          return {
            ...item,
            posterUrl: own ? `/api/v1/artwork/poster/${item.identityId}` : null,
            // FS116: a collection without its own poster is drawn from its first members' posters
            memberPosterUrls: own ? [] : await memberPosterUrls(item.identityId),
          };
        })
      );
      return {
        collections: enriched,
        total: result.total,
        limit: query.limit ?? 100,
        offset: query.offset ?? 0,
      };
    }
  );

  app.post(
    "/collections",
    {
      schema: {
        body: z.object({
          domain: z.enum(DOMAINS),
          title: postCollectionsBodySchema,
          description: postCollectionsBodySchema_392c,
          provider: postCollectionsBodySchema_364d,
          externalRef: postCollectionsBodySchema_ca78,
          monitored: postCollectionsBodySchema_9631,
          monitorMode: z.enum(MONITOR_MODES).default("all"),
          policy: postCollectionsBodySchema_d8f6,
          members: postCollectionsBodySchema_ea60,
        }),
        tags: ["collections"],
      },
    },
    async (req, reply) => {
      const actor = actorId(req);
      const body = req.body as {
        domain: (typeof DOMAINS)[number];
        title: string;
        description?: string | null;
        provider?: string | null;
        externalRef?: string | null;
        monitored: boolean;
        monitorMode: (typeof MONITOR_MODES)[number];
        policy?: Record<string, unknown>;
        members: MediaCollectionMemberInput[];
      };
      try {
        const id = await collections.create(body);
        await runtime.events.append("collection.created", {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          payload: {
            collectionId: id,
            domain: body.domain,
            memberCount: body.members.length,
            actor,
          },
        });
        reply.code(201);
        return {
          id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          ...(await collectionView(id)),
        };
      } catch (error) {
        validationError(error);
      }
    }
  );

  app.get(
    "/collections/:id",
    {
      schema: {
        params: getCollectionsByIdParamsSchema,
        querystring: getCollectionsByIdQuerySchema,
        tags: ["collections"],
      },
    },
    async (req) => {
      const viewer = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.collections.read);
      const { id } = req.params as { id: string };
      const query = req.query as { includeDeleted?: string };
      return collectionView(id, viewer.role === "admin" && queryBoolean(query.includeDeleted));
    }
  );

  app.put(
    "/collections/:id",
    {
      schema: {
        params: getCollectionsByIdParamsSchema,
        body: z.object({
          title: putCollectionsByIdBodySchema,
          description: postCollectionsBodySchema_392c,
          provider: postCollectionsBodySchema_364d,
          externalRef: postCollectionsBodySchema_ca78,
          monitored: putCollectionsByIdBodySchema_cd94,
          monitorMode: z.enum(MONITOR_MODES).optional(),
          policy: postCollectionsBodySchema_d8f6,
          expectedRevision,
        }),
        tags: ["collections"],
      },
    },
    async (req) => {
      const actor = actorId(req);
      const { id } = req.params as { id: string };
      try {
        const { expectedRevision: revision, ...patch } = req.body as Parameters<
          MediaCollectionRepository["update"]
        >[1] & { expectedRevision: number };
        const updated = await collections.update(id, patch, actor, revision);
        if (!updated)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.collection_not_found_0b5edb8843"),
            404
          );
        await runtime.events.append("collection.updated", {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          payload: { collectionId: id, actor },
        });
        return collectionView(id, true);
      } catch (error) {
        validationError(error);
      }
    }
  );

  app.put(
    "/collections/:id/members",
    {
      schema: {
        params: getCollectionsByIdParamsSchema,
        body: putCollectionsByIdMembersBodySchema,
        tags: ["collections"],
      },
    },
    async (req) => {
      const actor = actorId(req);
      const { id } = req.params as { id: string };
      try {
        const body = req.body as {
          members: MediaCollectionMemberInput[];
          expectedRevision: number;
        };
        const updated = await collections.replaceMembers(id, body.members, {
          createdBy: actor,
          expectedRevision: body.expectedRevision,
        });
        if (!updated)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.collection_not_found_0b5edb8843"),
            404
          );
        await runtime.events.append("collection.members.replaced", {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          payload: { collectionId: id, memberCount: updated.members.length, actor },
        });
        return collectionView(id, true);
      } catch (error) {
        validationError(error);
      }
    }
  );

  app.delete(
    "/collections/:id",
    {
      schema: {
        params: getCollectionsByIdParamsSchema,
        body: deleteCollectionsByIdBodySchema,
        tags: ["collections"],
      },
    },
    async (req) => {
      const actor = actorId(req);
      const { id } = req.params as { id: string };
      try {
        const revision = (req.body as { expectedRevision: number }).expectedRevision;
        if (!(await collections.softDelete(id, actor, revision))) {
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.active_collection_not_found_a37c36bd07"),
            404
          );
        }
        await runtime.events.append("collection.deleted", {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          payload: { collectionId: id, recoverable: true, actor },
        });
        return { id, deleted: true, recoverable: true };
      } catch (error) {
        validationError(error);
      }
    }
  );

  app.post(
    "/collections/:id/restore",
    {
      schema: {
        params: getCollectionsByIdParamsSchema,
        body: deleteCollectionsByIdBodySchema,
        tags: ["collections"],
      },
    },
    async (req) => {
      const actor = actorId(req);
      const { id } = req.params as { id: string };
      try {
        const revision = (req.body as { expectedRevision: number }).expectedRevision;
        if (!(await collections.restore(id, actor, revision))) {
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.deleted_collection_not_found_0d7595c381"),
            404
          );
        }
        await runtime.events.append("collection.restored", {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          payload: { collectionId: id, actor },
        });
        return collectionView(id);
      } catch (error) {
        validationError(error);
      }
    }
  );

  app.post(
    "/collections/:id/undo",
    {
      schema: {
        params: getCollectionsByIdParamsSchema,
        body: deleteCollectionsByIdBodySchema,
        tags: ["collections"],
      },
    },
    async (req) => {
      const actor = actorId(req);
      const { id } = req.params as { id: string };
      try {
        const revision = (req.body as { expectedRevision: number }).expectedRevision;
        if (!(await collections.undoLast(id, actor, revision))) {
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.there_is_no_reversible_collection_18a163e43f"),
            409
          );
        }
        await runtime.events.append("collection.change.undone", {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          payload: { collectionId: id, actor },
        });
        return collectionView(id, true);
      } catch (error) {
        validationError(error);
      }
    }
  );

  /** Read-only preview stays available as an explicit operator explanation surface. */
  app.get(
    "/collections/:id/acquisition-preview",
    { schema: { params: getCollectionsByIdParamsSchema, tags: ["collections"] } },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.collections.read);
      const { id } = req.params as { id: string };
      return acquisitionPreview(id);
    }
  );

  app.post(
    "/collections/:id/acquire",
    { schema: { params: getCollectionsByIdParamsSchema, tags: ["collections"] } },
    async (req, reply) => {
      const actor = actorId(req);
      const { id } = req.params as { id: string };
      const preview = await acquisitionPreview(id);
      const queued: string[] = [];
      const suppressed: { resourceRef: string; reason: string; reasonMessage?: ApiMessageDescriptor | undefined }[] = [];
      for (const status of preview.statuses.filter((item) => item.status === "would_queue")) {
        const kind = status.resourceRef.startsWith("movie:")
          ? "movie"
          : status.resourceRef.startsWith("series:")
            ? "series"
            : null;
        const identityId = status.resourceRef.split(":")[1];
        if (!kind || !identityId) {
          suppressed.push({
            resourceRef: status.resourceRef,
            reason: "unsupported collection member reference",
            reasonMessage: successDescriptor("successMessage.collection.unsupportedRef"),
          });
          continue;
        }
        if (kind === "series") {
          await runtime.engine.enqueue(
            "collections.acquire-series",
            { collectionId: id, seriesId: identityId },
            {
              correlationId: req.id,
              resourceRef: `series:${identityId}`,
              idempotencyKey: `collection-acquire-series:${id}:${identityId}`,
              workload: "new-release",
              maxAttempts: 3,
            }
          );
          queued.push(status.resourceRef);
          continue;
        }
        const result = await runtime.commands.requestAcquisitionSearch(
          makeMediaTarget({ domain: kind, identityId }),
          req.id,
          "collection.acquire"
        );
        if (result.enqueued) queued.push(status.resourceRef);
        else suppressed.push({ resourceRef: status.resourceRef, reason: result.reason, ...(result.reasonMessage ? { reasonMessage: result.reasonMessage } : {}) });
      }
      await runtime.events.append("collection.acquisition.requested", {
        correlationId: req.id,
        resourceRef: MediaCollectionRepository.resourceRef(id),
        payload: { collectionId: id, queued, suppressed: suppressed.map(({ resourceRef, reason }) => ({ resourceRef, reason })), actor },
      });
      if (queued.length) reply.code(202);
      return { collectionId: id, queued, suppressed, preview };
    }
  );

  app.post(
    "/collections/:id/refresh",
    { schema: { params: getCollectionsByIdParamsSchema, tags: ["collections"] } },
    async (req, reply) => {
      actorId(req);
      const { id } = req.params as { id: string };
      const collection = await collections.get(id);
      if (!collection)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.collection_not_found_0b5edb8843"),
          404
        );
      if (
        collection.provider !== "tmdb" ||
        !collection.externalRef ||
        collection.domain !== "movie"
      ) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.only_tmdb_movie_collections_with_633a9fbd16"),
          422
        );
      }
      const jobId = await runtime.engine.enqueue(
        "collections.refresh",
        { collectionId: id },
        {
          correlationId: req.id,
          resourceRef: MediaCollectionRepository.resourceRef(id),
          idempotencyKey: `collection-refresh:${id}`,
          workload: "enrichment",
          maxAttempts: 5,
        }
      );
      reply.code(202);
      return { queued: true, jobId, collectionId: id };
    }
  );
}
