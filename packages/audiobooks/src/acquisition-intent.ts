import { createHash } from "node:crypto";
import path from "node:path";
import {
  AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE,
  AudiobookDesiredAssignmentValuesSchema,
  AudioRenditionTargetSchema,
  type AudioRenditionTarget,
} from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { requireAudiobookMetadata, type AuthorizeAudiobookMetadata } from "./fulfillment.js";
import {
  parseAudiobookRepresentationWishDescriptor,
  type AudiobookRepresentationWishDescriptor,
} from "./representation-wishes.js";

interface AudiobookAcquisitionPayloadBase {
  editionId: string;
  manual: boolean;
  materialBindingSha256: string;
  policySha256: string;
  qualityProfileId: string | null;
  resolvedProfileId: string;
  audioTarget: AudioRenditionTarget;
  libraryRoot: string;
  /**
   * Ledger #286: present only when this acquisition fills a representation wish beside the current
   * copy. Absent keys keep every earlier payload byte-identical.
   */
  representationWish?: AudiobookRepresentationWishDescriptor;
}

/** Stored desired-row evidence only. Neither hash grants root or acquisition capability. */
export interface AudiobookDesiredAssignmentDescriptor {
  sequence: number;
  assignmentSha256: string;
  rootAuthoritySha256: string;
}
export interface AudiobookAcquisitionPayloadV1 extends AudiobookAcquisitionPayloadBase {
  version: 1;
}
export interface AudiobookAcquisitionPayloadV2 extends AudiobookAcquisitionPayloadBase {
  version: 2;
  desiredAssignment: AudiobookDesiredAssignmentDescriptor;
}
export type AudiobookAcquisitionPayload =
  AudiobookAcquisitionPayloadV1 | AudiobookAcquisitionPayloadV2;

export class AudiobookAcquisitionIntentError extends Error {
  constructor() {
    super("Audiobook acquisition intent or retained handoff proof is unavailable or changed.");
    this.name = "AudiobookAcquisitionIntentError";
  }
}
const invalid = () => new AudiobookAcquisitionIntentError();
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const timestamp = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length !== 24 || !Number.isFinite(Date.parse(value)))
    return false;
  return new Date(value).toISOString() === value;
};
const keys = [
  "version",
  "editionId",
  "manual",
  "materialBindingSha256",
  "policySha256",
  "qualityProfileId",
  "resolvedProfileId",
  "audioTarget",
  "libraryRoot",
];

const sha256 = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const desiredSequence = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE;

export function parseAudiobookDesiredAssignmentDescriptor(
  value: unknown
): AudiobookDesiredAssignmentDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const descriptor = value as Record<string, unknown>;
  const fields = ["sequence", "assignmentSha256", "rootAuthoritySha256"];
  if (
    Object.keys(descriptor).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(descriptor, key)) ||
    !desiredSequence(descriptor.sequence) ||
    !sha256(descriptor.assignmentSha256) ||
    !sha256(descriptor.rootAuthoritySha256)
  )
    throw invalid();
  return {
    sequence: descriptor.sequence,
    assignmentSha256: descriptor.assignmentSha256,
    rootAuthoritySha256: descriptor.rootAuthoritySha256,
  };
}

/** Stable operational binding: excludes review revisions, policy edits and Edition timestamps. */
export function audiobookDesiredAssignmentSha256(sequence: number, assignment: unknown): string {
  const values = AudiobookDesiredAssignmentValuesSchema.safeParse(assignment);
  if (!desiredSequence(sequence) || !values.success) throw invalid();
  return digest({ source: "desired", sequence, assignment: values.data });
}

