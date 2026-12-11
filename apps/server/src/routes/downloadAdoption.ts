import {
  batchParams,
  input,
  itemParams,
  getDownloadClientsAdoptionReadinessQuerySchema,
  postDownloadClientsAdoptionAdoptionsByGrabIdReleaseParamsSchema,
  postDownloadClientsAdoptionBatchesByIdApplyBodySchema,
  getDownloadClientsAdoptionChoicesQuerySchema,
  getDownloadClientsAdoptionHandoffQuerySchema,
  postDownloadClientsAdoptionApplyBodySchema,
  resolveBody,
} from "@mediarr/contracts/requests/downloadAdoption";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { privacyScope } from "../services/adultScope.js";
import { DownloadAdoptionService } from "../services/downloadAdoption.js";
import { DownloadAdoptionBatchService } from "../services/downloadAdoptionBatch.js";

/** movie:<id> | episode:<id> | season:<seriesId>:<n> | seasons:<seriesId>:<a>-<b> (parsed again server-side) */

export function registerDownloadAdoptionRoutes(app: FastifyInstance, db: Db): void {
  const service = new DownloadAdoptionService(db);
  const batches = new DownloadAdoptionBatchService(db);
  app.get(
    "/download-clients/adoption/readiness",
    {
      schema: { querystring: getDownloadClientsAdoptionReadinessQuerySchema, tags: ["migration"] },
    },
    async (req) => {
      requireAdmin(req);
      return service.readiness();
    }
  );
  app.get(
    "/download-clients/adoption/choices",
    {
      schema: {
        querystring: getDownloadClientsAdoptionChoicesQuerySchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const query = req.query as { q: string; observationKey?: string };
      return service.choices(query.q, query.observationKey);
    }
  );
  // OP047: one queue row → its handoff key for the explicit review. Read-only; nothing is adopted.
  app.get(
    "/download-clients/adoption/handoff",
    {
      schema: {
        querystring: getDownloadClientsAdoptionHandoffQuerySchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { observationId } = req.query as { observationId: string };
      return service.handoff(observationId, { hideAdult: !(await privacyScope(req, db)).adult });
    }
  );
  app.post(
    "/download-clients/adoption/preview",
    { schema: { body: input, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      return service.preview(req.body as z.infer<typeof input>);
    }
  );
  app.post(
    "/download-clients/adoption/apply",
    { schema: { body: postDownloadClientsAdoptionApplyBodySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      return service.apply((req.body as { reportId: string }).reportId, req.id);
    }
  );
  // Ledger #219 — batch adoption. Propose/resolve write only batch review rows; apply/release
  // register or undo local ownership. None calls a download client, enqueues work or moves files.
  app.post(
    "/download-clients/adoption/batches",
    { schema: { tags: ["migration"] } },
    async (req) => {
      const user = requireAdmin(req);
      return batches.propose(user.id);
    }
  );
  app.get(
    "/download-clients/adoption/batches/:id",
    { schema: { params: batchParams, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      return batches.get((req.params as z.infer<typeof batchParams>).id);
    }
  );
  app.post(
    "/download-clients/adoption/batches/:id/items/:itemId/resolve",
    { schema: { params: itemParams, body: resolveBody, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const params = req.params as z.infer<typeof itemParams>;
      return batches.resolve(params.id, params.itemId, req.body as z.infer<typeof resolveBody>);
    }
  );
  app.post(
    "/download-clients/adoption/batches/:id/apply",
    {
      schema: {
        params: batchParams,
        body: postDownloadClientsAdoptionBatchesByIdApplyBodySchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { itemIds?: string[] };
      return batches.apply((req.params as z.infer<typeof batchParams>).id, body.itemIds, req.id);
    }
  );
  app.post(
    "/download-clients/adoption/adoptions/:grabId/release",
    {
      schema: {
        params: postDownloadClientsAdoptionAdoptionsByGrabIdReleaseParamsSchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return service.release((req.params as { grabId: string }).grabId, req.id);
    }
  );
}
