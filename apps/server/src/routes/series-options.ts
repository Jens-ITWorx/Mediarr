import { seriesOptionsParamsSchema, seriesOptionsSaveSchema } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { getSeriesOptions, saveSeriesOptions } from "../services/series-options.js";

export function registerSeriesOptionsRoutes(app: FastifyInstance, db: Db): void {
  const schema = { params: seriesOptionsParamsSchema, tags: ["library"] };
  app.get("/library/series/:id/options", { schema }, (req) =>
    getSeriesOptions(db, (req.params as { id: string }).id)
  );
  app.put(
    "/library/series/:id/options",
    { schema: { ...schema, body: seriesOptionsSaveSchema } },
    (req) => {
      requireAdmin(req);
      const { expectedRevision, seriesType, storedMonitorMode, seasonFolder } = req.body as ReturnType<
        typeof seriesOptionsSaveSchema.parse
      >;
      return saveSeriesOptions(
        db,
        (req.params as { id: string }).id,
        expectedRevision,
        seriesType,
        storedMonitorMode,
        seasonFolder
      );
    }
  );
}