export function parseAudiobookAcquisitionPayload(raw: string): AudiobookAcquisitionPayload {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 16_384) throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const p = value as Record<string, unknown>;
  const payloadKeys = [
    ...keys,
    ...(p.version === 2 ? ["desiredAssignment"] : []),
    ...(Object.hasOwn(p, "representationWish") ? ["representationWish"] : []),
  ];
  if (
    Object.keys(p).length !== payloadKeys.length ||
    payloadKeys.some((key) => !Object.hasOwn(p, key)) ||
    (p.version !== 1 && p.version !== 2) ||
    !uuid(p.editionId) ||
    typeof p.manual !== "boolean" ||
    ![p.materialBindingSha256, p.policySha256].every(
      (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
    ) ||
    !(p.qualityProfileId === null || uuid(p.qualityProfileId)) ||
    !uuid(p.resolvedProfileId) ||
    typeof p.libraryRoot !== "string" ||
    p.libraryRoot.includes("\0") ||
    Buffer.byteLength(p.libraryRoot, "utf8") > 4096 ||
    !path.isAbsolute(p.libraryRoot)
  )
    throw invalid();
  const target = AudioRenditionTargetSchema.safeParse(p.audioTarget);
  if (!target.success) throw invalid();
  let representationWish: AudiobookRepresentationWishDescriptor | undefined;
  if (Object.hasOwn(p, "representationWish")) {
    try {
      representationWish = parseAudiobookRepresentationWishDescriptor(p.representationWish);
    } catch {
      throw invalid();
    }
  }
  return {
    ...p,
    audioTarget: target.data,
    ...(p.version === 2
      ? { desiredAssignment: parseAudiobookDesiredAssignmentDescriptor(p.desiredAssignment) }
      : {}),
    ...(representationWish ? { representationWish } : {}),
  } as AudiobookAcquisitionPayload;
}

export function serializeAudiobookAcquisitionPayload(payload: AudiobookAcquisitionPayload): string {
  let raw: string;
  try {
    raw = JSON.stringify(payload);
  } catch {
    throw invalid();
  }
  const p = parseAudiobookAcquisitionPayload(raw);
  return JSON.stringify({
    version: p.version,
    editionId: p.editionId,
    manual: p.manual,
    materialBindingSha256: p.materialBindingSha256,
    policySha256: p.policySha256,
    qualityProfileId: p.qualityProfileId,
    resolvedProfileId: p.resolvedProfileId,
    audioTarget: p.audioTarget,
    libraryRoot: p.libraryRoot,
    ...(p.version === 2 ? { desiredAssignment: p.desiredAssignment } : {}),
    ...(p.representationWish
      ? {
          representationWish: {
            id: p.representationWish.id,
            purpose: p.representationWish.purpose,
            label: p.representationWish.label,
            sourceRepresentationId: p.representationWish.sourceRepresentationId,
          },
        }
      : {}),
  });
}

export interface AudiobookAcquisitionIntent {
  grabId: string;
  payload: AudiobookAcquisitionPayload;
  /** Exact persisted JSON, never reconstructed from mutable policy or metadata. */
  rawPayload: string;
  status: "pending" | "journaled" | "completed";
  planId: string | null;
  representationId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  revision: string;
}

async function canonicalEdition(db: Db, editionId: string) {
  const row = await db
    .selectFrom("audiobook_editions as e")
    .innerJoin("media_identities as i", "i.id", "e.identity_id")
    .select("e.identity_id")
    .where("e.identity_id", "=", editionId)
    .where("i.kind", "=", "audiobook-edition")
    .executeTakeFirst();
  if (!row) throw invalid();
}

async function planProof(
  db: Db,
  intent: Pick<AudiobookAcquisitionIntent, "payload" | "planId">,
  representationId?: string
) {
  if (!uuid(intent.planId)) throw invalid();
  const row = await db
    .selectFrom("import_plans as p")
    .innerJoin("audiobook_import_fulfillments as f", "f.plan_id", "p.id")
    .select([
      "p.status as planStatus",
      "p.completed_at as planCompletedAt",
      "f.status as fulfillmentStatus",
      "f.edition_identity_id as editionId",
      "f.representation_id as representationId",
      "f.completed_at as completedAt",
    ])
    .where("p.id", "=", intent.planId)
    .executeTakeFirst();
  if (
    !row ||
    row.editionId !== intent.payload.editionId ||
    !["planned", "executing", "completed", "failed", "needs_review", "invalidated"].includes(
      row.planStatus
    ) ||
    !["pending", "completed"].includes(row.fulfillmentStatus) ||
    (row.fulfillmentStatus === "pending" &&
      (row.representationId !== null || row.completedAt !== null)) ||
    (row.fulfillmentStatus === "completed" &&
      (!uuid(row.representationId) || !timestamp(row.completedAt)))
  )
    throw invalid();
  if (representationId !== undefined) {
    if (
      !uuid(representationId) ||
      row.planStatus !== "completed" ||
      !timestamp(row.planCompletedAt) ||
      row.fulfillmentStatus !== "completed" ||
      row.representationId !== representationId
    )
      throw invalid();
    const representation = await db
      .selectFrom("audiobook_representations")
      .select(["edition_identity_id", "source", "status", "kind"])
      .where("id", "=", representationId)
      .executeTakeFirst();
    if (
      !representation ||
      representation.edition_identity_id !== intent.payload.editionId ||
      representation.source !== "acquired" ||
      representation.status !== "filled" ||
      !["single-file", "multi-file"].includes(representation.kind)
    )
      throw invalid();
  }
}

