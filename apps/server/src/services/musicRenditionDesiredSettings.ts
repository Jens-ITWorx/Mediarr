import { successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  MusicRenditionDesiredAssignmentValuesSchema,
  musicRenditionAcquisitionTargetSchema,
  musicRenditionDesiredSettingsReviewSchema,
  musicRenditionDesiredSettingsWriteSchema,
  type MusicRenditionDesiredSettingsReview,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { withMusicRepresentationWrite, MusicRepresentationWriteError } from "@mediarr/domain";
import { assertCapability, EffectCapabilityError } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import {
  MusicRenditionDesiredAssignmentError,
  saveMusicRenditionDesiredAssignment,
} from "@mediarr/soulseek";
import type { Runtime } from "./runtime.js";
import { reviewMusicRenditionDesiredCandidate } from "./musicRenditionDesiredCandidate.js";

type Target = z.infer<typeof musicRenditionAcquisitionTargetSchema>;
type SettingsRuntime = Pick<Runtime, "workbench" | "authorizeDatabaseMutation" | "events">;
const operation = "music.rendition.desired-assignment.edit";
const selectionSchema = MusicRenditionDesiredAssignmentValuesSchema.partial().strict();
const maxOptions = 64;
const runtimeDenied = "Desired Music editing is disabled in the current runtime mode";
// Lock/serialization contention is retryable review work, never an internal error.
const retryableCodes = new Set(["40001", "40P01", "55P03", "SQLITE_BUSY"]);
// Restarting the server invalidates outstanding reviews; no review state is written to the database.
const reviewKey = randomBytes(32);
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.desired_music_settings_changed_reload_a04a33c839"),
    409
  );
const token = (review: Omit<MusicRenditionDesiredSettingsReview, "reviewToken">) =>
  createHmac("sha256", reviewKey).update(JSON.stringify(review)).digest("hex");

function bounded(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const storage = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) = 'text'`;
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${storage} and ${bytes} <= ${max} then ${ref} else null end`;
}

async function authority(db: Db, runtime: SettingsRuntime, actorUserId: string) {
  let query = db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", actorUserId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const check = async () => {
    const actor = await query.executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at !== null)
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  };
  await check();
  const grant = await runtime.authorizeDatabaseMutation(db, operation);
  if (!grant) throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  assertCapability(grant, "DB_MUTATE", operation);
  await check();
}

async function options(db: Db, table: "representation_profiles" | "root_folders") {
  const label = table === "root_folders" ? "label" : "name";
  const rows = await db
    .selectFrom(table)
    .select([bounded(db, "id", 36).as("id"), bounded(db, label, 320).as("label")])
    .where("domain", "=", "music")
    .orderBy(label)
    .orderBy("id")
    .limit(maxOptions + 1)
    .execute();
  // A malformed catalog row is unreadable configuration, never a silently hidden option.
  const parsed = z
    .array(z.strictObject({ id: z.string().uuid(), label: z.string().min(1).max(320) }))
    .safeParse(rows.slice(0, maxOptions));
  if (!parsed.success) throw conflict();
  return { values: parsed.data, truncated: rows.length > maxOptions };
}

async function read(
  db: Db,
  runtime: SettingsRuntime,
  target: Target,
  actorUserId: string,
  selection: z.infer<typeof selectionSchema>
): Promise<MusicRenditionDesiredSettingsReview> {
  const candidate = await reviewMusicRenditionDesiredCandidate(db, runtime, target, selection);
  const profiles = await options(db, "representation_profiles");
  const roots = await options(db, "root_folders");
  let reason = candidate.reason;
  let reasonMessage = !candidate.compatible ? successDescriptor("successMessage.desired.musicPolicyConflict")
    : !candidate.writable ? successDescriptor("successMessage.desired.musicRootUnavailable") : undefined;
  try {
    await authority(db, runtime, actorUserId);
  } catch (error) {
    if (error instanceof AppError && error.code === ErrorCode.FORBIDDEN) throw error;
    if (!(error instanceof AppError) && !(error instanceof EffectCapabilityError)) throw error;
    reason = runtimeDenied;
    reasonMessage = successDescriptor("successMessage.desired.musicEditingDenied");
  }
  const review = {
    version: 1 as const,
    actorUserId,
    target,
    snapshot: candidate.snapshot,
    assignment: candidate.assignment,
    profile: { id: candidate.profile.id, label: candidate.profile.name },
    root: candidate.root,
    quality: candidate.quality,
    profileOptions: profiles.values,
    profileOptionsTruncated: profiles.truncated,
    rootOptions: roots.values,
    rootOptionsTruncated: roots.truncated,
    editable: reason === null && candidate.compatible && candidate.writable,
    reason,
    candidateRevision: candidate.revision,
  };
  return musicRenditionDesiredSettingsReviewSchema.parse({ ...review, reviewToken: token(review), reasonMessage });
}

