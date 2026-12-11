import { successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  AppError,
  ErrorCode,
  AudiobookDesiredAssignmentValuesSchema,
  AudiobookDesiredSettingsWriteSchema,
  AudiobookDesiredSettingsReviewSchema,
  type AudiobookDesiredAssignmentValues,
} from "@mediarr/contracts";
import {
  isPostgresDb,
  hasConsistentReadIsolation,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  sql,
  type Db,
} from "@mediarr/database";
import {
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
  AudiobookDesiredAssignmentError,
  getAudiobookEditionIdentityMetadata,
  lockAudiobookImportParents,
} from "@mediarr/audiobooks";
import { type RegisteredRoot } from "@mediarr/workbench";
import { containPath } from "@mediarr/storage";
import { lockCustomFormats } from "@mediarr/release-engine";
import { PROFILE_ARCHIVE_PREFIX } from "../routes/profileArchive.js";
import type { Runtime } from "./runtime.js";
import { approveAudiobookImportRecoveryRoot } from "./audiobookImportRecoveryRoot.js";
import { loadAudiobookSearchPolicy } from "./audiobookSearchPolicy.js";
import { reviewAudiobookQualityAssignment } from "./audiobookQualityAssignment.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.audiobook_desired_settings_or_policy_a2f6e022d7"),
    409
  );
const invalid = () =>
  new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_audiobook_desired_settings_47b4e7b69d"), 400);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function boundedRoots(db: Db) {
  const bytes = (column: "id" | "path" | "label") =>
    isPostgresDb(db)
      ? sql`octet_length(${sql.ref(column)})`
      : sql`length(cast(${sql.ref(column)} as blob))`;
  return db
    .selectFrom("root_folders")
    .select([
      sql<string | null>`case when ${bytes("id")} = 36 then id else null end`.as("id"),
      sql<string | null>`case when ${bytes("path")} between 1 and 4096 then path else null end`.as(
        "path"
      ),
      sql<string | null>`case when ${bytes("label")} between 1 and 256 then label else null end`.as(
        "label"
      ),
    ])
    .where("domain", "=", "audiobook");
}

function validRoot(row: {
  id: string | null;
  path: string | null;
  label: string | null;
}): row is { id: string; path: string; label: string } {
  return Boolean(
    row.id &&
    uuid.test(row.id) &&
    row.path &&
    path.isAbsolute(row.path) &&
    !row.path.includes("\0") &&
    row.label &&
    row.label.length <= 64
  );
}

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

type DesiredSettingsQuery = {
  qualityProfileId?: string | null | undefined;
  rootFolderId?: string | null | undefined;
  audioTarget?: AudiobookDesiredAssignmentValues["audioTarget"] | undefined;
};

function audioRoot(runtime: Runtime): RegisteredRoot {
  const root = runtime.workbench
    .roots()
    .find((entry) => entry.kind === "library" && entry.domain === "audiobook");
  if (!root || !path.isAbsolute(root.path)) throw conflict();
  return root;
}

async function physicalRoot(rootPath: string, root: RegisteredRoot): Promise<void> {
  await containPath(rootPath, [{ ...root, writable: false }]);
}

async function resolveLibraryRoot(
  db: Db,
  runtime: Runtime,
  rootFolderId: string | null
): Promise<{ id: string | null; path: string; label: string }> {
  const configuredRoot = runtime.audiobookImports.libraryRoot;
  const registeredAudioRoot = audioRoot(runtime);
  try {
    if (rootFolderId === null) {
      await physicalRoot(configuredRoot, registeredAudioRoot);
      return { id: null, path: configuredRoot, label: "Default Audiobook library" };
    }
    const row = await boundedRoots(db)
      .where("id", "=", rootFolderId)
      .where("domain", "=", "audiobook")
      .executeTakeFirst();
    if (!row || !validRoot(row)) throw conflict();
    await approveAudiobookImportRecoveryRoot(db, row.path, configuredRoot, (candidate) =>
      physicalRoot(candidate, registeredAudioRoot)
    );
    return { id: row.id, path: row.path, label: row.label };
  } catch {
    throw conflict();
  }
}