async function read(db: Db, grabId: string): Promise<AudiobookAcquisitionIntent | null> {
  if (!uuid(grabId)) throw invalid();
  const row = await db
    .selectFrom("audiobook_acquisition_intents")
    .select([
      "grab_id",
      "edition_identity_id",
      "status",
      "plan_id",
      "representation_id",
      "created_at",
      "updated_at",
      "completed_at",
      sql<
        string | null
      >`case when ${isPostgresDb(db) ? sql`octet_length(payload)` : sql`length(cast(payload as blob))`} <= 16384 then payload else null end`.as(
        "payload"
      ),
    ])
    .where("grab_id", "=", grabId)
    .executeTakeFirst();
  if (!row) return null;
  if (row.payload === null) throw invalid();
  const payload = parseAudiobookAcquisitionPayload(row.payload);
  if (
    row.grab_id !== grabId ||
    row.edition_identity_id !== payload.editionId ||
    !timestamp(row.created_at) ||
    !timestamp(row.updated_at) ||
    row.updated_at < row.created_at
  )
    throw invalid();
  const grab = await db
    .selectFrom("grabs")
    .select("resource_ref")
    .where("id", "=", grabId)
    .executeTakeFirst();
  if (grab?.resource_ref !== `audiobook-edition:${payload.editionId}`) throw invalid();
  await canonicalEdition(db, payload.editionId);
  const pending =
    row.status === "pending" &&
    row.plan_id === null &&
    row.representation_id === null &&
    row.completed_at === null;
  const journaled =
    row.status === "journaled" &&
    uuid(row.plan_id) &&
    row.representation_id === null &&
    row.completed_at === null;
  const completed =
    row.status === "completed" &&
    uuid(row.plan_id) &&
    uuid(row.representation_id) &&
    timestamp(row.completed_at) &&
    row.completed_at >= row.created_at &&
    row.completed_at <= row.updated_at;
  if (!pending && !journaled && !completed) throw invalid();
  const result: AudiobookAcquisitionIntent = {
    grabId,
    payload,
    rawPayload: row.payload,
    status: row.status,
    planId: row.plan_id,
    representationId: row.representation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    revision: digest(row),
  };
  if (!pending) await planProof(db, result, completed ? row.representation_id! : undefined);
  return result;
}

export async function readAudiobookAcquisitionIntent(
  db: Db,
  grabId: string
): Promise<AudiobookAcquisitionIntent | null> {
  if (db.isTransaction) return read(db, grabId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => read(trx, grabId));
}

function requireTransaction(db: Db) {
  if (!db.isTransaction) throw invalid();
}
async function lockIntent(db: Db, grabId: string) {
  requireTransaction(db);
  if (!uuid(grabId)) throw invalid();
  await db
    .updateTable("audiobook_acquisition_intents")
    .set({ updated_at: sql.ref("updated_at") })
    .where("grab_id", "=", grabId)
    .execute();
}
async function current(db: Db, expected: AudiobookAcquisitionIntent) {
  const retained = await read(db, expected.grabId);
  if (!retained || retained.revision !== expected.revision) throw invalid();
  return retained;
}
const advance = (before: AudiobookAcquisitionIntent) =>
  new Date(Math.max(Date.now(), Date.parse(before.updatedAt) + 1)).toISOString();

