import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { SESSION_COOKIE } from "./sessions.js";
import { freshPrivacyScope } from "./adultScope.js";
import type { VideoComparisonScope } from "./videoComparison.js";

/** Read-only current scope; deliberately does not call touch/validateSession or refresh metadata. */
export async function currentVideoComparisonScope(req: FastifyRequest, db: Db, acquire = false): Promise<VideoComparisonScope> {
  const actor = req.sessionUser, signed = req.cookies[SESSION_COOKIE], unsigned = signed ? req.unsignCookie(signed) : null, token = unsigned?.valid ? unsigned.value : null;
  const current = actor && token ? await db.selectFrom("sessions").innerJoin("users","users.id","sessions.user_id").select(["users.id","users.role","users.disabled_at","sessions.expires_at"]).where("sessions.token_hash","=",createHash("sha256").update(token).digest("hex")).executeTakeFirst() : null;
  if (!actor || !current || current.id !== actor.id || current.role !== actor.role || current.disabled_at !== null || current.expires_at <= nowIso()) throw new AppError(ErrorCode.FORBIDDEN,"Current comparison scope changed",403);
  if (acquire && !["admin","operator"].includes(current.role)) throw new AppError(ErrorCode.FORBIDDEN,"Current acquisition permission is unavailable",403);
  const { adult } = await freshPrivacyScope(req,db);
  return { key:createHash("sha256").update(JSON.stringify([token,current.id,current.role,adult])).digest("hex"),adult };
}