async function rootOptions(db: Db, runtime: Runtime, selectedId: string | null) {
  const rows = await boundedRoots(db).orderBy("id").limit(65).execute();
  const truncated = rows.length > 64;
  const options = rows.slice(0, 64).filter(validRoot);
  if (selectedId && !options.some((row) => row.id === selectedId)) {
    const selected = await boundedRoots(db)
      .where("id", "=", selectedId)
      .where("domain", "=", "audiobook")
      .executeTakeFirst();
    if (selected && validRoot(selected)) {
      if (options.length === 64) options.pop();
      options.push(selected);
    }
  }
  const root = audioRoot(runtime);
  const safe: { id: string; label: string; path: string }[] = [];
  for (const option of options) {
    try {
      await approveAudiobookImportRecoveryRoot(
        db,
        option.path,
        runtime.audiobookImports.libraryRoot,
        (candidate) => physicalRoot(candidate, root)
      );
      safe.push({ id: option.id, label: option.label, path: option.path });
    } catch {
      // Stale or physically unsafe registrations are not choices.
    }
  }
  return { rootOptions: safe, rootOptionsTruncated: truncated };
}

/** Bounded SQL policy evidence only; callers own their snapshot/locks and current mutation grant. */
export async function readAudiobookDesiredEffectivePolicy(
  db: Db,
  values: AudiobookDesiredAssignmentValues
) {
  const assignment = AudiobookDesiredAssignmentValuesSchema.parse(values);
  const policy = await loadAudiobookSearchPolicy(db, assignment.qualityProfileId);
  const effectivePolicy = {
    ...policy,
    audioPolicy: {
      ...policy.audioPolicy!,
      target: assignment.audioTarget ?? policy.audioPolicy!.target,
    },
  };
  const archived = Boolean(
    await db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", `${PROFILE_ARCHIVE_PREFIX}${policy.profileId}`)
      .executeTakeFirst()
  );
  const policyRevision = digest({
    policy,
    effectivePolicy,
    archived,
    candidateProfileId: assignment.qualityProfileId,
  });
  return { policy, effectivePolicy, archived, policyRevision };
}

async function review(
  db: Db,
  runtime: Runtime,
  editionId: string,
  query: DesiredSettingsQuery = {}
) {
  const snapshot = await readAudiobookDesiredAssignment(db, editionId);
  const assignment: AudiobookDesiredAssignmentValues = {
    qualityProfileId:
      query.qualityProfileId === undefined
        ? snapshot.assignment.qualityProfileId
        : query.qualityProfileId,
    rootFolderId:
      query.rootFolderId === undefined ? snapshot.assignment.rootFolderId : query.rootFolderId,
    audioTarget:
      query.audioTarget === undefined ? snapshot.assignment.audioTarget : query.audioTarget,
  };
  const legacy = await reviewAudiobookQualityAssignment(db, editionId, assignment.qualityProfileId);
  const { effectivePolicy, policyRevision } = await readAudiobookDesiredEffectivePolicy(
    db,
    assignment
  );
  const selectedRoot = await resolveLibraryRoot(db, runtime, assignment.rootFolderId);
  const options = await rootOptions(db, runtime, assignment.rootFolderId);
  const rootRevision = digest({
    configuredRoot: runtime.audiobookImports.libraryRoot,
    candidateRootId: assignment.rootFolderId,
    candidateRoot: selectedRoot,
  });
  const revision = digest({
    source: snapshot.source,
    snapshotRevision: snapshot.revision,
    editionRevision: legacy.revision,
    editable: legacy.editable,
    reason: legacy.reason,
    candidate: assignment,
  });
  return AudiobookDesiredSettingsReviewSchema.parse({
    editionId,
    snapshot,
    assignment,
    editable: legacy.editable,
    reason: legacy.reason,
    ...(legacy.editable ? {} : { reasonMessage: successDescriptor("successMessage.desired.audiobookSeparate") }),
    resolvedProfileId: legacy.resolvedProfileId,
    audioPolicy: effectivePolicy.audioPolicy!,
    libraryRoot: selectedRoot.path,
    ...options,
    revision,
    policyRevision,
    rootRevision,
  });
}

