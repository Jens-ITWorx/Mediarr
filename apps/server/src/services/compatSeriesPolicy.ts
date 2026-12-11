import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode, storedSeriesMonitorModeSchema } from "@mediarr/contracts";
import { lockQualityProfileReferences, nowIso, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { resolveCompatQualityProfile } from "./compat.js";

/** Resolve the actual row, not just a potentially stale numeric compatibility mapping. */
export const resolveSeriesCompatQualityProfile = resolveCompatQualityProfile;

function isOptionsPolicy(raw: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const policy = value as Record<string, unknown>;
  return (
    (policy.seriesType === undefined ||
      ["standard", "daily", "anime"].includes(policy.seriesType as string)) &&
    storedSeriesMonitorModeSchema.optional().safeParse(policy.monitorMode).success &&
    (policy.monitorSpecials === undefined || typeof policy.monitorSpecials === "boolean")
  );
}

/** Native options and legacy quality IDs share this old column. Never replace options with an ID. */
export async function applySeriesCompatQualityProfile(
  db: Db,
  identityId: string,
  compatProfileId: number
): Promise<void> {
  await withRepresentationWrite(db, async (trx) => {
    const lock = await trx
      .updateTable("series")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (Number(lock.numUpdatedRows) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.series_not_found_cce9123366"), 404);
    const requested = await resolveSeriesCompatQualityProfile(trx, compatProfileId);
    const current = await trx
      .selectFrom("series")
      .select("monitor_policy")
      .where("identity_id", "=", identityId)
      .executeTakeFirstOrThrow();
    if (current.monitor_policy !== null) {
      if (isOptionsPolicy(current.monitor_policy)) return;
      const legacy = await trx
        .selectFrom("quality_profiles")
        .select("id")
        .where("id", "=", current.monitor_policy)
        .executeTakeFirst();
      if (!legacy)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.series_monitor_policy_is_invalid_9c1ef072b8"),
          409
        );
    }
    if (current.monitor_policy === requested) return;
    await lockQualityProfileReferences(trx, [requested]);
    await trx
      .updateTable("series")
      .set({ monitor_policy: requested, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
  });
}
