import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { AudioRenditionTargetSchema, type AudioRenditionTarget } from "@mediarr/contracts";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { captureMusicImportBinding, type MusicImportBinding } from "./binding.js";
import { readMusicRenditionQualityPolicy, type MusicQualityEvidence } from "./quality-policy.js";

export interface MusicRenditionTarget {
  albumIdentityId: string;
  editionId: string;
  representationId: string;
}

/** Internal evidence includes a private root path. Never expose it as a public DTO or authority. */
export interface MusicRenditionBinding extends Omit<MusicImportBinding, "version"> {
  version: 2;
  representationId: string;
  contentRevision: string;
  configurationRevision: string;
  preparedConfigurationRevision: string;
  profileId: string;
  slotKey: string;
  root: { id: string; path: string; label: string };
  routing: { clientTag: string | null; required: boolean };
  audioGoal: AudioRenditionTarget;
  quality: MusicQualityEvidence;
  status: "prepared";
  canActivate: false;
  canAcquire: false;
}

export class MusicRenditionBindingError extends Error {
  readonly statusCode = 409;
  constructor() {
    super("Music rendition binding is invalid or changed; review the prepared configuration");
    this.name = "MusicRenditionBindingError";
  }
}

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value));
const rootPath = text(8192).refine(
  (value) =>
    (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) &&
    !value.split(/[\\/]/).includes("..")
);
const targetSchema = z
  .object({ albumIdentityId: uuid, editionId: uuid, representationId: uuid })
  .strict();
const contentSchema = z
  .object({
    version: z.literal(1),
    albumIdentityId: uuid,
    editionId: uuid,
    revision,
    artist: text(8192),
    title: text(8192),
    releaseYear: z.number().int().min(1).max(9999).nullable(),
    tracks: z
      .array(
        z
          .object({
            id: uuid,
            discNumber: z.number().int().min(1).max(2147483647),
            trackNumber: z.number().int().min(1).max(2147483647),
            title: text(8192),
            durationSeconds: z.number().min(0).nullable(),
          })
          .strict()
      )
      .min(1)
      .max(10_000),
  })
  .strict();
const slotSchema = z
  .object({
    key: text(32),
    label: text(64),
    qualityProfileId: uuid.nullable(),
    rootFolderId: uuid.nullable(),
    clientTag: text(32).nullable(),
    required: z.boolean(),
    audioTarget: AudioRenditionTargetSchema.optional(),
  })
  .passthrough();
const profileSlotsSchema = z
  .array(slotSchema)
  .min(1)
  .max(64)
  .refine((slots) => {
    const aliases = new Set<string>();
    for (const slot of slots) {
      for (const value of new Set([
        slot.key.toLowerCase(),
        (slot.clientTag ?? slot.key).toLowerCase(),
      ])) {
        if (aliases.has(value)) return false;
        aliases.add(value);
      }
    }
    return true;
  });
const peerList = z.array(text(256)).max(128);
const provenance = z
  .object({
    scopeType: z.enum([
      "default",
      "global",
      "domain",
      "library",
      "source",
      "tag",
      "entity",
      "edition",
      "representation",
    ]),
    scopeId: z.string().max(256).nullable(),
    assignmentId: uuid.optional(),
    version: z.number().int().min(1).optional(),
  })
  .strict();
const qualitySchema = z
  .object({
    version: z.literal(1),
    descriptor: z
      .object({
        domain: z.literal("music"),
        sourceId: z.string().regex(/^artist:[0-9a-f-]{36}$/i),
        entityId: uuid,
        editionId: uuid,
        libraryId: uuid,
        representationId: uuid,
      })
      .strict(),
    context: z.object({ year: z.number().int().min(1).max(9999).nullable() }).strict(),
    policy: z
      .object({
        requireComplete: z.boolean(),
        minFormatTier: z.enum(["lossless", "lossy"]),
        ignoredPeers: peerList,
        preferredPeers: peerList,
        renditionTarget: AudioRenditionTargetSchema.optional(),
      })
      .strict(),
    overrides: z.object({}).strict(),
    provenance: z
      .object({
        requireComplete: provenance,
        minFormatTier: provenance,
        ignoredPeers: provenance,
        preferredPeers: provenance,
        renditionTarget: provenance.optional(),
      })
      .strict(),
    revision,
  })
  .strict();
