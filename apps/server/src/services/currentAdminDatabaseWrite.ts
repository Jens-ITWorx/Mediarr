import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { assertCapability } from "@mediarr/effects";
import { requireAdmin } from "../plugins/auth.js";
import { REVIEW_DELUGE_REJECTION } from "../effects/observeConfigImport.js";
import { ARR_PROFILE_ROOTS_APPLY, ARR_QUALITY_BASES_APPLY, DAILY_SERVICES_APPLY, PREPARE_DELUGE_REPLACEMENT, PREPARE_DELUGE_VIDEO_LABELS, PREPARE_DOWNLOAD_PATH_MAPPINGS, PREPARE_EMPTY_MOVIE_ROOT, PROWLARR_CREDENTIALS_APPLY, REGISTRATION_ROOT_APPLY } from "../effects/observeConfigImport.js";
import { SESSION_COOKIE, validateSession } from "./sessions.js";
import { lockWriteAuthority } from "./writeAuthority.js";
import type { Runtime } from "./runtime.js";
import { adultNotFound, freshPrivacyScope, isAdultRef } from "./adultScope.js";

/** Current authority, held by the owning metadata transaction through commit. */
export function currentAdminDatabaseWrite(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">,
  operation: string,
  resourceRef?: string
): (transaction: Db) => Promise<void> {
  return currentAdminWrite(req, runtime, operation, resourceRef, false);
}

/** The single Observe-capable native-basis append operation, still fenced by current authority. */
export function currentAdminArrQualityBasisWrite(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminWrite(req, runtime, ARR_QUALITY_BASES_APPLY, undefined, true);
}

export function currentAdminArrPolicyRepair(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  const authorize = currentAdminWrite(req, runtime, "migration.arr.apply", undefined, true);
  return async (transaction) => {
    await authorize(transaction);
    const observe = await transaction.selectFrom("app_settings").select("value")
      .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
    if (observe?.value !== "1")
      throw new AppError(ErrorCode.EFFECT_DENIED, "Scoped Arr repair requires Observe.", 503);
  };
}

export function currentAdminArrProfileRoots(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, ARR_PROFILE_ROOTS_APPLY);
}

export function currentAdminRegistrationRoot(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, REGISTRATION_ROOT_APPLY);
}

export function currentAdminDailyServices(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, DAILY_SERVICES_APPLY);
}

/** A pre-cutover acknowledgement only. Ordinary Attention actions stay denied under Observe. */
export function currentAdminDelugeRejectionReview(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
) {
  const authorize = currentAdminWrite(req, runtime, REVIEW_DELUGE_REJECTION, undefined, true);
  return async (trx: Db) => {
    await authorize(trx);
    let query = trx.selectFrom("app_settings").select(["key", "value"])
      .where("key", "in", ["runtime.denyAllSideEffects", "migration.takeover.state"]);
    if (isPostgresDb(trx)) query = query.forShare().noWait();
    const settings = await query.execute();
    const flag = settings.find(row => row.key === "runtime.denyAllSideEffects")?.value;
    const takeover = settings.find(row => row.key === "migration.takeover.state")?.value;
    let mode: unknown = "observe";
    if (takeover !== undefined) {
      try { mode = JSON.parse(takeover)?.mode; } catch { mode = null; }
    }
    if (flag !== "1" || (mode !== "observe" && mode !== "shadow"))
      throw new AppError(ErrorCode.EFFECT_DENIED, "This review requires Observe or Shadow.", 503);
  };
}

export function currentAdminPrepareDownloadPaths(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminWrite(req, runtime, PREPARE_DOWNLOAD_PATH_MAPPINGS, undefined, true);
}

export function currentAdminPrepareDelugeVideoLabels(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, PREPARE_DELUGE_VIDEO_LABELS);
}

export function currentAdminPrepareDelugeReplacement(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, PREPARE_DELUGE_REPLACEMENT);
}

export function currentAdminProwlarrCredentialsWrite(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, PROWLARR_CREDENTIALS_APPLY);
}

export function currentAdminPrepareEmptyMovieRoot(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">,
  resourceRef: string
): (transaction: Db) => Promise<void> {
  return currentAdminObserveWrite(req, runtime, PREPARE_EMPTY_MOVIE_ROOT, resourceRef);
}

function currentAdminObserveWrite(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">,
  op: string,
  resourceRef?: string
) {
  const authorize = currentAdminWrite(req, runtime, op, resourceRef, true);
  return async (trx: Db) => {
    await authorize(trx);
    const settings = await trx.selectFrom("app_settings").select(["key", "value"])
      .where("key", "in", ["runtime.denyAllSideEffects", "migration.takeover.state"]).execute();
    const flag = settings.find(row => row.key === "runtime.denyAllSideEffects")?.value;
    const takeover = settings.find(row => row.key === "migration.takeover.state")?.value;
    if (flag !== "1" || (takeover !== undefined && JSON.parse(takeover)?.mode !== "observe"))
      throw new AppError(ErrorCode.EFFECT_DENIED, "This preparation requires Observe.", 503);
  };
}

function currentAdminWrite(
  req: Parameters<typeof requireAdmin>[0],
  runtime: Pick<Runtime, "authorizeDatabaseMutation">,
  operation: string,
  resourceRef: string | undefined,
  allowObserve: boolean
): (transaction: Db) => Promise<void> {
  const actor = requireAdmin(req);
  const signed = req.cookies[SESSION_COOKIE];
  const unsigned = signed ? req.unsignCookie(signed) : null;
  const token = unsigned?.valid ? unsigned.value : null;
  const message = () => applicationMessage("apiMessage.current_authority_is_unavailable_d7c78ee959", { apiValue0: operation });
  return async (trx) => {
    if (!trx.isTransaction) throw new Error("Current database authority requires an owning transaction");
    try {
      // SQLite must acquire its writer before taking any authority snapshot; no stored value changes.
      if (!isPostgresDb(trx)) await trx.updateTable("app_settings")
        .set({ value: sql<string>`value` }).where("key", "=", "runtime.denyAllSideEffects").execute();
      await lockWriteAuthority(trx, actor.id, token, operation);
      if (isAdultRef(resourceRef) && isPostgresDb(trx)) {
        await trx.selectFrom("app_settings").select("key").where("key", "=", "adult.enabled").forShare().noWait().execute();
        await trx.selectFrom("user_permissions").select("permission").where("user_id", "=", actor.id)
          .where("permission", "=", "adult").forShare().noWait().execute();
      }
      const check = async () => {
        const session = token ? await validateSession(trx, token) : null;
        if (!session || session.user.id !== actor.id || session.user.role !== "admin")
          throw new AppError(ErrorCode.FORBIDDEN, message(), 403);
        req.sessionUser = session.user;
        if (isAdultRef(resourceRef) && !(await freshPrivacyScope(req, trx)).adult) throw adultNotFound();
        const setting = await trx.selectFrom("app_settings").select("value")
          .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
        if (setting?.value !== "0" && !(allowObserve && setting?.value === "1")) throw new AppError(ErrorCode.EFFECT_DENIED, message(), 503);
      };
      await check();
      const grant = await runtime.authorizeDatabaseMutation(trx, operation);
      await check();
      if (!grant) throw new AppError(ErrorCode.EFFECT_DENIED, message(), 503);
      assertCapability(grant, "DB_MUTATE", operation);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error &&
        ["55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(String(error.code)))
        throw new AppError(ErrorCode.CONFLICT, message(), 409);
      throw error;
    }
  };
}
