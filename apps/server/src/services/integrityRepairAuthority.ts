import { isPostgresDb, type Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { adultEnabled, adultNotFound, isPrivateCorrelation } from "./adultScope.js";
import { RepairStepRefusedError, type RepairStepContext } from "./integrityRepairExecutor.js";

/** Re-read permissions at the final mutation boundary, never trust the captured session. */
export async function assertIntegrityRepairActor(db: Db, actorId: string | null, adult: boolean) {
  const denied = () =>
    new AppError(
      ErrorCode.FORBIDDEN,
      applicationMessage("apiMessage.admin_access_required_812fc83710"),
      403
    );
  if (!actorId) throw denied();
  let query = db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", actorId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forUpdate();
  const actor = await query.executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at) throw denied();
  if (adult) {
    const permission = await db
      .selectFrom("user_permissions")
      .select("permission")
      .where("user_id", "=", actorId)
      .where("permission", "=", "adult")
      .executeTakeFirst();
    if (!permission || !(await adultEnabled(db))) throw adultNotFound();
  }
}

export const integrityRepairReviewRequired = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.the_plan_changed_concurrently_reload_fc6e1473d7"),
    409
  );

export async function assertIntegrityRepairActive<T>(
  ctx: RepairStepContext<T>,
  db: Db,
  adult: boolean
) {
  if (!ctx.assertActive || !ctx.withActiveTransaction)
    throw new RepairStepRefusedError("An active durable execution fence is required");
  ctx.signal?.throwIfAborted();
  await ctx.assertActive(db);
  await assertIntegrityRepairActor(
    db,
    ctx.actorUserId,
    adult || (await isPrivateCorrelation(db, ctx.correlationId))
  );
}
