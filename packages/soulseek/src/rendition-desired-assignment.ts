import { createHash } from "node:crypto";
import {
  MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE,
  MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES,
  MusicRenditionDesiredAssignmentSnapshotSchema,
  MusicRenditionDesiredAssignmentValuesSchema,
  MusicRenditionDesiredAssignmentWriteSchema,
  musicRenditionAcquisitionTargetSchema,
  type MusicRenditionDesiredAssignmentSnapshot,
  type MusicRenditionDesiredAssignmentValues,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  hasMusicRepresentationWriteAdmission,
  MusicRepresentationWriteError,
  withMusicRepresentationWrite,
} from "@mediarr/domain";
import type { MusicRenditionTarget } from "./rendition-binding.js";

export class MusicRenditionDesiredAssignmentError extends Error {
  constructor(
    message = "Music desired assignment changed or is unavailable; review again.",
    readonly statusCode: 400 | 404 | 409 = 409
  ) {
    super(message);
    this.name = "MusicRenditionDesiredAssignmentError";
  }
}
const conflict = () => new MusicRenditionDesiredAssignmentError();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length === 24 &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

/** One bounded SQL statement describes wishes only, not policy, readiness or effect authority. */
export async function readMusicRenditionDesiredAssignment(
  db: Db,
  input: MusicRenditionTarget
): Promise<MusicRenditionDesiredAssignmentSnapshot> {
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new MusicRenditionDesiredAssignmentError("Invalid Music rendition target.", 400);
  const target = parsed.data;
  const limits = [
    ["r.profile_id", 36],
    ["r.root_folder_id", 36],
    ["r.slot_key", 32],
    ["r.configuration_revision", 64],
    ["r.created_at", 24],
    ["r.status", 16],
    ["r.audio_target", MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES],
    ["d.representation_id", 36],
    ["d.profile_id", 36],
    ["d.root_folder_id", 36],
    ["d.audio_target", MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES],
    ["d.created_at", 24],
    ["d.updated_at", 24],
  ] as const;
  const safe = (column: string, max: number) => {
    const ref = sql.ref(column);
    const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
    const storage = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) in ('text', 'null')`;
    return sql<boolean>`${storage} and coalesce(${bytes}, 0) <= ${max}`;
  };
  const bounded = (column: string, max: number) =>
    sql<string | null>`case when ${safe(column, max)} then ${sql.ref(column)} else null end`;
  const row = await db
    .selectFrom("music_representations as r")
    .innerJoin("album_editions as e", "e.id", "r.edition_id")
    .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
    .innerJoin("media_identities as i", "i.id", "a.identity_id")
    .leftJoin("music_rendition_desired_assignments as d", "d.representation_id", "r.id")
    .select([
      bounded("r.profile_id", 36).as("legacyProfileId"),
      bounded("r.root_folder_id", 36).as("legacyRootId"),
      bounded("r.audio_target", MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES).as(
        "legacyTarget"
      ),
      bounded("r.configuration_revision", 64).as("configurationRevision"),
      bounded("r.slot_key", 32).as("slotKey"),
      bounded("r.created_at", 24).as("materialCreatedAt"),
      bounded("r.status", 16).as("status"),
      bounded("d.representation_id", 36).as("desiredId"),
      bounded("d.profile_id", 36).as("profileId"),
      bounded("d.root_folder_id", 36).as("rootId"),
      bounded("d.audio_target", MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES).as(
        "desiredTarget"
      ),
      bounded("d.created_at", 24).as("createdAt"),
      bounded("d.updated_at", 24).as("updatedAt"),
      "d.revision as sequence",
      sql<number>`case when ${sql.join(
        limits.map(([column, max]) => safe(column, max)),
        sql` and `
      )} then 1 else 0 end`.as("bounded"),
    ])
    .where("r.id", "=", target.representationId)
    .where("e.id", "=", target.editionId)
    .where("a.identity_id", "=", target.albumIdentityId)
    .where("i.kind", "=", "album")
    .executeTakeFirst();
  if (!row)
    throw new MusicRenditionDesiredAssignmentError(
      "Music rendition not found in this edition.",
      404
    );
  if (
    row.bounded !== 1 ||
    row.status !== "prepared" ||
    !row.configurationRevision ||
    !/^[a-f0-9]{64}$/.test(row.configurationRevision) ||
    !stamp(row.materialCreatedAt) ||
    !row.slotKey?.trim()
  )
    throw conflict();
  let legacyTarget: unknown, desiredTarget: unknown;
  try {
    legacyTarget = row.legacyTarget === null ? null : JSON.parse(row.legacyTarget);
    desiredTarget = row.desiredTarget === null ? null : JSON.parse(row.desiredTarget);
  } catch {
    throw conflict();
  }
  if (
    !MusicRenditionDesiredAssignmentValuesSchema.safeParse({
      profileId: row.legacyProfileId,
      rootFolderId: row.legacyRootId,
      audioTarget: legacyTarget,
    }).success
  )
    throw conflict();
  const desired = row.desiredId !== null;
  const state = {
    version: 1,
    target,
    source: desired ? "desired" : "legacy",
    assignment: desired
      ? { profileId: row.profileId, rootFolderId: row.rootId, audioTarget: desiredTarget }
      : {
          profileId: row.legacyProfileId,
          rootFolderId: row.legacyRootId,
          audioTarget: legacyTarget,
        },
    sequence: desired ? row.sequence : 0,
    createdAt: desired ? row.createdAt : null,
    updatedAt: desired ? row.updatedAt : null,
  };
  const result = MusicRenditionDesiredAssignmentSnapshotSchema.safeParse({
    ...state,
    revision: digest({
      scope: "music-rendition-desired-v1",
      material: {
        profileId: row.legacyProfileId,
        rootId: row.legacyRootId,
        audioTarget: row.legacyTarget,
        configurationRevision: row.configurationRevision,
        slotKey: row.slotKey,
        createdAt: row.materialCreatedAt,
        status: row.status,
      },
      ...state,
    }),
  });
  if (!result.success) throw conflict();
  return result.data;
}

async function lockReferences(db: Db, assignment: MusicRenditionDesiredAssignmentValues) {
  const profile = await db
    .updateTable("representation_profiles")
    .set({ id: sql.ref("id") })
    .where("id", "=", assignment.profileId)
    .where("domain", "=", "music")
    .returning("id")
    .executeTakeFirst();
  const root = await db
    .updateTable("root_folders")
    .set({ id: sql.ref("id") })
    .where("id", "=", assignment.rootFolderId)
    .where("domain", "=", "music")
    .returning("id")
    .executeTakeFirst();
  if (!profile || !root) throw conflict();
}

/** Caller must bind fresh actor/policy/readiness/audit; errors unwind borrowed transactions. */
export async function saveMusicRenditionDesiredAssignment(
  db: Db,
  input: MusicRenditionTarget,
  raw: unknown,
  authorize: (trx: Db) => Promise<void>
): Promise<MusicRenditionDesiredAssignmentSnapshot> {
  const parsed = MusicRenditionDesiredAssignmentWriteSchema.safeParse(raw);
  const target = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success || !target.success || typeof authorize !== "function")
    throw new MusicRenditionDesiredAssignmentError("Invalid Music desired-assignment write.", 400);
  const { assignment, expectedRevision } = parsed.data;
  await readMusicRenditionDesiredAssignment(db, target.data);
  const save = async (trx: Db) => {
    await lockReferences(trx, assignment);
    const current = async () => {
      const value = await readMusicRenditionDesiredAssignment(trx, target.data);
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
    if (before.sequence >= MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE) throw conflict();
    const updatedAt = new Date(
      Math.max(Date.now(), before.updatedAt ? Date.parse(before.updatedAt) + 1 : 0)
    ).toISOString();
    if (!stamp(updatedAt)) throw conflict();
    const values = {
      profile_id: assignment.profileId,
      root_folder_id: assignment.rootFolderId,
      audio_target: JSON.stringify(assignment.audioTarget),
      revision: before.sequence + 1,
      updated_at: updatedAt,
    };
    if (before.source === "legacy")
      await trx
        .insertInto("music_rendition_desired_assignments")
        .values({
          representation_id: target.data.representationId,
          ...values,
          created_at: updatedAt,
        })
        .execute();
    else {
      const changed = await trx
        .updateTable("music_rendition_desired_assignments")
        .set(values)
        .where("representation_id", "=", target.data.representationId)
        .where("revision", "=", before.sequence)
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) !== 1) throw conflict();
    }
    const saved = await readMusicRenditionDesiredAssignment(trx, target.data);
    await authorize(trx);
    await lockReferences(trx, assignment);
    const after = await readMusicRenditionDesiredAssignment(trx, target.data);
    if (
      after.revision !== saved.revision ||
      after.source !== "desired" ||
      after.sequence !== values.revision ||
      after.createdAt !== (before.createdAt ?? updatedAt) ||
      after.updatedAt !== updatedAt ||
      JSON.stringify(after.assignment) !== JSON.stringify(assignment)
    )
      throw conflict();
    return after;
  };
  try {
    return hasMusicRepresentationWriteAdmission(db, target.data.representationId)
      ? await save(db)
      : await withMusicRepresentationWrite(
          db,
          {
            albumId: target.data.albumIdentityId,
            editionId: target.data.editionId,
            representationId: target.data.representationId,
          },
          save
        );
  } catch (error) {
    if (error instanceof MusicRepresentationWriteError) throw conflict();
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (
      typeof code === "string" &&
      [
        "23503",
        "23505",
        "55P03",
        "40001",
        "40P01",
        "SQLITE_CONSTRAINT_FOREIGNKEY",
        "SQLITE_CONSTRAINT_PRIMARYKEY",
      ].includes(code)
    )
      throw conflict();
    throw error;
  }
}