export async function reviewAudiobookDesiredSettings(
  db: Db,
  runtime: Runtime,
  editionId: string,
  query: DesiredSettingsQuery = {}
) {
  const parsed = AudiobookDesiredAssignmentValuesSchema.partial().safeParse(query);
  if (!parsed.success) throw invalid();
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw conflict();
    try {
      return await review(db, runtime, editionId, parsed.data);
    } catch (error) {
      assignmentError(error);
    }
  }
  const transaction = db.transaction();
  try {
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute((trx) => review(trx, runtime, editionId, parsed.data));
  } catch (error) {
    assignmentError(error);
  }
}

export async function saveAudiobookDesiredSettings(
  db: Db,
  runtime: Runtime,
  editionId: string,
  input: {
    assignment: AudiobookDesiredAssignmentValues;
    expectedRevision: string;
    expectedPolicyRevision: string;
    expectedRootRevision: string;
  },
  authorize: (transaction: Db) => Promise<void>
) {
  if (!AudiobookDesiredSettingsWriteSchema.safeParse(input).success) throw invalid();
  const parsed = AudiobookDesiredAssignmentValuesSchema.parse(input.assignment);
  const transaction = db.transaction();
  try {
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await lockAudiobookImportParents(trx, editionId);
      const identityBefore = digest(await getAudiobookEditionIdentityMetadata(trx, editionId));
      const before = await readAudiobookDesiredAssignment(trx, editionId);
      const first = await review(trx, runtime, editionId, parsed);
      await lockCustomFormats(trx);
      await lockQualityProfileReferences(trx, [
        before.assignment.qualityProfileId,
        first.resolvedProfileId,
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
      await lockRoot(parsed.rootFolderId);
      const assertExpected = (current: Awaited<ReturnType<typeof review>>) => {
        if (
          current.revision !== input.expectedRevision ||
          current.policyRevision !== input.expectedPolicyRevision ||
          current.rootRevision !== input.expectedRootRevision ||
          JSON.stringify(current.assignment) !== JSON.stringify(parsed)
        )
          throw conflict();
      };
      let checks = 0;
      const authorizeAndFence = async (currentTransaction: Db) => {
        if (checks++ === 0) {
          const current = await review(currentTransaction, runtime, editionId, parsed);
          assertExpected(current);
          if (!current.editable) throw conflict();
          await authorize(currentTransaction);
          const afterAuthorization = await review(currentTransaction, runtime, editionId, parsed);
          assertExpected(afterAuthorization);
          if (!afterAuthorization.editable) throw conflict();
          return;
        }
        await authorize(currentTransaction);
        const after = await review(currentTransaction, runtime, editionId, parsed);
        if (
          !after.editable ||
          after.policyRevision !== first.policyRevision ||
          after.rootRevision !== first.rootRevision ||
          digest(await getAudiobookEditionIdentityMetadata(currentTransaction, editionId)) !==
            identityBefore ||
          JSON.stringify(after.assignment) !== JSON.stringify(parsed) ||
          after.snapshot.source !== "desired" ||
          JSON.stringify(after.snapshot.assignment) !== JSON.stringify(parsed)
        )
          throw conflict();
      };
      await saveAudiobookDesiredAssignment(
        trx,
        editionId,
        { expectedRevision: before.revision, assignment: parsed },
        authorizeAndFence
      );
      return review(trx, runtime, editionId, parsed);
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