export async function recordAudiobookAcquisitionIntent(
  db: Db,
  grabId: string,
  payload: AudiobookAcquisitionPayload,
  authorize: AuthorizeAudiobookMetadata
): Promise<AudiobookAcquisitionIntent> {
  requireTransaction(db);
  const raw = serializeAudiobookAcquisitionPayload(payload);
  const parsed = parseAudiobookAcquisitionPayload(raw);
  if (!uuid(grabId)) throw invalid();
  await requireAudiobookMetadata(authorize, db);
  // Serialize admission against dispatch; a legacy grab never gains authority after it was sent.
  await db
    .updateTable("grabs")
    .set({ id: sql.ref("id") })
    .where("id", "=", grabId)
    .execute();
  const existing = await read(db, grabId);
  if (existing) {
    if (serializeAudiobookAcquisitionPayload(existing.payload) !== raw) throw invalid();
    await requireAudiobookMetadata(authorize, db);
    return current(db, existing);
  }
  const assertPending = async () => {
    const grab = await db
      .selectFrom("grabs")
      .select(["resource_ref", "status"])
      .where("id", "=", grabId)
      .executeTakeFirst();
    if (
      !grab ||
      grab.status !== "pending" ||
      grab.resource_ref !== `audiobook-edition:${parsed.editionId}`
    )
      throw invalid();
    await canonicalEdition(db, parsed.editionId);
  };
  await assertPending();
  const stamp = nowIso();
  await db
    .insertInto("audiobook_acquisition_intents")
    .values({
      grab_id: grabId,
      edition_identity_id: parsed.editionId,
      payload: raw,
      status: "pending",
      plan_id: null,
      representation_id: null,
      created_at: stamp,
      updated_at: stamp,
      completed_at: null,
    })
    .execute();
  const recorded = (await read(db, grabId))!;
  await requireAudiobookMetadata(authorize, db);
  await assertPending();
  return current(db, recorded);
}

export async function linkAudiobookAcquisitionPlan(
  db: Db,
  grabId: string,
  planId: string,
  authorize: AuthorizeAudiobookMetadata
): Promise<AudiobookAcquisitionIntent> {
  requireTransaction(db);
  if (!uuid(planId)) throw invalid();
  await requireAudiobookMetadata(authorize, db);
  await lockIntent(db, grabId);
  const before = await read(db, grabId);
  if (
    !before ||
    (before.status !== "pending" && !(before.status === "journaled" && before.planId === planId))
  )
    throw invalid();
  // These rows are written by the caller's same journal transaction or retained recovery transaction.
  await db
    .updateTable("import_plans")
    .set({ id: sql.ref("id") })
    .where("id", "=", planId)
    .execute();
  await db
    .updateTable("audiobook_import_fulfillments")
    .set({ plan_id: sql.ref("plan_id") })
    .where("plan_id", "=", planId)
    .execute();
  await planProof(db, { ...before, planId });
  if (before.status === "pending") {
    const changed = await db
      .updateTable("audiobook_acquisition_intents")
      .set({ status: "journaled", plan_id: planId, updated_at: advance(before) })
      .where("grab_id", "=", grabId)
      .where("payload", "=", before.rawPayload)
      .where("status", "=", "pending")
      .where("updated_at", "=", before.updatedAt)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) throw invalid();
  }
  const linked = (await read(db, grabId))!;
  await requireAudiobookMetadata(authorize, db);
  return current(db, linked);
}

export async function completeAudiobookAcquisitionIntent(
  db: Db,
  grabId: string,
  representationId: string,
  authorize: AuthorizeAudiobookMetadata
): Promise<AudiobookAcquisitionIntent> {
  requireTransaction(db);
  if (!uuid(representationId)) throw invalid();
  await requireAudiobookMetadata(authorize, db);
  await lockIntent(db, grabId);
  const before = await read(db, grabId);
  if (
    !before ||
    before.status === "pending" ||
    (before.status === "completed" && before.representationId !== representationId)
  )
    throw invalid();
  await db
    .updateTable("import_plans")
    .set({ id: sql.ref("id") })
    .where("id", "=", before.planId!)
    .execute();
  await db
    .updateTable("audiobook_import_fulfillments")
    .set({ plan_id: sql.ref("plan_id") })
    .where("plan_id", "=", before.planId!)
    .execute();
  await db
    .updateTable("audiobook_representations")
    .set({ id: sql.ref("id") })
    .where("id", "=", representationId)
    .execute();
  await planProof(db, before, representationId);
  if (before.status === "journaled") {
    const stamp = advance(before);
    const changed = await db
      .updateTable("audiobook_acquisition_intents")
      .set({
        status: "completed",
        representation_id: representationId,
        completed_at: stamp,
        updated_at: stamp,
      })
      .where("grab_id", "=", grabId)
      .where("payload", "=", before.rawPayload)
      .where("status", "=", "journaled")
      .where("plan_id", "=", before.planId!)
      .where("updated_at", "=", before.updatedAt)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) throw invalid();
  }
  const completed = (await read(db, grabId))!;
  await requireAudiobookMetadata(authorize, db);
  return current(db, completed);
}
