import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AudioRenditionTargetSchema,
  MusicRenditionDesiredAssignmentSnapshotSchema,
  musicRenditionAcquisitionTargetSchema,
  type MusicRenditionDesiredAssignmentSnapshot,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { readMusicRenditionDesiredAssignment } from "./rendition-desired-assignment.js";
import {
  captureMusicRenditionBinding,
  validateMusicRenditionRoot,
  validateMusicRenditionSetupProfile,
  validateSavedMusicRenditionBinding,
  validateSavedMusicRenditionQuality,
  type MusicRenditionBinding,
  type MusicRenditionTarget,
} from "./rendition-binding.js";
import { readMusicRenditionDesiredPolicy, type MusicQualityEvidence } from "./quality-policy.js";
import { readMusicRenditionTrackState } from "./rendition-wanted.js";

type PreparedTrack = MusicRenditionBinding["tracks"][number];
type ProfileSnapshot = ReturnType<typeof validateMusicRenditionSetupProfile>["profile"];
type ProfileSlot = ReturnType<typeof validateMusicRenditionSetupProfile>["slots"][number];
type RenditionRoot = ReturnType<typeof validateMusicRenditionRoot>;

export interface MusicDesiredRenditionBinding {
  kind: "music-desired-rendition";
  version: 1;
  target: MusicRenditionTarget;
  track: PreparedTrack;
  preparedBinding: MusicRenditionBinding;
  desiredAssignment: Extract<MusicRenditionDesiredAssignmentSnapshot, { source: "desired" }>;
  profile: ProfileSnapshot;
  profileSlotKey: string;
  slot: ProfileSlot;
  root: RenditionRoot;
  audioGoal: z.infer<typeof AudioRenditionTargetSchema>;
  quality: MusicQualityEvidence;
  revision: string;
  canAcquire: false;
}

export interface MusicDesiredRenditionBindingRequest {
  target: MusicRenditionTarget;
  preparedBinding: MusicRenditionBinding;
  track: PreparedTrack;
}

