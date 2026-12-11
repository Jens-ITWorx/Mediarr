import { createHash } from "node:crypto";
import {
  AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE,
  AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES,
  AudiobookDesiredAssignmentSnapshotSchema,
  AudiobookDesiredAssignmentWriteSchema,
  type AudiobookDesiredAssignmentSnapshot,
  type AudiobookDesiredAssignmentValues,
} from "@mediarr/contracts";
import {
  isPostgresDb,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  sql,
  type Db,
} from "@mediarr/database";
import { lockAudiobookImportParents } from "./fulfillment.js";

export class AudiobookDesiredAssignmentError extends Error {
  constructor(
    message = "Audio desired assignment changed or is unavailable; review again.",
    readonly statusCode: 400 | 404 | 409 = 409
  ) {
    super(message);
    this.name = "AudiobookDesiredAssignmentError";
  }
}
const conflict = () => new AudiobookDesiredAssignmentError();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length === 24 &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

/** One bounded SQL snapshot. This describes wishes; it never resolves paths or grants execution. */
export async function readAudiobookDesiredAssignment(
  db: Db,
  editionId: string
): Promise<AudiobookDesiredAssignmentSnapshot> {
  if (typeof editionId !== "string" || !uuid.test(editionId))
    throw new AudiobookDesiredAssignmentError("Invalid Audiobook Edition identity.", 400);
  const limits = [
    ["e.quality_profile_id", 36],
    ["e.updated_at", 24],
    ["e.work_identity_id", 36],
    ["d.edition_identity_id", 36],
    ["d.quality_profile_id", 36],
    ["d.root_folder_id", 36],
    ["d.audio_target", AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES],
    ["d.created_at", 24],
    ["d.updated_at", 24],
  ] as const;
  const bytes = (column: string) =>
    isPostgresDb(db)
      ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
      : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
  const bounded = (column: string, limit: number) =>
    sql<
      string | null
    >`case when ${bytes(column)} <= ${limit} then ${sql.ref(column)} else null end`;
  const row = await db
    .selectFrom("audiobook_editions as e")
    .innerJoin("media_identities as i", "i.id", "e.identity_id")
    .leftJoin("audiobook_desired_assignments as d", "d.edition_identity_id", "e.identity_id")
    .select([
      bounded("e.quality_profile_id", 36).as("legacyProfileId"),
      bounded("e.updated_at", 24).as("legacyUpdatedAt"),
      bounded("e.work_identity_id", 36).as("workId"),
      bounded("d.edition_identity_id", 36).as("desiredEditionId"),
      bounded("d.quality_profile_id", 36).as("profileId"),
      bounded("d.root_folder_id", 36).as("rootId"),
      bounded("d.audio_target", AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES).as("target"),
      bounded("d.created_at", 24).as("createdAt"),
      bounded("d.updated_at", 24).as("updatedAt"),
      "d.revision as sequence",
      sql<number>`case when ${sql.join(
        limits.map(([column, limit]) => sql`${bytes(column)} <= ${limit}`),
        sql` and `
      )} then 1 else 0 end`.as("bounded"),
    ])
    .where("e.identity_id", "=", editionId)
    .where("i.kind", "=", "audiobook-edition")
    .executeTakeFirst();
  if (!row) throw new AudiobookDesiredAssignmentError("Audiobook Edition not found.", 404);
  if (row.bounded !== 1 || !stamp(row.legacyUpdatedAt) || !row.workId || !uuid.test(row.workId))
    throw conflict();
  let target: unknown = null;
  try {
    if (row.target !== null) target = JSON.parse(row.target);
  } catch {
    throw conflict();
  }
  if (row.target !== null && target === null) throw conflict();
  const desired = row.desiredEditionId !== null;
  if (desired && (!stamp(row.createdAt) || !stamp(row.updatedAt) || row.updatedAt < row.createdAt))
    throw conflict();
  const state = {
    editionId,
    source: desired ? ("desired" as const) : ("legacy" as const),
    assignment: desired
      ? { qualityProfileId: row.profileId, rootFolderId: row.rootId, audioTarget: target }
      : { qualityProfileId: row.legacyProfileId, rootFolderId: null, audioTarget: null },
    sequence: desired ? row.sequence : 0,
    createdAt: desired ? row.createdAt : null,
    updatedAt: desired ? row.updatedAt : null,
  };
  const result = AudiobookDesiredAssignmentSnapshotSchema.safeParse({
    ...state,
    revision: digest({
      state,
      storedTarget: row.target,
      legacyProfileId: row.legacyProfileId,
      legacyUpdatedAt: row.legacyUpdatedAt,
      workId: row.workId,
    }),
  });
  if (!result.success) throw conflict();
  return result.data;
}

