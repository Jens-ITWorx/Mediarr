import { successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  AppError,
  ErrorCode,
  AudiobookDesiredAssignmentValuesSchema,
  AudiobookDesiredReconfigurationReviewSchema,
  AudiobookDesiredReconfigurationWriteSchema,
  type AudiobookDesiredAssignmentValues,
  type AudiobookDesiredReconfigurationReview,
} from "@mediarr/contracts";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import {
  AudiobookDesiredAssignmentError,
  getAudiobookEditionIdentityMetadata,
  inspectAudiobookJobsForReadiness,
  lockAudiobookImportParents,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { containWritablePath } from "@mediarr/storage";
import { lockCustomFormats } from "@mediarr/release-engine";
import type { Runtime } from "./runtime.js";
import {
  readAudiobookDesiredEffectivePolicy,
  reviewAudiobookDesiredSettings,
} from "./audiobookDesiredSettings.js";
import { reviewAudiobookDesiredReadiness } from "./audiobookDesiredReadiness.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.audiobook_desired_reconfiguration_evidence_changed_90657d6697"),
    409
  );
const invalid = () =>
  new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_audiobook_desired_reconfiguration_e9870c7d04"), 400);

function assignmentError(error: unknown): never {
  if (error instanceof AudiobookDesiredAssignmentError)
    throw new AppError(
      error.statusCode === 404
        ? ErrorCode.NOT_FOUND
        : error.statusCode === 400
          ? ErrorCode.VALIDATION_FAILED
          : ErrorCode.CONFLICT,
      error.message,
      error.statusCode
    );
  throw error;
}

function audioRoot(runtime: Runtime) {
  const root = runtime.workbench
    .roots()
    .find((entry) => entry.kind === "library" && entry.domain === "audiobook");
  if (!root || !path.isAbsolute(root.path)) throw conflict();
  return root;
}

async function writableCandidate(runtime: Runtime, libraryRoot: string): Promise<boolean> {
  try {
    await containWritablePath(libraryRoot, [audioRoot(runtime)]);
    return true;
  } catch {
    return false;
  }
}

async function inspect(
  db: Db,
  runtime: Runtime,
  editionId: string,
  query: Partial<AudiobookDesiredAssignmentValues> = {}
) {
  const snapshot = await readAudiobookDesiredAssignment(db, editionId);
  const settings = await reviewAudiobookDesiredSettings(db, runtime, editionId, query);
  const readiness = await reviewAudiobookDesiredReadiness(db, editionId);
  const jobs = await inspectAudiobookJobsForReadiness(db, editionId);
  const policy = await readAudiobookDesiredEffectivePolicy(db, settings.assignment);
  const observe = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "runtime.denyAllSideEffects")
    .executeTakeFirst();
  const writable = await writableCandidate(runtime, settings.libraryRoot);
  const jobHistoryRevision = digest(jobs);
  const reason = !readiness.populated
    ? "Audiobook material is not populated."
    : !readiness.editable
      ? "Audiobook material or its history is unsettled."
      : policy.archived
        ? "The selected Audio profile is archived."
        : !writable
          ? "The selected Audiobook library root is not physically writable."
          : observe?.value !== "0"
            ? "Current runtime policy does not allow desired settings changes."
            : null;
  const evidence = {
    scope: "audiobook-populated-desired-reconfiguration-v1",
    editionId,
    sourceRevision: snapshot.revision,
    source: snapshot.source,
    assignment: snapshot.assignment,
    settingsRevision: settings.revision,
    settingsPolicyRevision: settings.policyRevision,
    settingsRootRevision: settings.rootRevision,
    effectivePolicyRevision: policy.policyRevision,
    archived: policy.archived,
    readinessRevision: readiness.revision,
    materialRevision: readiness.materialRevision,
    populated: readiness.populated,
    editable: readiness.editable,
    blockers: readiness.blockers,
    jobHistoryRevision,
    writable,
    observeAllowed: observe?.value === "0",
  };
  const review = {
    version: 1 as const,
    purpose: "populated-desired-settings" as const,
    settings,
    readiness: {
      populated: readiness.populated,
      editable: readiness.editable,
      blockers: readiness.blockers.slice(0, 32),
      revision: readiness.revision,
      materialRevision: readiness.materialRevision,
    },
    jobHistoryRevision,
    canSave: reason === null,
    reason,
    revision: digest(evidence),
  };
  return {
    value: AudiobookDesiredReconfigurationReviewSchema.parse({ ...review,
      reasonMessage: !readiness.populated ? successDescriptor("successMessage.desired.audiobookNotPopulated")
        : !readiness.editable ? successDescriptor("successMessage.desired.audiobookUnsettled")
        : policy.archived ? successDescriptor("successMessage.desired.archivedAudioProfile")
        : !writable ? successDescriptor("successMessage.desired.audiobookRootNotWritable")
        : observe?.value !== "0" ? successDescriptor("successMessage.desired.runtimeSettingsDenied") : undefined,
    }),
    snapshot,
    readiness,
    jobs,
    policy,
    writable,
    observeAllowed: observe?.value === "0",
  };
}