function failure(error: unknown): never {
  if (error instanceof AppError) throw error;
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (retryableCodes.has(code)) throw conflict();
  if (error instanceof EffectCapabilityError)
    throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  if (error instanceof MusicRenditionDesiredAssignmentError && error.statusCode === 404)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_rendition_not_found_8685870854"), 404);
  if (
    error instanceof MusicRenditionDesiredAssignmentError ||
    error instanceof MusicRepresentationWriteError
  )
    throw conflict();
  throw error;
}

/** Read-only candidate review; it never saves wishes or touches prepared material. */
export async function reviewMusicRenditionDesiredSettings(
  db: Db,
  runtime: SettingsRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawSelection: unknown = {}
) {
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  const selection = selectionSchema.safeParse(rawSelection);
  if (
    !target.success ||
    !selection.success ||
    !z.string().uuid().safeParse(actorUserId).success ||
    Object.values(selection.data).some((value) => value === undefined)
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_desired_music_settings_review_174b88a048"), 400);
  try {
    if (db.isTransaction) {
      if (!(await hasConsistentReadIsolation(db))) throw conflict();
      return await read(db, runtime, target.data, actorUserId, selection.data);
    }
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute((trx) => read(trx, runtime, target.data, actorUserId, selection.data));
  } catch (error) {
    failure(error);
  }
}

/** Saves one reviewed wish under the representation write fence with a committed audit event. */
export async function saveMusicRenditionDesiredSettings(
  db: Db,
  runtime: SettingsRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  if (db.isTransaction) throw conflict();
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  const change = musicRenditionDesiredSettingsWriteSchema.safeParse(rawChange);
  if (
    !target.success ||
    !change.success ||
    target.data.editionId !== change.data.editionId ||
    !z.string().min(1).max(256).safeParse(correlationId).success
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_desired_music_settings_write_3cecfe6074"), 400);
  const write = change.data;
  const matches = (review: MusicRenditionDesiredSettingsReview) =>
    review.snapshot.revision === write.expectedRevision &&
    review.candidateRevision === write.expectedCandidateRevision &&
    timingSafeEqual(Buffer.from(review.reviewToken, "hex"), Buffer.from(write.reviewToken, "hex"));
  const current = await reviewMusicRenditionDesiredSettings(
    db,
    runtime,
    target.data,
    actorUserId,
    write.assignment
  );
  if (!matches(current)) throw conflict();
  if (!current.editable)
    throw new AppError(
      current.reason === runtimeDenied ? ErrorCode.EFFECT_DENIED : ErrorCode.CONFLICT,
      current.reason ?? "Desired Music settings are unavailable",
      current.reason === runtimeDenied ? 503 : 409
    );
  let event: DomainEvent | undefined;
  try {
    const saved = await withMusicRepresentationWrite(
      db,
      {
        albumId: target.data.albumIdentityId,
        editionId: target.data.editionId,
        representationId: target.data.representationId,
      },
      async (trx) => {
        const admitted = await read(trx, runtime, target.data, actorUserId, write.assignment);
        if (!matches(admitted) || !admitted.editable) throw conflict();
        let checked = false;
        const snapshot = await saveMusicRenditionDesiredAssignment(
          trx,
          target.data,
          { expectedRevision: write.expectedRevision, assignment: write.assignment },
          async (connection) => {
            await authority(connection, runtime, actorUserId);
            // The reviewed candidate binds the pre-write snapshot; later calls only refresh authority.
            if (checked) return;
            checked = true;
            const fresh = await read(
              connection,
              runtime,
              target.data,
              actorUserId,
              write.assignment
            );
            if (!matches(fresh) || !fresh.editable) throw conflict();
          }
        );
        await authority(trx, runtime, actorUserId);
        event = await new EventLog(trx).append("music.rendition.desired-assignment.saved", {
          resourceRef: `music-rendition:${target.data.representationId}`,
          correlationId,
          payload: {
            actorUserId,
            target: target.data,
            reviewedRevision: write.expectedRevision,
            candidateRevision: write.expectedCandidateRevision,
            revision: snapshot.revision,
            assignment: snapshot.assignment,
          },
        });
        return snapshot;
      }
    );
    if (event) await runtime.events.publishCommitted(event).catch(() => undefined);
    return saved;
  } catch (error) {
    failure(error);
  }
}
