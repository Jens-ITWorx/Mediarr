import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { readOutsideRange, readQualitySizes } from "../services/qualitySizes.js";

const limit = z.preprocess(
  (value) => (value === undefined || value === "" ? null : Number(value)),
  z.number().min(0).max(1_000_000).nullable()
);
const outsideQuery = z
  .object({
    quality: z.string().min(1).max(64),
    unit: z.enum(["GiB", "MiB/min"]),
    min: limit,
    max: limit,
  })
  .strict();

/**
 * ST033/ST034 — read-only, administrator-only views of the library's real file sizes per quality,
 * for the size-limit editor. Nothing here writes.
 */
export function registerQualitySizeRoutes(app: FastifyInstance, db: Db): void {
  app.get("/policy/quality-sizes", { schema: { tags: ["studio"] } }, async (req) => {
    requireAdmin(req);
    return { qualities: await readQualitySizes(db) };
  });

  app.get(
    "/policy/quality-sizes/outside",
    { schema: { tags: ["studio"], querystring: outsideQuery } },
    async (req) => {
      requireAdmin(req);
      return readOutsideRange(db, req.query as z.infer<typeof outsideQuery>);
    }
  );
}
