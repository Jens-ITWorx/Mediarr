import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SafeHttpClient } from "@mediarr/networking";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { AppConfig } from "@mediarr/config";
import type { Runtime } from "../services/runtime.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { readNewsletterIssue } from "../services/newsletterReader.js";

export function registerNewsletterReaderRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "metadataGovernor">,
  config: Pick<AppConfig, "allowPrivateHosts">
) {
  const http = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts ?? [],
    maxResponseBytes: 2097152,
    timeoutMs: 15000,
  });
  app.post(
    "/periodicals/:publicationId/issues/:issueId/read",
    {
      schema: {
        params: z.object({ publicationId: z.uuid(), issueId: z.uuid() }).strict(),
        body: z.object({}).strict(),
        querystring: z.object({}).strict(),
        tags: ["periodicals"],
      },
    },
    async (req, reply) => {
      const controller = new AbortController(),
        abort = () => controller.abort(),
        closed = () => {
          if (!reply.raw.writableEnded) abort();
        };
      req.raw.once("aborted", abort);
      reply.raw.once("close", closed);
      if (req.raw.aborted) abort();
      try {
        const scope = await currentVideoComparisonScope(req, db),
          { publicationId, issueId } = req.params as { publicationId: string; issueId: string };
        const result = await runtime.metadataGovernor.schedule(
          "periodical-reader",
          "foreground",
          () => readNewsletterIssue(db, publicationId, issueId, http, controller.signal),
          controller.signal
        );
        if ((await currentVideoComparisonScope(req, db)).key !== scope.key)
          throw new AppError(ErrorCode.FORBIDDEN, "Current reading scope changed", 403);
        controller.signal.throwIfAborted();
        reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie");
        return result;
      } finally {
        req.raw.removeListener("aborted", abort);
        reply.raw.removeListener("close", closed);
      }
    }
  );
}
