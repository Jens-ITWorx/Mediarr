import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  isPostgresDb,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  sql,
  type Db,
} from "@mediarr/database";
import {
  AudiobookDesiredAssignmentError,
  getAudiobookEditionIdentityMetadata,
  lockAudiobookImportParents,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { loadAudiobookSearchPolicy } from "./audiobookSearchPolicy.js";
import { lockCustomFormats } from "@mediarr/release-engine";
import { PROFILE_ARCHIVE_PREFIX } from "../routes/profileArchive.js";
import { hasAudiobookJobHistory } from "./audiobookJobHistory.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.audiobook_edition_or_audio_policy_14bb4b3d8b"),
    409
  );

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

async function editionSnapshot(db: Db, editionId: string) {
  const identity = await getAudiobookEditionIdentityMetadata(db, editionId);
  const row = await db
    .selectFrom("audiobook_editions")
    .select([
      "updated_at",
      sql<
        string | null
      >`case when ${isPostgresDb(db) ? sql`octet_length(quality_profile_id)` : sql`length(cast(quality_profile_id as blob))`} <= 36 then quality_profile_id else null end`.as(
        "profileId"
      ),
      sql<number>`case when quality_profile_id is null or ${isPostgresDb(db) ? sql`octet_length(quality_profile_id)` : sql`length(cast(quality_profile_id as blob))`} = 36 then 1 else 0 end`.as(
        "valid"
      ),
    ])
    .where("identity_id", "=", editionId)
    .executeTakeFirstOrThrow();
  if (row.valid !== 1 || !Number.isFinite(Date.parse(row.updated_at))) throw conflict();
  const representation = await db
    .selectFrom("audiobook_representations")
    .select("id")
    .where("edition_identity_id", "=", editionId)
    .limit(1)
    .executeTakeFirst();
  const fulfillment = await db
    .selectFrom("audiobook_import_fulfillments")
    .select("plan_id")
    .where("edition_identity_id", "=", editionId)
    .limit(1)
    .executeTakeFirst();
  const resourceRef = `audiobook-edition:${editionId}`;
  const job = await hasAudiobookJobHistory(db, editionId);
  const grab = await db
    .selectFrom("grabs")
    .select("id")
    .where("resource_ref", "=", resourceRef)
    .limit(1)
    .executeTakeFirst();
  const editable = !representation && !fulfillment && !job && !grab;
  return {
    currentQualityProfileId: row.profileId,
    editable,
    revision: digest({ identity, row, editable }),
  };
}

async function review(db: Db, editionId: string, profileId?: string | null) {
  const edition = await editionSnapshot(db, editionId);
  const desired = await readAudiobookDesiredAssignment(db, editionId);
  const currentQualityProfileId = desired.assignment.qualityProfileId;
  const assignment = profileId === undefined ? currentQualityProfileId : profileId;
  const policy = await loadAudiobookSearchPolicy(db, assignment);
  const effectivePolicy = desired.assignment.audioTarget
    ? {
        ...policy,
        audioPolicy: { ...policy.audioPolicy!, target: desired.assignment.audioTarget },
      }
    : policy;
  const archived = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", `${PROFILE_ARCHIVE_PREFIX}${policy.profileId}`)
    .executeTakeFirst();
  if (archived && assignment !== currentQualityProfileId)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.an_archived_profile_cannot_be_d0024c87fd"),
      409
    );
  return {
    editionId,
    ...edition,
    currentQualityProfileId,
    qualityProfileId: assignment,
    resolvedProfileId: policy.profileId,
    audioPolicy: effectivePolicy.audioPolicy!,
    policyRevision: digest({ policy, effectivePolicy }),
    revision: digest({ edition: edition.revision, desired: desired.revision }),
    reason: edition.editable
      ? null
      : "Existing representations or acquisition history require a separate reviewed reconfiguration.",
  };
}

export async function reviewAudiobookQualityAssignment(
  db: Db,
  editionId: string,
  profileId?: string | null
) {
  try {
    if (db.isTransaction) return await review(db, editionId, profileId);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute((trx) => review(trx, editionId, profileId));
  } catch (error) {
    assignmentError(error);
  }
}

export async function saveAudiobookQualityAssignment(
  db: Db,
  editionId: string,
  input: {
    qualityProfileId: string | null;
    expectedRevision: string;
    expectedPolicyRevision: string;
  },
  authorize: (transaction: Db) => Promise<void>
) {
  const transaction = db.transaction();
  try {
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await lockAudiobookImportParents(trx, editionId);
      await lockCustomFormats(trx);
      const first = await review(trx, editionId, input.qualityProfileId);
      await lockQualityProfileReferences(trx, [
        first.currentQualityProfileId,
        first.resolvedProfileId,
      ]);
      const desiredBefore = await readAudiobookDesiredAssignment(trx, editionId);
      const assertCurrent = async () => {
        const current = await review(trx, editionId, input.qualityProfileId);
        if (
          !current.editable ||
          current.revision !== input.expectedRevision ||
          current.policyRevision !== input.expectedPolicyRevision
        )
          throw conflict();
        return current;
      };
      const assertAfter = async () => {
        const currentDesired = await readAudiobookDesiredAssignment(trx, editionId);
        const current = await review(trx, editionId, input.qualityProfileId);
        if (
          !current.editable ||
          current.policyRevision !== first.policyRevision ||
          currentDesired.source !== "desired" ||
          currentDesired.assignment.qualityProfileId !== input.qualityProfileId ||
          currentDesired.assignment.rootFolderId !== desiredBefore.assignment.rootFolderId ||
          JSON.stringify(currentDesired.assignment.audioTarget) !==
            JSON.stringify(desiredBefore.assignment.audioTarget)
        )
          throw conflict();
        return current;
      };
      const assignment = {
        ...desiredBefore.assignment,
        qualityProfileId: input.qualityProfileId,
      };
      let authorizationChecks = 0;
      const authorizeAndFence = async (currentTransaction: Db) => {
        if (authorizationChecks++ === 0) {
          await assertCurrent();
          await authorize(currentTransaction);
          await assertCurrent();
        } else {
          await assertAfter();
          await authorize(currentTransaction);
          await assertAfter();
        }
      };
      await saveAudiobookDesiredAssignment(
        trx,
        editionId,
        { expectedRevision: desiredBefore.revision, assignment },
        authorizeAndFence
      );
      return review(trx, editionId, input.qualityProfileId);
    });
  } catch (error) {
    assignmentError(error);
  }
}
