import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { ADULT_ROOT_ID, privacyScope } from "../services/adultScope.js";
import { readRecycleBinOverview } from "../services/recycleBinOverview.js";
import type { Runtime } from "../services/runtime.js";

/**
 * FE117 — read-only recycle bin overview for the Storage page: size, oldest item and when the
 * existing daily purge may remove each item. Restoring goes through the existing guarded
 * `POST /operations/undo`; this module adds no mutation.
 */
export function registerRecycleBinRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/storage/recycle-bin", { schema: { tags: ["storage"] } }, async (req) => {
    requireAdmin(req);
    const adultRoot = runtime.workbench.roots().find((root) => root.id === ADULT_ROOT_ID)?.path ?? null;
    return readRecycleBinOverview(db, { adultRoot, adultAllowed: (await privacyScope(req, db)).adult });
  });
}