const bindingSchema = contentSchema
  .omit({ version: true })
  .extend({
    version: z.literal(2),
    representationId: uuid,
    contentRevision: revision,
    configurationRevision: revision,
    preparedConfigurationRevision: revision,
    profileId: uuid,
    slotKey: text(32),
    root: z.object({ id: uuid, path: rootPath, label: text(64) }).strict(),
    routing: z.object({ clientTag: text(32).nullable(), required: z.boolean() }).strict(),
    audioGoal: AudioRenditionTargetSchema,
    quality: qualitySchema,
    status: z.literal("prepared"),
    canActivate: z.literal(false),
    canAcquire: z.literal(false),
  })
  .strict();
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  try {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
  } catch {
    /* Caller evidence must not expose accessor or validation details. */
  }
  throw new MusicRenditionBindingError();
}
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new MusicRenditionBindingError();
}
function object(value: unknown): Record<string, unknown> {
  requireValid(value !== null && typeof value === "object" && !Array.isArray(value));
  requireValid(
    Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null
  );
  return value as Record<string, unknown>;
}
// Bound caller evidence before serialization, including cycles, accessors and custom toJSON.
function boundedEvidence(value: unknown): void {
  let nodes = 0,
    characters = 0;
  const visit = (entry: unknown, depth: number): void => {
    requireValid(++nodes <= 100_000 && depth <= 8);
    if (entry === null || typeof entry === "boolean") return;
    if (typeof entry === "number") {
      requireValid(Number.isFinite(entry));
      return;
    }
    if (typeof entry === "string") {
      characters += entry.length;
      requireValid(entry.length <= 8192 && characters <= 84_000_000);
      return;
    }
    if (Array.isArray(entry)) {
      requireValid(
        Object.getPrototypeOf(entry) === Array.prototype &&
          entry.length <= 10_000 &&
          Reflect.ownKeys(entry).length === entry.length + 1
      );
      for (let index = 0; index < entry.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(entry, String(index));
        requireValid(descriptor && "value" in descriptor);
        visit(descriptor.value, depth + 1);
      }
      return;
    }
    const row = object(entry);
    const keys = Reflect.ownKeys(row);
    requireValid(keys.length <= 64);
    for (const key of keys) {
      requireValid(typeof key === "string" && key.length <= 256 && key !== "toJSON");
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      requireValid(descriptor && "value" in descriptor && descriptor.enumerable);
      visit(descriptor.value, depth + 1);
    }
  };
  visit(value, 0);
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Pure configuration validation, shared by binding capture and initial setup review. */
export function validateMusicRenditionSetupProfile(value: unknown) {
  const profile = parse(
    z
      .object({
        id: uuid,
        domain: z.literal("music"),
        is_default: z.union([z.literal(0), z.literal(1)]),
        name: text(80),
        slots: z.string().max(65536),
        updated_at: text(64),
      })
      .strict(),
    value
  );
  const slots = parse(profileSlotsSchema, json(profile.slots, 65536));
  for (const slot of slots)
    requireValid(
      slot.qualityProfileId === null && slot.rootFolderId !== null && slot.audioTarget !== undefined
    );
  return { profile, slots };
}

export function validateMusicRenditionRoot(value: unknown) {
  return parse(
    z.object({ id: uuid, domain: z.literal("music"), path: rootPath, label: text(64) }).strict(),
    value
  );
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const byteLength = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;
const boundedText = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${byteLength(db, column)} <= ${max} then ${sql.ref(column)} else null end`;
function json(value: string | null, max: number): unknown {
  if (value === null || Buffer.byteLength(value) > max) throw new MusicRenditionBindingError();
  return JSON.parse(value);
}
async function snapshot<T>(
  db: Db,
  representationId: string,
  read: (trx: Db) => Promise<T>
): Promise<T> {
  try {
    if (db.isTransaction) {
      if (
        !hasMusicRepresentationWriteAdmission(db, representationId) &&
        !(await hasConsistentReadIsolation(db))
      )
        throw new MusicRenditionBindingError();
      return await read(db);
    }
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch {
    throw new MusicRenditionBindingError();
  }
}

async function configuration(db: Db, target: MusicRenditionTarget) {
  const rows = await db
    .selectFrom("music_representations as representation")
    .innerJoin("album_editions as edition", "edition.id", "representation.edition_id")
    .select([
      "representation.id",
      "representation.edition_id",
      "representation.profile_id",
      "representation.root_folder_id",
      "representation.slot_key",
      "representation.configuration_revision",
      "representation.status",
      boundedText(db, "representation.audio_target", 1024).as("audio_target"),
    ])
    .where("edition.album_group_identity_id", "=", target.albumIdentityId)
    .orderBy("representation.id")
    .limit(65)
    .execute();
  if (rows.length > 64) throw new MusicRenditionBindingError();
  const row = parse(
    z
      .object({
        id: uuid,
        edition_id: uuid,
        profile_id: uuid,
        root_folder_id: uuid,
        slot_key: text(32),
        configuration_revision: revision,
        status: z.literal("prepared"),
        audio_target: z.string().max(1024),
      })
      .strict(),
    rows.find((row) => row.id === target.representationId)
  );
  if (row.edition_id !== target.editionId) throw new MusicRenditionBindingError();
  const audioGoal = parse(AudioRenditionTargetSchema, json(row.audio_target, 1024));
  const rawProfile = await db
    .selectFrom("representation_profiles")
    .select([
      "id",
      "domain",
      "is_default",
      boundedText(db, "name", 320).as("name"),
      boundedText(db, "slots", 65536).as("slots"),
    ])
    .where("id", "=", row.profile_id)
    .executeTakeFirst();
  const profile = parse(
    z
      .object({
        id: uuid,
        domain: z.literal("music"),
        is_default: z.union([z.literal(0), z.literal(1)]),
        name: text(80),
        slots: z.string().max(65536),
      })
      .strict(),
    rawProfile
  );
  const slots = parse(profileSlotsSchema, json(profile.slots, 65536));
  const slot = slots.find((entry) => entry.key === row.slot_key);
  if (
    !slot ||
    slot.qualityProfileId !== null ||
    slot.rootFolderId !== row.root_folder_id ||
    !slot.audioTarget ||
    !same(slot.audioTarget, audioGoal)
  )
    throw new MusicRenditionBindingError();
  const rawRoot = await db
    .selectFrom("root_folders")
    .select([
      "id",
      "domain",
      boundedText(db, "path", 8192).as("path"),
      boundedText(db, "label", 256).as("label"),
    ])
    .where("id", "=", row.root_folder_id)
    .executeTakeFirst();
  const root = parse(
    z.object({ id: uuid, domain: z.literal("music"), path: rootPath, label: text(64) }).strict(),
    rawRoot
  );
  return { row, profile, slots, slot, root, goal: audioGoal };
}

async function capture(db: Db, target: MusicRenditionTarget): Promise<MusicRenditionBinding> {
  const config = await configuration(db, target);
  const legacy = parse(contentSchema, await captureMusicImportBinding(db, target.albumIdentityId));
  if (legacy.editionId !== target.editionId) throw new MusicRenditionBindingError();
  const quality = await readMusicRenditionQualityPolicy(
    db,
    legacy,
    target.representationId,
    config.root.id
  );
  boundedEvidence(quality);
  parse(qualitySchema, quality);
  if (
    (config.goal.tier === "lossy" && quality.policy.minFormatTier === "lossless") ||
    (quality.policy.renditionTarget &&
      (quality.policy.renditionTarget.tier !== config.goal.tier ||
        (quality.policy.renditionTarget.codec !== undefined &&
          quality.policy.renditionTarget.codec !== config.goal.codec)))
  )
    throw new MusicRenditionBindingError();
  const configurationRevision = hash(config);
  const binding: MusicRenditionBinding = {
    ...legacy,
    version: 2,
    representationId: target.representationId,
    contentRevision: legacy.revision,
    configurationRevision,
    preparedConfigurationRevision: config.row.configuration_revision,
    profileId: config.profile.id,
    slotKey: config.row.slot_key,
    root: { id: config.root.id, path: config.root.path, label: config.root.label },
    routing: { clientTag: config.slot.clientTag, required: config.slot.required },
    audioGoal: config.goal,
    quality,
    status: "prepared",
    canActivate: false,
    canAcquire: false,
    revision: hash({
      version: 2,
      representationId: target.representationId,
      contentRevision: legacy.revision,
      configurationRevision,
      policyRevision: quality.revision,
    }),
  };
  boundedEvidence(binding);
  parse(bindingSchema, binding);
  return binding;
}

/** READ ONLY evidence for one exact selected edition and prepared slot; no execution authority. */
export async function captureMusicRenditionBinding(
  db: Db,
  input: MusicRenditionTarget
): Promise<MusicRenditionBinding> {
  boundedEvidence(input);
  const validated = parse(targetSchema, input);
  return snapshot(db, validated.representationId, (trx) => capture(trx, validated));
}

/** Quality shape/bounds only; callers must bind its scope and establish freshness separately. */
export function validateSavedMusicRenditionQuality(saved: unknown): MusicQualityEvidence {
  boundedEvidence(saved);
  parse(qualitySchema, saved);
  // As with saved bindings, preserve wire order; bounds reject explicit undefined fields.
  return saved as MusicQualityEvidence;
}

/** Pure shape/bounds validation for stored evidence; it conveys no freshness or execution authority. */
export function validateSavedMusicRenditionBinding(saved: unknown): MusicRenditionBinding {
  boundedEvidence(saved);
  parse(bindingSchema, saved);
  // Keep the validated original wire order; boundedEvidence also forbids explicit undefined fields.
  return saved as MusicRenditionBinding;
}

export async function assertMusicRenditionBinding(db: Db, saved: unknown): Promise<void> {
  const binding = validateSavedMusicRenditionBinding(saved);
  const validated = parse(targetSchema, {
    albumIdentityId: binding.albumIdentityId,
    editionId: binding.editionId,
    representationId: binding.representationId,
  });
  return snapshot(db, validated.representationId, async (trx) => {
    // Exact comparison to recaptured typed evidence rejects all extra fields and forged hashes.
    const current = await capture(trx, validated);
    if (!same(current, saved)) throw new MusicRenditionBindingError();
  });
}
