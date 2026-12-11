import type { FastifyRequest } from "fastify";
import type { Db } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";
import { currentVideoComparisonScope } from "./videoComparisonAccess.js";

/** Reuse the read-only session/role/privacy witness; it never refreshes or touches the session. */
export async function currentAdminReadScope(req: FastifyRequest, db: Db) {
  requireAdmin(req);
  return currentVideoComparisonScope(req, db);
}
