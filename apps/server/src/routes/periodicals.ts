import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_05cd5a9eb8,
  postPeriodicalsBodySchema,
  getPeriodicalsByIdQuerySchema,
  postPeriodicalsBodySchema_0585,
  putPeriodicalsByIdBodySchema,
  postPeriodicalsPreviewBodySchema,
  postPeriodicalsBodySchema_4d0d,
  postPeriodicalsByIdIssuesByIssueIdMonitorBodySchema,
  postPeriodicalsBodySchema_c238,
  postPeriodicalsBodySchema_e4a2,
  requestSchema_f10ffde321,
  postPeriodicalsByIdBackfillBodySchema,
} from "@mediarr/contracts/requests/periodicals";
import type { Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import {
  PERIODICAL_FORMATS,
  PeriodicalRepository,
  parsePeriodicalFeed,
  type PeriodicalFormat,
} from "@mediarr/periodicals";
import { fetchFeed } from "@mediarr/podcasts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { artworkPresence } from "./artwork.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { RenameOperationsService } from "../services/renameOperations.js";
import { JobEngine } from "@mediarr/jobs";
import {
  periodicalArchiveTargets,
  periodicalRetentionPreview,
  assertPeriodicalArchiveFolder,
} from "../services/periodicalArchive.js";
import { randomUUID } from "node:crypto";

/**
 * Periodicals API (master TODO 358). Subscribing reads the publication feed (RSS or Atom), puts
 * every issue in the catalogue, and registers a MonitorableSource of kind "periodical": the
 * shared monitor.tick discovers new issues (or backfills history) and the durable
 * periodicals.download job fetches and imports them. No periodical-specific scheduler.
 */
const formatsSchema = z
  .array(z.enum(PERIODICAL_FORMATS as unknown as [PeriodicalFormat, ...PeriodicalFormat[]]))
  .min(1)
  .max(3)
  // OM110: an ordered preference list, each format at most once.
  .refine((formats) => new Set(formats).size === formats.length, "Each format at most once");

export function registerPeriodicalRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts">
): void {
  const repo = new PeriodicalRepository(db);
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts ?? [] });

  async function readFeed(feedUrl: string) {
    let fetched;
    try {
      fetched = await fetchFeed(http, feedUrl);
    } catch (error) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.could_not_fetch_feed_d2c3d64ca9", {
          apiValue0: `${(error as Error).message}`,
        }),
        400
      );
    }
    try {
      return {
        ...parsePeriodicalFeed(fetched.xml),
        finalUrl: fetched.finalUrl,
        redirected: fetched.redirected,
        permanentRedirect: fetched.permanentRedirect,
      };
    } catch {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.that_url_is_not_an_9c1305dba6"),
        400
      );
    }
  }

  const sourceFor = (publicationId: string) =>
    db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("kind", "=", "periodical")
      .where("identity_ref", "=", publicationId)
      .executeTakeFirst();

  const queueWanted = async (publicationId: string) => {
    const decision = await runtime.mutationGuard.authorize("periodical.download", "acquire");
    if (!decision.allowed) return;
    for (const issueId of await repo.wantedIssues(publicationId, 25))
      await runtime.engine.enqueue(
        "periodicals.download",
        { issueId },
        { idempotencyKey: `periodical:${issueId}` }
      );
  };

  const loadPublication = async (id: string) => {
    const publication = await repo.getPublication(id);
    if (!publication)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.publication_not_found_939914a493"),
        404
      );
    return publication;
  };

  app.get("/periodicals", { schema: { tags: ["periodicals"] } }, async () => ({
    publications: await repo.listPublications(),
  }));

  app.post(
    "/periodicals/preview",
    { schema: { body: postPeriodicalsPreviewBodySchema, tags: ["periodicals"] } },
    async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { feedUrl } = req.body as { feedUrl: string };
      const feed = await readFeed(feedUrl);
      const byFormat = Object.fromEntries(
        [...PERIODICAL_FORMATS, null].map((format) => [
          format ?? "other",
          feed.items.filter((item) => item.format === format).length,
        ])
      );
      return {
        meta: feed.meta,
        issues: feed.items.length,
        byFormat,
        newest: feed.items
          .slice()
          .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
          .slice(0, 5)
          .map((item) => ({
            title: item.title,
            publishedAt: item.publishedAt,
            format: item.format,
          })),
      };
    }
  );

  app.post(
    "/periodicals",
    {
      schema: {
        body: z
          .object({
            feedUrl: postPeriodicalsBodySchema,
            monitored: postPeriodicalsBodySchema_e4a2,
            formats: formatsSchema.optional(),
            retentionKeepLatest: postPeriodicalsBodySchema_0585,
            /** catch up on history: "none" (only new issues), the newest N, or everything */
            backfill: postPeriodicalsBodySchema_c238,
            backfillNewest: postPeriodicalsBodySchema_4d0d,
          })
          .strict(),
        tags: ["periodicals"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        feedUrl: string;
        monitored: boolean;
        formats?: PeriodicalFormat[];
        retentionKeepLatest?: number | null;
        backfill: "none" | "newest" | "all";
        backfillNewest?: number;
      };
      const feed = await readFeed(body.feedUrl);
      const feedUrl = feed.permanentRedirect ? feed.finalUrl : body.feedUrl;
      if ((await repo.findByFeed(feedUrl)) ?? (await repo.findByFeed(body.feedUrl)))
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.already_subscribed_to_this_feed_2aa5dbec9a"),
          409
        );
      const publicationId = await repo.createPublication({
        feedUrl,
        meta: feed.meta,
        monitored: body.monitored,
        ...(body.formats ? { formats: body.formats } : {}),
        ...(body.retentionKeepLatest !== undefined
          ? { retentionKeepLatest: body.retentionKeepLatest }
          : {}),
      });
      // the catalogue is visible at once; downloads follow the monitoring mode
      for (const item of feed.items) await repo.upsertIssue(publicationId, item);
      // the catalogue starts skipped: only what the monitor accepts (new issues, or the requested
      // backfill) or what the operator marks wanted is ever fetched
      await repo.skipAllIssues(publicationId);
      const sourceId = await runtime.monitor.createSource({
        kind: "periodical",
        provider: "periodical-feed",
        locator: feedUrl,
        label: feed.meta.title,
        identityRef: publicationId,
        mode: "auto_future",
        startAtNow: body.backfill === "none",
        pollIntervalSeconds: 6 * 3600,
      });
      if (body.backfill !== "none")
        await runtime.monitor.requestBackfill(
          sourceId,
          body.backfill === "newest"
            ? { kind: "newest", count: body.backfillNewest ?? 12 }
            : { kind: "all" }
        );
      if (!body.monitored) await runtime.monitor.setPaused(sourceId, true);
      await repo.recomputeWanted(publicationId);
      reply.code(201);
      return { publicationId, sourceId, title: feed.meta.title, issuesInFeed: feed.items.length };
    }
  );

  const idParams = requestSchema_f10ffde321;
  app.get(
    "/periodicals/:id",
    {
      schema: {
        params: idParams,
        querystring: getPeriodicalsByIdQuerySchema,
        tags: ["periodicals"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const page = req.query as { limit: number; offset: number };
      const publication = await loadPublication(id);
      const source = await sourceFor(id);
      return {
        publication,
        monitoring: source
          ? {
              sourceId: source.id,
              paused: Number(source.paused) === 1,
              lastPolledAt: source.last_success_at ?? null,
              lastError: source.last_error ?? null,
            }
          : null,
        ...(await (async () => {
          const listed = await repo.listIssues(id, page);
          // OM105: an issue's cover when artwork is recorded for it; otherwise the grid draws a
          // typographic tile (no invented cover).
          const covers = await artworkPresence(
            db,
            listed.issues.map((issue) => issue.identityId),
            "poster"
          );
          return {
            ...listed,
            issues: listed.issues.map((issue) => ({
              ...issue,
              posterUrl: covers.has(issue.identityId)
                ? `/api/v1/artwork/poster/${issue.identityId}`
                : null,
            })),
          };
        })()),
      };
    }
  );

  app.get(
    "/periodicals/:id/retention-preview",
    {
      schema: {
        params: idParams,
        tags: ["periodicals"],
        querystring: z
          .object({
            keepLatest: z.coerce.number().int().min(1).max(10_000),
            action: z.enum(["recycle", "archive"]),
            archiveRootFolderId: z.string().min(1).max(256).optional(),
          })
          .strict(),
      },
    },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const { id } = req.params as { id: string };
      await loadPublication(id);
      const query = req.query as {
        keepLatest: number;
        action: "recycle" | "archive";
        archiveRootFolderId?: string;
      };
      const result = await periodicalRetentionPreview(db, runtime.workbench.roots(), id, {
        keepLatest: query.keepLatest,
        action: query.action,
        ...(query.archiveRootFolderId ? { archiveRootFolderId: query.archiveRootFolderId } : {}),
      });
      if ((await currentAdminReadScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current retention review scope changed.", 403);
      return result;
    }
  );
  app.put(
    "/periodicals/:id",
    {
      schema: {
        params: idParams,
        body: z
          .object({
            monitored: putPeriodicalsByIdBodySchema,
            formats: formatsSchema.optional(),
            retentionKeepLatest: postPeriodicalsBodySchema_0585,
            retentionAction: z.enum(["recycle", "archive"]).optional(),
            archiveRootFolderId: z.string().min(1).max(256).nullable().optional(),
          })
          .strict(),
        tags: ["periodicals"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as {
        monitored?: boolean;
        formats?: PeriodicalFormat[];
        retentionKeepLatest?: number | null;
        retentionAction?: "recycle" | "archive";
        archiveRootFolderId?: string | null;
      };
      const publication = await loadPublication(id);
      let retentionJobId: string | undefined;
      const policyChange =
        body.retentionKeepLatest !== undefined ||
        body.retentionAction !== undefined ||
        body.archiveRootFolderId !== undefined;
      if (policyChange) {
        const action = body.retentionAction ?? publication.retentionAction;
        const target =
          body.archiveRootFolderId === undefined
            ? publication.archiveRootFolderId
            : body.archiveRootFolderId;
        const keep =
          body.retentionKeepLatest === undefined
            ? publication.retentionKeepLatest
            : body.retentionKeepLatest;
        if (action === "archive" && (!keep || !target))
          throw new AppError(
            ErrorCode.CONFLICT,
            "Choose the newest issue count and a registered archive folder before enabling archiving.",
            409
          );
        if (action === "archive")
          await assertPeriodicalArchiveFolder(db, runtime.workbench.roots(), target!);
        const revision = randomUUID();
        retentionJobId = await db.transaction().execute(async (trx) => {
          await currentAdminDatabaseWrite(req, runtime, "periodical.retention.policy")(trx);
          const repository = new PeriodicalRepository(trx);
          const current = await repository.getPublication(id);
          if (
            !current ||
            current.retentionRevision !== publication.retentionRevision ||
            current.retentionKeepLatest !== publication.retentionKeepLatest ||
            current.retentionAction !== publication.retentionAction ||
            current.archiveRootFolderId !== publication.archiveRootFolderId
          )
            throw new AppError(
              ErrorCode.CONFLICT,
              "The retention policy changed. Review it again.",
              409
            );
          if (action === "archive")
            await assertPeriodicalArchiveFolder(trx, runtime.workbench.roots(), target!);
          await repository.updatePublication(id, {
            ...body,
            retentionAction: action,
            archiveRootFolderId: action === "archive" ? target : null,
            archiveActorId: action === "archive" ? actor.id : null,
            retentionRevision: revision,
          });
          if (action !== "archive") return undefined;
          return new JobEngine(trx).enqueue(
            "periodicals.archive-retention",
            { publicationId: id, policyRevision: revision },
            {
              actorUserId: actor.id,
              resourceRef: `periodical:${id}`,
              correlationId: req.id,
              idempotencyKey: `periodical-archive-policy:${id}:${revision}`,
              maxAttempts: 1,
            }
          );
        });
      } else await repo.updatePublication(id, body);
      if (body.monitored !== undefined) {
        const source = await sourceFor(id);
        if (source) await runtime.monitor.setPaused(source.id, !body.monitored);
        else if (body.monitored) {
          // monitoring again after an unsubscribe re-attaches the feed (new issues only)
          const publication = await loadPublication(id);
          await runtime.monitor.createSource({
            kind: "periodical",
            provider: "periodical-feed",
            locator: publication.feedUrl,
            label: publication.title,
            identityRef: id,
            mode: "auto_future",
            startAtNow: true,
            pollIntervalSeconds: 6 * 3600,
          });
        }
      }
      // issues that became wanted are picked up now rather than at the next hourly sweep
      if (
        body.monitored !== false &&
        (body.monitored !== undefined ||
          body.formats !== undefined ||
          body.retentionKeepLatest !== undefined)
      )
        await queueWanted(id);
      return {
        publication: await repo.getPublication(id),
        ...(retentionJobId ? { retentionJobId } : {}),
      };
    }
  );

  /** Re-read the feed now: refresh the issue catalogue (no downloads). */
  app.post(
    "/periodicals/:id/refresh",
    { schema: { params: idParams, tags: ["periodicals"] } },
    async (req) => {
      authorizeAction(req, "JOB_CONTROL");
      const { id } = req.params as { id: string };
      const publication = await loadPublication(id);
      const feed = await readFeed(publication.feedUrl);
      for (const item of feed.items) await repo.upsertIssue(id, item);
      await repo.recomputeWanted(id);
      return { issuesInFeed: feed.items.length };
    }
  );

  app.post(
    "/periodicals/:id/backfill",
    {
      schema: {
        params: idParams,
        body: postPeriodicalsByIdBackfillBodySchema,
        tags: ["periodicals"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { newest } = req.body as { newest?: number };
      const source = await sourceFor(id);
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.publication_has_no_monitoring_source_47e15f2e26"),
          404
        );
      await runtime.monitor.requestBackfill(
        source.id,
        newest ? { kind: "newest", count: newest } : { kind: "all" }
      );
      return { ok: true, sourceId: source.id };
    }
  );

  const issueParams = idParams.extend({ issueId: requestSchema_05cd5a9eb8 });
  const loadIssue = async (id: string, issueId: string) => {
    const issue = await repo.getIssue(issueId);
    if (!issue || issue.publicationIdentityId !== id)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.issue_not_found_6af1086e60"),
        404
      );
    return issue;
  };

  const archiveQuery = z.object({ targetRootFolderId: z.string().min(1).max(256) }).strict();
  app.get(
    "/periodicals/:id/archive-targets",
    { schema: { params: idParams, tags: ["periodicals"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      await loadPublication((req.params as { id: string }).id);
      const result = await periodicalArchiveTargets(db, runtime.workbench.roots());
      if ((await currentAdminReadScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current archive review scope changed.", 403);
      return result;
    }
  );
  const reviewArchive = async (req: Parameters<typeof requireAdmin>[0]) => {
    const scope = await currentAdminReadScope(req, db);
    const { id, issueId } = req.params as { id: string; issueId: string };
    const issue = await loadIssue(id, issueId);
    if (!issue.fileAssetId)
      throw new AppError(ErrorCode.CONFLICT, "The issue has no registered file to archive.", 409);
    const evidence = await runtime.renameOperations.evidence.reviewPeriodicalArchive(
      `periodical-issue:${issueId}`,
      issue.fileAssetId,
      (req.query as { targetRootFolderId: string }).targetRootFolderId
    );
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current archive review scope changed.", 403);
    return {
      issueId,
      fileAssetId: issue.fileAssetId,
      token: evidence.token,
      count: 1,
      bytes: evidence.fileAsset.size_bytes,
      sourcePath: evidence.files[0]!.sourcePath,
      targetPath: evidence.files[0]!.targetPath,
      sha256: evidence.files[0]!.sha256,
      requiresReview: true,
      preservesIdentity: true,
      recoveryPath: `/periodicals/${id}/issues/${issueId}/archive-operations`,
    };
  };
  app.get(
    "/periodicals/:id/issues/:issueId/archive-preview",
    { schema: { params: issueParams, querystring: archiveQuery, tags: ["periodicals"] } },
    reviewArchive
  );
  app.get(
    "/periodicals/:id/issues/:issueId/archive-operations",
    { schema: { params: issueParams, tags: ["periodicals"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const { id, issueId } = req.params as { id: string; issueId: string };
      await loadIssue(id, issueId);
      const { operations } = await runtime.renameOperations.list(`periodical-issue:${issueId}`);
      if ((await currentAdminReadScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current archive review scope changed.", 403);
      return {
        operations: operations.map((operation) => ({
          planId: operation.planId,
          status: operation.status,
        })),
        recovery: {
          recover: "/library/rename-recover",
          resume: "/library/rename-resume",
          cancel: "/library/rename-cancel",
        },
      };
    }
  );
  app.post(
    "/periodicals/:id/issues/:issueId/archive",
    {
      schema: {
        params: issueParams,
        body: archiveQuery.extend({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
        tags: ["periodicals"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { id, issueId } = req.params as { id: string; issueId: string };
      const issue = await loadIssue(id, issueId);
      if (!issue.fileAssetId)
        throw new AppError(ErrorCode.CONFLICT, "The issue has no registered file to archive.", 409);
      const body = req.body as { targetRootFolderId: string; token: string };
      const result = await db.transaction().execute(async (trx) => {
        await currentAdminDatabaseWrite(req, runtime, "library.rename")(trx);
        const service = new RenameOperationsService(trx, {
          ...runtime,
          effectBroker: runtime.effectBrokerForDatabase(trx),
        });
        const resourceRef = `periodical-issue:${issueId}`;
        const planId = await service.prepare(
          resourceRef,
          issue.fileAssetId!,
          body.token,
          actor.id,
          false,
          undefined,
          undefined,
          undefined,
          body.targetRootFolderId
        );
        const jobId = await new JobEngine(trx).enqueue(
          "library.rename",
          { planId },
          {
            actorUserId: actor.id,
            resourceRef,
            correlationId: planId,
            idempotencyKey: planId,
            maxAttempts: 1,
          }
        );
        return { planId, jobId, resourceRef };
      });
      reply.code(202);
      return result;
    }
  );

  app.post(
    "/periodicals/:id/issues/:issueId/download",
    { schema: { params: issueParams, tags: ["periodicals"] } },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id, issueId } = req.params as { id: string; issueId: string };
      const issue = await loadIssue(id, issueId);
      if (issue.fileAssetId)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.issue_is_already_downloaded_948ec3bb29"),
          409
        );
      const decision = await runtime.mutationGuard.authorize("periodical.download", "acquire");
      if (!decision.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, decision.reason, 403);
      const jobId = await runtime.engine.enqueue(
        "periodicals.download",
        { issueId, manual: true },
        { idempotencyKey: `periodical:${issueId}`, correlationId: req.id }
      );
      reply.code(202);
      return { jobId };
    }
  );

  app.post(
    "/periodicals/:id/issues/:issueId/monitor",
    {
      schema: {
        params: issueParams,
        body: postPeriodicalsByIdIssuesByIssueIdMonitorBodySchema,
        tags: ["periodicals"],
      },
    },
    async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id, issueId } = req.params as { id: string; issueId: string };
      await loadIssue(id, issueId);
      const { monitored } = req.body as { monitored: boolean };
      await repo.setIssueMonitored(issueId, monitored);
      if (monitored) await queueWanted(id);
      return { issue: await repo.getIssue(issueId) };
    }
  );

  /** Unsubscribe: stop monitoring the feed. The catalogue and downloaded files stay. */
  app.delete(
    "/periodicals/:id",
    { schema: { params: idParams, tags: ["periodicals"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await loadPublication(id);
      const source = await sourceFor(id);
      if (source) await db.deleteFrom("monitorable_sources").where("id", "=", source.id).execute();
      await repo.updatePublication(id, { monitored: false });
      return { ok: true };
    }
  );
}
