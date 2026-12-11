import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import {
  AppError,
  ErrorCode,
  MusicRenditionDesiredAssignmentValuesSchema,
  musicRenditionAcquisitionTargetSchema,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import type { Runtime } from "./runtime.js";
import { reviewMusicRenditionDesiredCandidate } from "./musicRenditionDesiredCandidate.js";
import {
  captureMusicRenditionDesiredMaterial,
  MusicRenditionDesiredMaterialError,
} from "./musicRenditionDesiredMaterial.js";
import { inspectMusicRenditionDesiredPendingHistory } from "./musicRenditionDesiredPendingHistory.js";

const selectionSchema = MusicRenditionDesiredAssignmentValuesSchema.partial().strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_desired_assessment_requires_review_db47f1a1f0"), 409);
const settingKey = "runtime.denyAllSideEffects";
const maxBlockers = 32;

/** Private read-only composition; this result grants no save, acquisition, or file authority. */
export async function assessMusicRenditionDesired(
  db: Db,
  runtime: Pick<Runtime, "workbench">,
  rawTarget: unknown,
  rawSelection: unknown = {}
) {
  const parsedTarget = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  const parsedSelection = selectionSchema.safeParse(rawSelection);
  if (
    !parsedTarget.success ||
    !parsedSelection.success ||
    Object.values(parsedSelection.data).some((value) => value === undefined)
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_desired_assessment_input_22fe75b34c"), 400);

  // Zod parsing creates detached data before any awaited database or runtime work.
  const target = parsedTarget.data;
  const selection = parsedSelection.data;
  const read = async (trx: Db) => {
    if (!(await hasConsistentReadIsolation(trx))) throw conflict();

    const candidate = await reviewMusicRenditionDesiredCandidate(trx, runtime, target, selection);
    const material = await captureMusicRenditionDesiredMaterial(trx, target);
    const history = await inspectMusicRenditionDesiredPendingHistory(trx, target);
    const setting = await trx
      .selectFrom("app_settings")
      .select([
        sql<
          string | null
        >`case when ${isPostgresDb(trx) ? sql`true` : sql`typeof(value) = 'text'`} and ${isPostgresDb(trx) ? sql`octet_length(value)` : sql`length(cast(value as blob))`} <= 64 then value else null end`.as(
          "value"
        ),
        sql<number>`case when ${isPostgresDb(trx) ? sql`true` : sql`typeof(value) = 'text'`} and ${isPostgresDb(trx) ? sql`octet_length(value)` : sql`length(cast(value as blob))`} <= 64 then 1 else 0 end`.as(
          "valid"
        ),
      ])
      .where("key", "=", settingKey)
      .executeTakeFirst();
    if (setting && setting.valid !== 1) throw conflict();

    const denyAllValue = setting?.value ?? null;
    const observeAllowed = denyAllValue === "0";
    const configCompatible = candidate.compatible;
    const blockers = new Set<string>(history.blockers);
    if (!configCompatible) blockers.add("candidate-incompatible");
    if (!candidate.writable) blockers.add("candidate-root-unavailable");
    if (!material.settled) blockers.add("material-requires-review");
    if (material.counts.mappings === 0) blockers.add("material-not-populated");
    if (material.counts.unmapped > 0) blockers.add("material-incomplete");
    if (!history.settled && history.blockers.length === 0) blockers.add("history-requires-review");
    if (!observeAllowed) blockers.add("observe-denied");

    const allBlockers = [...blockers].sort();
    const boundedBlockers = allBlockers.slice(0, maxBlockers);
    if (allBlockers.length > maxBlockers)
      boundedBlockers[maxBlockers - 1] = "additional-review-required";
    const settled =
      configCompatible &&
      candidate.writable &&
      observeAllowed &&
      material.settled &&
      material.counts.mappings > 0 &&
      material.counts.unmapped === 0 &&
      history.settled;
    const evidence = {
      version: 1 as const,
      target,
      candidate,
      material,
      history,
      denyAllSetting: denyAllValue,
      observeAllowed,
      readOnly: true as const,
      settled,
      configCompatible,
      blockers: boundedBlockers,
    };
    return { ...evidence, revision: digest(evidence) };
  };

  try {
    if (db.isTransaction) return await read(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    if (error instanceof AppError || error instanceof MusicRenditionDesiredMaterialError)
      throw error;
    // The underlying readers can surface driver errors; never return SQL or physical paths.
    throw conflict();
  }
}
