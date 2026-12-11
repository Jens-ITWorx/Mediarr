import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import {
  AppError,
  ErrorCode,
  seriesTypeSchema,
  storedSeriesMonitorModeSchema,
  type SeriesOptionsSnapshot,
} from "@mediarr/contracts";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";

async function read(
  db: Db,
  identityId: string
): Promise<{
  snapshot: SeriesOptionsSnapshot;
  options: Record<string, unknown> | null;
}> {
  const row = await db
    .selectFrom("series")
    .select("monitor_policy")
    .where("identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.series_not_found_cce9123366"), 404);
  const raw = row.monitor_policy;
  const snapshot: SeriesOptionsSnapshot = {
    domain: "series",
    identityId,
    revision: createHash("sha256").update(JSON.stringify({ identityId, raw })).digest("hex"),
    policyState: "invalid",
    seriesType: null,
    storedMonitorMode: null,
    editable: false,
  };
  if (raw === null) {
    return {
      snapshot: { ...snapshot, policyState: "default", seriesType: "standard", seasonFolder: true, editable: true },
      options: null,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    /* A historical profile ID is not JSON. */
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const options = value as Record<string, unknown>;
    const type = seriesTypeSchema.safeParse(options.seriesType);
    const mode = storedSeriesMonitorModeSchema.optional().safeParse(options.monitorMode);
    if (type.success && mode.success) {
      return {
        snapshot: {
          ...snapshot,
          policyState: "options",
          seriesType: type.data,
          storedMonitorMode: mode.data ?? null,
          seasonFolder: options.seasonFolder !== false,
          editable: true,
        },
        options,
      };
    }
  }
  const legacy = await db
    .selectFrom("quality_profiles")
    .select("id")
    .where("id", "=", raw)
    .executeTakeFirst();
  return { snapshot: { ...snapshot, policyState: legacy ? "legacy" : "invalid" }, options: null };
}

/** Coherent review read; the revision is content CAS, not an ABA-proof counter. */
export async function getSeriesOptions(db: Db, identityId: string): Promise<SeriesOptionsSnapshot> {
  if (db.isTransaction) return (await read(db, identityId)).snapshot;
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(
    async (trx) => (await read(trx, identityId)).snapshot
  );
}

/** Stored options only: config then exact-Series lock, CAS before no-op, no jobs or monitor-flag edits. */
export async function saveSeriesOptions(
  db: Db,
  identityId: string,
  expectedRevision: string,
  seriesType: NonNullable<SeriesOptionsSnapshot["seriesType"]>,
  storedMonitorMode?: NonNullable<SeriesOptionsSnapshot["storedMonitorMode"]>,
  seasonFolder?: boolean
): Promise<SeriesOptionsSnapshot> {
  return withRepresentationWrite(db, async (trx) => {
    const locked = await trx
      .updateTable("series")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (Number(locked.numUpdatedRows) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.series_not_found_cce9123366"), 404);
    const current = await read(trx, identityId);
    if (current.snapshot.revision !== expectedRevision)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.series_options_changed_reload_and_10bfd5deeb"),
        409
      );
    if (!current.snapshot.editable)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.series_policy_needs_configuration_review_9d475fbd37"),
        409
      );
    if (
      current.snapshot.seriesType === seriesType &&
      (storedMonitorMode === undefined || current.snapshot.storedMonitorMode === storedMonitorMode) &&
      (seasonFolder === undefined || current.snapshot.seasonFolder === seasonFolder)
    )
      return current.snapshot;
    const next: Record<string, unknown> = {
      ...current.options,
      seriesType,
      ...(storedMonitorMode === undefined ? {} : { monitorMode: storedMonitorMode }),
    };
    if (seasonFolder === true) delete next.seasonFolder;
    else if (seasonFolder === false) next.seasonFolder = false;
    await trx
      .updateTable("series")
      .set({
        monitor_policy: JSON.stringify(next),
        updated_at: nowIso(),
      })
      .where("identity_id", "=", identityId)
      .execute();
    return (await read(trx, identityId)).snapshot;
  });
}
