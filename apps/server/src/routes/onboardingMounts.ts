import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { onboardingMountSuggestions } from "../services/onboardingMountSuggestions.js";

const revision = (roots: readonly RegisteredRoot[]) =>
  createHash("sha256").update(JSON.stringify(roots)).digest("hex");
export function registerOnboardingMountRoutes(
  app: FastifyInstance,
  db: Db,
  dependencies: { roots: () => RegisteredRoot[] }
): void {
  app.get(
    "/system/onboarding/root-suggestions",
    {
      schema: {
        tags: ["ops"],
        querystring: z.object({ rootId: z.string().min(1).max(200).optional() }).strict(),
      },
    },
    async (req, reply) => {
      const scope = await currentAdminReadScope(req, db);
      const roots = dependencies.roots();
      const before = revision(roots);
      const controller = new AbortController();
      const aborted = () => controller.abort();
      const closed = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      req.raw.once("aborted", aborted);
      reply.raw.once("close", closed);
      try {
        const { rootId } = req.query as { rootId?: string };
        const result = await onboardingMountSuggestions({
          roots,
          adult: scope.adult,
          ...(rootId ? { rootId } : {}),
          signal: controller.signal,
        });
        if ((await currentAdminReadScope(req, db)).key !== scope.key)
          throw new AppError(ErrorCode.FORBIDDEN, "Current onboarding scope changed.", 403);
        if (revision(dependencies.roots()) !== before)
          throw new AppError(
            ErrorCode.CONFLICT,
            "Registered mount configuration changed. Refresh the suggestions.",
            409
          );
        return result;
      } finally {
        req.raw.off("aborted", aborted);
        reply.raw.off("close", closed);
      }
    }
  );
}