async function lockReferences(db: Db, assignment: AudiobookDesiredAssignmentValues) {
  await lockQualityProfileReferences(db, [assignment.qualityProfileId]);
  if (assignment.rootFolderId !== null) {
    const row = await db
      .updateTable("root_folders")
      .set({ id: sql.ref("id") })
      .where("id", "=", assignment.rootFolderId)
      .where("domain", "=", "audiobook")
      .returning("id")
      .executeTakeFirst();
    if (!row)
      throw new AudiobookDesiredAssignmentError("Choose an existing registered Audiobook root.");
  }
}

/**
 * Foundation only: caller must fence current authority, policy and reconfiguration readiness in
 * authorize, on the supplied transaction. No acquisition, historical-recipe or media changes occur.
 * The owning caller must roll back a borrowed transaction when this function rejects.
 */
export async function saveAudiobookDesiredAssignment(
  db: Db,
  editionId: string,
  input: unknown,
  authorize: (transaction: Db) => Promise<void>
): Promise<AudiobookDesiredAssignmentSnapshot> {
  const parsed = AudiobookDesiredAssignmentWriteSchema.safeParse(input);
  if (!parsed.success || typeof authorize !== "function")
    throw new AudiobookDesiredAssignmentError("Invalid desired-assignment request.", 400);
  const { assignment, expectedRevision } = parsed.data;
  const save = async (trx: Db) => {
    await lockBookIsbnWrite(trx);
    await readAudiobookDesiredAssignment(trx, editionId);
    await lockAudiobookImportParents(trx, editionId);
    await lockReferences(trx, assignment);
    const current = async () => {
      const value = await readAudiobookDesiredAssignment(trx, editionId);
      if (value.revision !== expectedRevision) throw conflict();
      return value;
    };
    const before = await current();
    await authorize(trx);
    await current();
    await lockReferences(trx, assignment);
    if (
      before.source === "desired" &&
      JSON.stringify(before.assignment) === JSON.stringify(assignment)
    )
      return before;
    if (before.sequence >= AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE) throw conflict();
    const updatedAt = new Date(
      Math.max(Date.now(), before.updatedAt ? Date.parse(before.updatedAt) + 1 : 0)
    ).toISOString();
    if (!stamp(updatedAt)) throw conflict();
    const values = {
      quality_profile_id: assignment.qualityProfileId,
      root_folder_id: assignment.rootFolderId,
      audio_target: assignment.audioTarget === null ? null : JSON.stringify(assignment.audioTarget),
      revision: before.sequence + 1,
      updated_at: updatedAt,
    };
    if (before.source === "legacy") {
      await trx
        .insertInto("audiobook_desired_assignments")
        .values({
          edition_identity_id: editionId,
          ...values,
          created_at: updatedAt,
        })
        .execute();
    } else {
      const changed = await trx
        .updateTable("audiobook_desired_assignments")
        .set(values)
        .where("edition_identity_id", "=", editionId)
        .where("revision", "=", before.sequence)
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) !== 1) throw conflict();
    }
    const saved = await readAudiobookDesiredAssignment(trx, editionId);
    await authorize(trx);
    await lockReferences(trx, assignment);
    const after = await readAudiobookDesiredAssignment(trx, editionId);
    if (
      after.revision !== saved.revision ||
      after.source !== "desired" ||
      after.sequence !== values.revision ||
      after.updatedAt !== updatedAt ||
      after.createdAt !== (before.createdAt ?? updatedAt) ||
      JSON.stringify(after.assignment) !== JSON.stringify(assignment)
    )
      throw conflict();
    return after;
  };
  if (db.isTransaction) return save(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(save);
}