export async function reviewAudiobookDesiredReconfiguration(
  db: Db,
  runtime: Runtime,
  editionId: string,
  query: Partial<AudiobookDesiredAssignmentValues> = {}
): Promise<AudiobookDesiredReconfigurationReview> {
  if (
    !UUID.test(editionId) ||
    !AudiobookDesiredAssignmentValuesSchema.partial().safeParse(query).success
  )
    throw invalid();
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw conflict();
    try {
      return (await inspect(db, runtime, editionId, query)).value;
    } catch (error) {
      assignmentError(error);
    }
  }
  const transaction = db.transaction();
  try {
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => (await inspect(trx, runtime, editionId, query)).value);
  } catch (error) {
    assignmentError(error);
  }
}

export async function saveAudiobookDesiredReconfiguration(
  db: Db,
  runtime: Runtime,
  editionId: string,
  input: unknown,
  actorId: string,
  authorize: (trx: Db) => Promise<void>
): Promise<AudiobookDesiredReconfigurationReview> {
  const parsed = AudiobookDesiredReconfigurationWriteSchema.safeParse(input);
  if (
    !UUID.test(editionId) ||
    !UUID.test(actorId) ||
    !parsed.success ||
    typeof authorize !== "function"
  )
    throw invalid();
  const assignment = AudiobookDesiredAssignmentValuesSchema.parse(parsed.data.assignment);
  const transaction = db.transaction();
  try {
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await lockAudiobookImportParents(trx, editionId);
      const identityRevision = digest(await getAudiobookEditionIdentityMetadata(trx, editionId));
      const before = await readAudiobookDesiredAssignment(trx, editionId);
      const first = await inspect(trx, runtime, editionId, assignment);
      if (first.value.revision !== parsed.data.expectedRevision || !first.value.canSave)
        throw conflict();

      const priorDefault =
        before.assignment.qualityProfileId === null
          ? await trx
              .selectFrom("quality_profiles")
              .select("id")
              .orderBy("created_at")
              .executeTakeFirst()
          : null;
      await lockCustomFormats(trx);
      await lockQualityProfileReferences(trx, [
        before.assignment.qualityProfileId,
        priorDefault?.id,
        first.policy.policy.profileId,
      ]);
      const lockRoot = async (id: string | null) => {
        if (id === null) return;
        const row = await trx
          .updateTable("root_folders")
          .set({ id: sql.ref("id") })
          .where("id", "=", id)
          .where("domain", "=", "audiobook")
          .returning("id")
          .executeTakeFirst();
        if (!row) throw conflict();
      };
      await lockRoot(before.assignment.rootFolderId);
      await lockRoot(assignment.rootFolderId);

      const verifyBeforeSave = async () => {
        const current = await inspect(trx, runtime, editionId, assignment);
        if (
          current.value.revision !== parsed.data.expectedRevision ||
          !current.value.canSave ||
          digest(await getAudiobookEditionIdentityMetadata(trx, editionId)) !== identityRevision
        )
          throw conflict();
        return current;
      };
      const verifyAfterSave = async (savedRevision: string, sequence: number) => {
        const currentAssignment = await readAudiobookDesiredAssignment(trx, editionId);
        const current = await inspect(trx, runtime, editionId, assignment);
        if (
          !current.value.canSave ||
          current.readiness.materialRevision !== first.readiness.materialRevision ||
          current.value.jobHistoryRevision !== first.value.jobHistoryRevision ||
          currentAssignment.source !== "desired" ||
          currentAssignment.revision !== savedRevision ||
          currentAssignment.sequence !== sequence ||
          JSON.stringify(currentAssignment.assignment) !== JSON.stringify(assignment) ||
          current.policy.policyRevision !== first.policy.policyRevision ||
          current.value.settings.rootRevision !== first.value.settings.rootRevision ||
          current.value.settings.policyRevision !== first.value.settings.policyRevision ||
          digest(await getAudiobookEditionIdentityMetadata(trx, editionId)) !== identityRevision
        )
          throw conflict();
        return current;
      };

      let grantCount = 0;
      let ownSaved: Awaited<ReturnType<typeof readAudiobookDesiredAssignment>> | undefined;
      let afterSave: Awaited<ReturnType<typeof inspect>> | undefined;
      const fencedAuthorize = async (currentTrx: Db) => {
        if (++grantCount === 1) {
          await verifyBeforeSave();
          await authorize(currentTrx);
          await verifyBeforeSave();
          return;
        }
        if (!ownSaved) {
          ownSaved = await readAudiobookDesiredAssignment(trx, editionId);
          if (
            ownSaved.source !== "desired" ||
            ownSaved.sequence !== before.sequence + 1 ||
            JSON.stringify(ownSaved.assignment) !== JSON.stringify(assignment)
          )
            throw conflict();
        }
        await verifyAfterSave(ownSaved.revision, ownSaved.sequence);
        await authorize(currentTrx);
        afterSave = await verifyAfterSave(ownSaved.revision, ownSaved.sequence);
      };
      const saved = await saveAudiobookDesiredAssignment(
        trx,
        editionId,
        { expectedRevision: before.revision, assignment },
        fencedAuthorize
      );
      if (
        saved.source !== "desired" ||
        JSON.stringify(saved.assignment) !== JSON.stringify(assignment)
      )
        throw conflict();

      const changed =
        before.source !== "desired" ||
        JSON.stringify(before.assignment) !== JSON.stringify(assignment);
      if (!changed) {
        if (grantCount !== 1 || saved.revision !== before.revision) throw conflict();
        return (await inspect(trx, runtime, editionId, assignment)).value;
      }
      if (grantCount !== 2 || !afterSave || !ownSaved || saved.revision !== ownSaved.revision)
        throw conflict();

      const eventId = randomUUID();
      const occurredAt = nowIso();
      const resourceRef = `audiobook-edition:${editionId}`;
      const payload = JSON.stringify({
        actorId,
        editionId,
        beforeRevision: before.revision,
        afterRevision: saved.revision,
        before: {
          qualityProfileId: before.assignment.qualityProfileId,
          rootFolderId: before.assignment.rootFolderId,
          audioTarget: before.assignment.audioTarget,
        },
        after: {
          qualityProfileId: assignment.qualityProfileId,
          rootFolderId: assignment.rootFolderId,
          audioTarget: assignment.audioTarget,
        },
      });
      await trx
        .insertInto("events")
        .values({
          id: eventId,
          type: "audiobook.desired-reconfiguration.saved",
          occurred_at: occurredAt,
          correlation_id: null,
          resource_ref: resourceRef,
          job_id: null,
          payload,
        })
        .execute();

      await authorize(trx);
      const final = await verifyAfterSave(saved.revision, saved.sequence);
      const event = await trx
        .selectFrom("events")
        .select("id")
        .where("id", "=", eventId)
        .where("type", "=", "audiobook.desired-reconfiguration.saved")
        .where("occurred_at", "=", occurredAt)
        .where("correlation_id", "is", null)
        .where("resource_ref", "=", resourceRef)
        .where("job_id", "is", null)
        .where("payload", "=", payload)
        .executeTakeFirst();
      if (!event || final.snapshot.revision !== saved.revision) throw conflict();
      return final.value;
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["40001", "40P01", "55P03"].includes(String(error.code))
    )
      throw conflict();
    assignmentError(error);
  }
}
