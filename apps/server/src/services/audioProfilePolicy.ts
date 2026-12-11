import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { FastifyRequest } from "fastify";
import {
  AppError,
  ErrorCode,
  AudiobookQualityPolicySchema,
  type AudiobookQualityPolicy,
} from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { isRoleAuthorized, requireAdmin } from "../plugins/auth.js";
import { SESSION_COOKIE, validateSession } from "./sessions.js";
import { lockAudioWriteAuthority } from "./audioWriteAuthority.js";

export function audioSearchAuthority(req: FastifyRequest): (db: Db) => Promise<void> {
  const actorId = req.sessionUser?.id;
  const signed = req.cookies[SESSION_COOKIE];
  const session = signed ? req.unsignCookie(signed) : null;
  const token = session?.valid ? session.value : null;
  return async (db) => {
    const current = token ? await validateSession(db, token) : null;
    if (
      !current ||
      current.user.id !== actorId ||
      !isRoleAuthorized(current.user.role, "READ_SEARCH")
    )
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.current_search_session_is_unavailable_fe3d23af40"), 403);
  };
}

export function readAudioProfilePolicy(raw: string | null): {
  policy: AudiobookQualityPolicy | null;
  invalid: boolean;
} {
  if (raw === null) return { policy: null, invalid: false };
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 4096)
    return { policy: null, invalid: true };
  try {
    const parsed = AudiobookQualityPolicySchema.safeParse(JSON.parse(raw));
    return parsed.success
      ? { policy: parsed.data, invalid: false }
      : { policy: null, invalid: true };
  } catch {
    return { policy: null, invalid: true };
  }
}

export function audioProfileAuthority(req: FastifyRequest): (transaction: Db) => Promise<void> {
  const actor = requireAdmin(req);
  const signed = req.cookies[SESSION_COOKIE];
  const session = signed ? req.unsignCookie(signed) : null;
  const token = session?.valid ? session.value : null;
  return async (transaction) => {
    try {
      await lockAudioWriteAuthority(transaction, actor.id, token);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["55P03", "40001", "40P01"].includes(String(error.code))
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.audio_write_authority_was_busy_83ab5e87ff"),
          409
        );
      throw error;
    }
    const current = token ? await validateSession(transaction, token) : null;
    if (!current || current.user.id !== actor.id || current.user.role !== "admin")
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.current_administrator_session_is_unavailable_e481d35e45"), 403);
    const enabled = await transaction
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", "runtime.denyAllSideEffects")
      .where("value", "=", "0")
      .executeTakeFirst();
    if (!enabled)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.current_runtime_policy_denies_audiobook_7fd6979891"),
        403
      );
  };
}
