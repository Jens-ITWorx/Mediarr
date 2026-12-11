import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { bodySchema } from "@mediarr/contracts/requests/shadowComparison";
import type { Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { MigrationTakeoverService } from "../services/migrationTakeover.js";
import type { Runtime } from "../services/runtime.js";
import { summarizeShadowComparisons } from "../services/shadowComparisonSummary.js";
import { ShadowDecisionComparisonService } from "../services/shadowDecisionComparison.js";
import { SHADOW_TITLE_REF, shadowDecisionsForTitle } from "../services/shadowTitleDecisions.js";
import { z as zod } from "zod";

const titleQuerySchema = zod.object({ ref: zod.string().regex(SHADOW_TITLE_REF) });

/**
 * Read-only Shadow evidence. The donor credential exists only for this request; the durable report
 * contains no credential, download URL or release hash. Interactive search may persist its normal
 * decision/search audit evidence but this route never calls acquisition or a donor mutation.
 */
export function registerShadowComparisonRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts" | "dataDir" | "database">
): void {
  const http = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts ?? [],
    timeoutMs: 30_000,
  });
  const comparisons = new ShadowDecisionComparisonService(db, runtime, http);
  const takeover = new MigrationTakeoverService(db, config);

  /** SN119/SN074: read-only aggregate of saved comparisons; never runs one or contacts a donor. */
  app.get("/migration/shadow/summary", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    return summarizeShadowComparisons(db);
  });

  /** SN116: saved comparisons for one movie or series; read-only, never runs one. */
  app.get(
    "/migration/shadow/title",
    { schema: { querystring: titleQuerySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      return shadowDecisionsForTitle(db, (req.query as { ref: string }).ref);
    }
  );

  app.post(
    "/migration/shadow/compare",
    { schema: { body: bodySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const state = await takeover.state();
      if (state.mode !== "observe" && state.mode !== "shadow") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.decision_comparison_is_available_only_489df06e03"),
          409
        );
      }
      const body = req.body as z.infer<typeof bodySchema>;
      return comparisons.compare(
        { app: body.app, url: body.url, apiKey: body.apiKey },
        body.limit,
        req.id
      );
    }
  );
}