export class MusicDesiredRenditionBindingError extends Error {
  readonly statusCode = 409;
  constructor() {
    super("Desired Music rendition evidence changed or is unavailable; review again");
    this.name = "MusicDesiredRenditionBindingError";
  }
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const wireSchema = z
  .strictObject({
    kind: z.literal("music-desired-rendition"),
    version: z.literal(1),
    target: musicRenditionAcquisitionTargetSchema,
    track: z.unknown(),
    preparedBinding: z.unknown(),
    desiredAssignment: z.unknown(),
    profile: z.unknown(),
    profileSlotKey: z.string().min(1).max(32),
    slot: z.unknown(),
    root: z.unknown(),
    audioGoal: AudioRenditionTargetSchema,
    quality: z.unknown(),
    revision: hash,
    canAcquire: z.literal(false),
  })
  .strict();

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const reject = (): never => {
  throw new MusicDesiredRenditionBindingError();
};

function snapshotEvidence(value: unknown): unknown {
  let nodes = 0;
  const visit = (entry: unknown, depth: number): unknown => {
    if (++nodes > 100_000 || depth > 8) return reject();
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return entry;
    if (typeof entry === "number") return Number.isFinite(entry) ? entry : reject();
    if (Array.isArray(entry)) {
      if (
        Object.getPrototypeOf(entry) !== Array.prototype ||
        entry.length > 10_000 ||
        Reflect.ownKeys(entry).length !== entry.length + 1
      )
        return reject();
      return Array.from({ length: entry.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(entry, String(index));
        if (!descriptor || !("value" in descriptor)) return reject();
        return visit(descriptor.value, depth + 1);
      });
    }
    if (typeof entry !== "object") return reject();
    const prototype = Object.getPrototypeOf(entry);
    if (prototype !== Object.prototype && prototype !== null) return reject();
    const result: Record<string, unknown> = Object.create(null);
    const keys = Reflect.ownKeys(entry);
    if (keys.length > 64) return reject();
    for (const key of keys) {
      if (typeof key !== "string" || key.length > 256 || key === "toJSON") return reject();
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return reject();
      result[key] = visit(descriptor.value, depth + 1);
    }
    return result;
  };
  return visit(value, 0);
}

function requestSnapshot(value: unknown): MusicDesiredRenditionBindingRequest {
  const safe = snapshotEvidence(value);
  const parsed = z
    .strictObject({
      target: musicRenditionAcquisitionTargetSchema,
      preparedBinding: z.unknown(),
      track: z.unknown(),
    })
    .safeParse(safe);
  if (!parsed.success) return reject();
  let preparedBinding: MusicRenditionBinding;
  try {
    preparedBinding = validateSavedMusicRenditionBinding(parsed.data.preparedBinding);
  } catch {
    return reject();
  }
  const track = preparedBinding.tracks.find((candidate) => same(candidate, parsed.data.track));
  if (
    !track ||
    preparedBinding.albumIdentityId !== parsed.data.target.albumIdentityId ||
    preparedBinding.editionId !== parsed.data.target.editionId ||
    preparedBinding.representationId !== parsed.data.target.representationId
  )
    return reject();
  return { ...parsed.data, preparedBinding, track };
}

function boundedText(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  const storage = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) in ('text', 'null')`;
  return sql<
    string | null
  >`case when ${storage} and coalesce(${bytes}, 0) <= ${max} then ${ref} else null end`;
}

function canonicalStoredJson(raw: string | null, maxBytes: number): unknown {
  if (raw === null || Buffer.byteLength(raw) > maxBytes) return reject();
  try {
    const value: unknown = JSON.parse(raw);
    if (JSON.stringify(value) !== raw) return reject();
    return value;
  } catch {
    return reject();
  }
}

function compatible(
  goal: MusicDesiredRenditionBinding["audioGoal"],
  quality: MusicQualityEvidence
) {
  return !(
    (goal.tier === "lossy" && quality.policy.minFormatTier === "lossless") ||
    (quality.policy.renditionTarget &&
      (quality.policy.renditionTarget.tier !== goal.tier ||
        (quality.policy.renditionTarget.codec !== undefined &&
          quality.policy.renditionTarget.codec !== goal.codec)))
  );
}

function validateQualityEvidence(
  quality: unknown,
  preparedBinding: MusicRenditionBinding,
  root: RenditionRoot
): MusicQualityEvidence {
  try {
    const evidence = validateSavedMusicRenditionQuality(quality);
    if (
      evidence.descriptor.domain !== "music" ||
      evidence.descriptor.sourceId !== preparedBinding.quality.descriptor.sourceId ||
      evidence.descriptor.entityId !== preparedBinding.albumIdentityId ||
      evidence.descriptor.editionId !== preparedBinding.editionId ||
      evidence.descriptor.representationId !== preparedBinding.representationId ||
      evidence.descriptor.libraryId !== root.id ||
      evidence.context.year !== preparedBinding.releaseYear
    )
      return reject();
    return evidence;
  } catch {
    return reject();
  }
}

function revisionOf(binding: Omit<MusicDesiredRenditionBinding, "revision" | "canAcquire">) {
  return digest({
    scope: "music-desired-rendition-binding-v1",
    kind: binding.kind,
    version: binding.version,
    target: binding.target,
    track: binding.track,
    preparedBinding: binding.preparedBinding,
    desiredAssignment: binding.desiredAssignment,
    profile: binding.profile,
    profileSlotKey: binding.profileSlotKey,
    slot: binding.slot,
    root: binding.root,
    audioGoal: binding.audioGoal,
    quality: binding.quality,
  });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function validateSaved(value: unknown): MusicDesiredRenditionBinding {
  const safe = snapshotEvidence(value);
  const parsed = wireSchema.safeParse(safe);
  if (!parsed.success) return reject();
  try {
    const preparedBinding = validateSavedMusicRenditionBinding(parsed.data.preparedBinding);
    const target = musicRenditionAcquisitionTargetSchema.parse(parsed.data.target);
    const assignmentResult = MusicRenditionDesiredAssignmentSnapshotSchema.safeParse(
      parsed.data.desiredAssignment
    );
    if (
      !assignmentResult.success ||
      assignmentResult.data.source !== "desired" ||
      !same(assignmentResult.data.target, target)
    )
      return reject();
    const assignment = assignmentResult.data;
    const profileResult = validateMusicRenditionSetupProfile(parsed.data.profile);
    const profile = profileResult.profile;
    const slot = profileResult.slots.find(
      (candidate) => candidate.key === parsed.data.profileSlotKey
    );
    const savedSlot = parsed.data.slot as ProfileSlot;
    const root = validateMusicRenditionRoot(parsed.data.root);
    const audioGoal = AudioRenditionTargetSchema.parse(parsed.data.audioGoal);
    if (
      !slot ||
      !same(slot, savedSlot) ||
      !same(assignment.assignment, {
        profileId: profile.id,
        rootFolderId: root.id,
        audioTarget: audioGoal,
      }) ||
      preparedBinding.albumIdentityId !== target.albumIdentityId ||
      preparedBinding.editionId !== target.editionId ||
      preparedBinding.representationId !== target.representationId ||
      preparedBinding.slotKey !== parsed.data.profileSlotKey
    )
      return reject();
    const track = preparedBinding.tracks.find(
      (candidate) => candidate.id === (parsed.data.track as { id?: unknown })?.id
    );
    if (!track || !same(track, parsed.data.track)) return reject();
    const quality = validateQualityEvidence(parsed.data.quality, preparedBinding, root);
    if (!compatible(audioGoal, quality)) return reject();
    const body = {
      kind: parsed.data.kind,
      version: parsed.data.version,
      target,
      track,
      preparedBinding,
      desiredAssignment: assignment,
      profile,
      profileSlotKey: parsed.data.profileSlotKey,
      slot,
      root,
      audioGoal,
      quality,
    };
    if (revisionOf(body) !== parsed.data.revision) return reject();
    return deepFreeze({ ...body, revision: parsed.data.revision, canAcquire: false as const });
  } catch (error) {
    if (error instanceof MusicDesiredRenditionBindingError) throw error;
    return reject();
  }
}

async function readProfile(db: Db, profileId: string): Promise<ProfileSnapshot> {
  const rows = await db
    .selectFrom("representation_profiles")
    .select([
      boundedText(db, "id", 36).as("id"),
      boundedText(db, "domain", 16).as("domain"),
      "is_default",
      boundedText(db, "name", 320).as("name"),
      boundedText(db, "slots", 65_536).as("slots"),
      boundedText(db, "updated_at", 64).as("updated_at"),
    ])
    .where("id", "=", profileId)
    .limit(2)
    .execute();
  if (
    rows.length !== 1 ||
    rows[0]!.name === null ||
    rows[0]!.slots === null ||
    rows[0]!.updated_at === null
  )
    return reject();
  canonicalStoredJson(rows[0]!.slots, 65_536);
  try {
    return validateMusicRenditionSetupProfile(rows[0]).profile;
  } catch {
    return reject();
  }
}

async function readRoot(db: Db, rootId: string): Promise<RenditionRoot> {
  const rows = await db
    .selectFrom("root_folders")
    .select([
      boundedText(db, "id", 36).as("id"),
      boundedText(db, "domain", 16).as("domain"),
      boundedText(db, "path", 8192).as("path"),
      boundedText(db, "label", 256).as("label"),
    ])
    .where("id", "=", rootId)
    .limit(2)
    .execute();
  if (rows.length !== 1 || rows[0]!.path === null || rows[0]!.label === null) return reject();
  try {
    return validateMusicRenditionRoot(rows[0]);
  } catch {
    return reject();
  }
}

async function assertCanonicalAssignmentTarget(
  db: Db,
  assignment: Extract<MusicRenditionDesiredAssignmentSnapshot, { source: "desired" }>
) {
  const rows = await db
    .selectFrom("music_rendition_desired_assignments")
    .select([
      boundedText(db, "representation_id", 36).as("representation_id"),
      boundedText(db, "profile_id", 36).as("profile_id"),
      boundedText(db, "root_folder_id", 36).as("root_folder_id"),
      boundedText(db, "audio_target", 256).as("audio_target"),
      "revision",
    ])
    .where("representation_id", "=", assignment.target.representationId)
    .limit(2)
    .execute();
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.audio_target === null ||
    row.profile_id !== assignment.assignment.profileId ||
    row.root_folder_id !== assignment.assignment.rootFolderId ||
    row.revision !== assignment.sequence ||
    !same(canonicalStoredJson(row.audio_target, 256), assignment.assignment.audioTarget)
  )
    return reject();
}

async function captureInSnapshot(
  db: Db,
  request: MusicDesiredRenditionBindingRequest
): Promise<MusicDesiredRenditionBinding> {
  const preparedBinding = await captureMusicRenditionBinding(db, request.target);
  if (!same(preparedBinding, request.preparedBinding)) return reject();
  const track = preparedBinding.tracks.find((candidate) => candidate.id === request.track.id);
  if (!track || !same(track, request.track)) return reject();
  const desiredAssignment = await readMusicRenditionDesiredAssignment(db, request.target);
  if (desiredAssignment.source !== "desired") return reject();
  await assertCanonicalAssignmentTarget(db, desiredAssignment);
  const profile = await readProfile(db, desiredAssignment.assignment.profileId);
  const profileResult = validateMusicRenditionSetupProfile(profile);
  const profileSlotKey = preparedBinding.slotKey;
  const slot = profileResult.slots.find((candidate) => candidate.key === profileSlotKey);
  if (!slot) return reject();
  const root = await readRoot(db, desiredAssignment.assignment.rootFolderId);
  const audioGoal = AudioRenditionTargetSchema.parse(desiredAssignment.assignment.audioTarget);
  // Explicit desired values override defaults; the unmodified slot remains provenance/routing.
  if (profile.domain !== "music" || profile.id !== desiredAssignment.assignment.profileId)
    return reject();
  const trackState = await readMusicRenditionTrackState(db, preparedBinding);
  if (!trackState.unmappedTracks.some((candidate) => candidate.id === request.track.id))
    return reject();
  const quality = await readMusicRenditionDesiredPolicy(
    db,
    preparedBinding,
    request.target.representationId,
    root.id
  );
  if (!compatible(audioGoal, quality)) return reject();
  const body = {
    kind: "music-desired-rendition" as const,
    version: 1 as const,
    target: request.target,
    track,
    preparedBinding,
    desiredAssignment,
    profile,
    profileSlotKey,
    slot,
    root,
    audioGoal,
    quality: validateQualityEvidence(quality, preparedBinding, root),
  };
  return validateSaved({ ...body, revision: revisionOf(body), canAcquire: false });
}

async function snapshot<T>(
  db: Db,
  representationId: string,
  read: (trx: Db) => Promise<T>
): Promise<T> {
  try {
    if (db.isTransaction) {
      if (
        !(await hasConsistentReadIsolation(db)) &&
        !hasMusicRepresentationWriteAdmission(db, representationId)
      )
        return reject();
      return await read(db);
    }
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    if (error instanceof MusicDesiredRenditionBindingError) throw error;
    return reject();
  }
}

/** Captures one exact desired, unmapped prepared track; this evidence grants no execution authority. */
export function captureMusicDesiredRenditionBinding(
  db: Db,
  raw: unknown
): Promise<MusicDesiredRenditionBinding> {
  const request = requestSnapshot(raw);
  return snapshot(db, request.target.representationId, (trx) => captureInSnapshot(trx, request));
}

/** Structural validation is not freshness; revalidation recaptures and compares every saved byte. */
export function validateSavedMusicDesiredRenditionBinding(
  value: unknown
): MusicDesiredRenditionBinding {
  return validateSaved(value);
}

export async function assertFreshMusicDesiredRenditionBinding(
  db: Db,
  value: unknown
): Promise<void> {
  const saved = validateSavedMusicDesiredRenditionBinding(value);
  const current = await captureMusicDesiredRenditionBinding(db, {
    target: saved.target,
    preparedBinding: saved.preparedBinding,
    track: saved.track,
  });
  if (!same(current, saved)) throw new MusicDesiredRenditionBindingError();
}
