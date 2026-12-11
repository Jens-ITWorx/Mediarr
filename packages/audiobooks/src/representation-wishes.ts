import { createHash } from "node:crypto";
import {
  AudioRenditionTargetSchema,
  audioCodecQualityTier,
  type AudioRenditionTarget,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { inspectAudiobookJobsForReadiness } from "./job-history.js";

/**
 * Ledger #286 — representation search and automatic upgrade detection for audiobook editions.
 *
 * A *wish* asks for ONE extra representation beside the current copy. It is acquired through the
 * normal Audio acquisition path (admission, Hunt, explanation, journaled import), lands in its own
 * sibling folder as a non-default representation and never touches the current copy's files,
 * parts, chapters or default flag. An upgrade is the same flow with the profile target; the
 * superseded copy is only ever retired by a separate reviewed deletion.
 */
export type AudiobookRepresentationWishPurpose = "alternative" | "upgrade";

/** The exact wish evidence an acquisition intent carries (part of its immutable payload). */
export interface AudiobookRepresentationWishDescriptor {
  id: string;
  purpose: AudiobookRepresentationWishPurpose;
  label: string;
  sourceRepresentationId: string | null;
}

export class AudiobookRepresentationWishError extends Error {
  constructor(message = "Audiobook representation wish evidence is invalid or unavailable") {
    super(message);
    this.name = "AudiobookRepresentationWishError";
  }
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
/** A folder-safe suffix: never a path separator, dot segment or control character. */
export const AUDIOBOOK_WISH_LABEL = /^[A-Za-z0-9][A-Za-z0-9 +-]{0,31}$/;
const uuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export function parseAudiobookRepresentationWishDescriptor(
  value: unknown
): AudiobookRepresentationWishDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AudiobookRepresentationWishError();
  const v = value as Record<string, unknown>;
  const keys = ["id", "purpose", "label", "sourceRepresentationId"];
  if (
    Object.keys(v).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(v, key)) ||
    !uuid(v.id) ||
    (v.purpose !== "alternative" && v.purpose !== "upgrade") ||
    typeof v.label !== "string" ||
    !AUDIOBOOK_WISH_LABEL.test(v.label) ||
    !(v.sourceRepresentationId === null || uuid(v.sourceRepresentationId))
  )
    throw new AudiobookRepresentationWishError();
  return {
    id: v.id,
    purpose: v.purpose,
    label: v.label,
    sourceRepresentationId: v.sourceRepresentationId,
  };
}

/** Human, folder-safe label of a rendition goal ("FLAC", "OPUS", "Lossless", "Lossy"). */
export function audiobookRepresentationLabel(target: AudioRenditionTarget): string {
  if (target.codec)
    return target.codec
      .toUpperCase()
      .replace(/[^A-Z0-9+-]/g, "-")
      .slice(0, 32);
  return target.tier === "lossless" ? "Lossless" : "Lossy";
}

/** The measured container family the import recorded (probe `audioFamily`) → its codec. */
export function audiobookContainerCodec(container: string | null): string | null {
  switch (container) {
    case "mpeg-audio":
      return "mp3";
    case "alac":
      return "alac";
    case "mp4-aac":
    case "aac-adts":
      return "aac";
    case "opus":
      return "opus";
    case "vorbis":
      return "vorbis";
    case "flac":
      return "flac";
    default:
      return null;
  }
}

export interface AudiobookCutoffRepresentation {
  id: string;
  status: string;
  container: string | null;
  isDefault: boolean;
  singleM4b?: boolean | null;
}
export type AudiobookCutoffState =
  /** a current copy meets (or exceeds) the profile target */
  | "met"
  /** every current copy is below the profile target: an upgrade is wanted */
  | "unmet"
  /** the measured codec of a current copy is unknown; never guessed into an upgrade */
  | "unknown"
  /** the profile does not allow upgrades */
  | "upgrades_disabled"
  /** the policy could not be read consistently; nothing may be decided from this evaluation */
  | "unavailable"
  /** no current copy: this is a Missing item, not a cutoff item */
  | "not_applicable";
export interface AudiobookCutoffEvaluation {
  state: AudiobookCutoffState;
  reason: string;
  target: AudioRenditionTarget | null;
  container?: "m4b";
  /** the copy an upgrade would supersede (the default filled one, else the oldest filled one) */
  currentRepresentationId: string | null;
  representations: {
    id: string;
    codec: string | null;
    tier: "lossless" | "lossy" | "unknown";
    meets: boolean | null;
  }[];
}

/**
 * Cutoff of the existing Audio quality policy (PR247): the rendition target's tier and, when it
 * names one, its codec. Evidence is the measured stream family the journaled import recorded for
 * each filled representation. A lossless copy meets a lossy goal (it is above the cutoff; turning
 * it into the lossy rendition is the separate desired-generation flow). Part layout and chapters
 * are not cutoff criteria of that policy, so they never create an upgrade on their own.
 */
export function evaluateAudiobookCutoff(input: {
  target: unknown;
  container?: "m4b";
  upgradesAllowed: boolean;
  representations: readonly AudiobookCutoffRepresentation[];
  /** set when the effective policy could not be read: an explicit, non-decision state */
  unavailable?: string;
}): AudiobookCutoffEvaluation {
  const filled = input.representations.filter((rep) => rep.status === "filled");
  const parsed = AudioRenditionTargetSchema.safeParse(input.target);
  const current = filled.find((rep) => rep.isDefault)?.id ?? filled[0]?.id ?? null;
  const base = {
    currentRepresentationId: current,
    ...(input.container ? { container: input.container } : {}),
  };
  if (input.unavailable !== undefined)
    return {
      ...base,
      state: "unavailable",
      reason: input.unavailable,
      target: null,
      representations: filled.map((rep) => ({
        id: rep.id,
        codec: audiobookContainerCodec(rep.container),
        tier: audioCodecQualityTier(audiobookContainerCodec(rep.container)),
        meets: null,
      })),
    };
  if (!filled.length)
    return {
      ...base,
      state: "not_applicable",
      reason: "The edition has no complete copy yet; it is a Missing item.",
      target: parsed.success ? parsed.data : null,
      representations: [],
    };
  if (!parsed.success)
    return {
      ...base,
      state: "unknown",
      reason: "The Audio quality policy target is missing or invalid.",
      target: null,
      representations: filled.map((rep) => ({
        id: rep.id,
        codec: audiobookContainerCodec(rep.container),
        tier: audioCodecQualityTier(audiobookContainerCodec(rep.container)),
        meets: null,
      })),
    };
  const target = parsed.data;
  const representations = filled.map((rep) => {
    const codec = audiobookContainerCodec(rep.container);
    const tier = audioCodecQualityTier(codec);
    const meets =
      input.container === "m4b" && rep.singleM4b !== true
        ? rep.singleM4b === false
          ? false
          : null
        : tier === "unknown"
          ? null
          : target.tier === "lossy" && tier === "lossless"
            ? true
            : tier === target.tier && (!target.codec || codec === target.codec);
    return { id: rep.id, codec, tier, meets };
  });
  const goal =
    (target.codec ? `${target.codec.toUpperCase()} (${target.tier})` : target.tier) +
    (input.container === "m4b" ? " / single-file M4B" : "");
  if (representations.some((rep) => rep.meets === true))
    return {
      ...base,
      state: "met",
      reason: `A current copy meets the ${goal} cutoff.`,
      target,
      representations,
    };
  if (representations.some((rep) => rep.meets === null))
    return {
      ...base,
      state: "unknown",
      reason: "The measured codec of a current copy is unknown; rescan it before an upgrade.",
      target,
      representations,
    };
  if (!input.upgradesAllowed)
    return {
      ...base,
      state: "upgrades_disabled",
      reason: `The current copy is below the ${goal} cutoff, but the quality profile does not allow upgrades.`,
      target,
      representations,
    };
  const worst = representations.find((rep) => rep.id === current) ?? representations[0]!;
  return {
    ...base,
    state: "unmet",
    reason: `Current copy is ${worst.codec?.toUpperCase() ?? "unknown"} (${worst.tier}), below the ${goal} cutoff.`,
    target,
    representations,
  };
}

export interface AudiobookRepresentationWish {
  id: string;
  editionId: string;
  purpose: AudiobookRepresentationWishPurpose;
  /** null: follow the edition's current profile target */
  audioTarget: AudioRenditionTarget | null;
  label: string;
  sourceRepresentationId: string | null;
  status: "wanted" | "filled" | "cancelled";
  representationId: string | null;
  reason: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

const bounded = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${isPostgresDb(db) ? sql`octet_length(${sql.ref(column)})` : sql`length(cast(${sql.ref(column)} as blob))`} <= ${max} then ${sql.ref(column)} else null end`;

function toWish(row: Record<string, unknown>): AudiobookRepresentationWish {
  const target =
    row.audio_target === null
      ? null
      : (() => {
          if (typeof row.audio_target !== "string") throw new AudiobookRepresentationWishError();
          const parsed = AudioRenditionTargetSchema.safeParse(JSON.parse(row.audio_target));
          if (!parsed.success) throw new AudiobookRepresentationWishError();
          return parsed.data;
        })();
  if (
    !uuid(row.id) ||
    !uuid(row.edition_identity_id) ||
    (row.purpose !== "alternative" && row.purpose !== "upgrade") ||
    typeof row.label !== "string" ||
    !AUDIOBOOK_WISH_LABEL.test(row.label) ||
    !(row.source_representation_id === null || uuid(row.source_representation_id)) ||
    !["wanted", "filled", "cancelled"].includes(row.status as string) ||
    !(row.representation_id === null || uuid(row.representation_id)) ||
    (row.purpose === "alternative" && target === null)
  )
    throw new AudiobookRepresentationWishError();
  return {
    id: row.id,
    editionId: row.edition_identity_id,
    purpose: row.purpose,
    audioTarget: target,
    label: row.label,
    sourceRepresentationId: row.source_representation_id as string | null,
    status: row.status as AudiobookRepresentationWish["status"],
    representationId: row.representation_id as string | null,
    reason: (row.reason as string | null) ?? null,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

const wishColumns = (db: Db) =>
  [
    bounded(db, "id", 36).as("id"),
    bounded(db, "edition_identity_id", 36).as("edition_identity_id"),
    bounded(db, "purpose", 16).as("purpose"),
    bounded(db, "audio_target", 256).as("audio_target"),
    bounded(db, "label", 64).as("label"),
    bounded(db, "source_representation_id", 36).as("source_representation_id"),
    bounded(db, "status", 16).as("status"),
    bounded(db, "representation_id", 36).as("representation_id"),
    bounded(db, "reason", 1024).as("reason"),
    bounded(db, "created_by", 256).as("created_by"),
    "created_at",
    "updated_at",
  ] as const;

/** The edition's one wanted wish (corrupt evidence throws instead of being ignored). */
export async function readOpenAudiobookRepresentationWish(
  db: Db,
  editionId: string
): Promise<AudiobookRepresentationWish | null> {
  const rows = await db
    .selectFrom("audiobook_representation_wishes")
    .select(wishColumns(db))
    .where("edition_identity_id", "=", editionId)
    .where("status", "=", "wanted")
    .limit(2)
    .execute();
  if (rows.length > 1) throw new AudiobookRepresentationWishError();
  return rows[0] ? toWish(rows[0] as Record<string, unknown>) : null;
}

export async function readAudiobookRepresentationWish(
  db: Db,
  wishId: string
): Promise<AudiobookRepresentationWish | null> {
  if (!uuid(wishId)) return null;
  const row = await db
    .selectFrom("audiobook_representation_wishes")
    .select(wishColumns(db))
    .where("id", "=", wishId)
    .executeTakeFirst();
  return row ? toWish(row as Record<string, unknown>) : null;
}

export async function listAudiobookRepresentationWishes(
  db: Db,
  editionId: string,
  limit = 20
): Promise<AudiobookRepresentationWish[]> {
  const rows = await db
    .selectFrom("audiobook_representation_wishes")
    .select(wishColumns(db))
    .where("edition_identity_id", "=", editionId)
    .orderBy("created_at", "desc")
    .orderBy("id")
    .limit(Math.max(1, Math.min(100, limit)))
    .execute();
  return rows.map((row) => toWish(row as Record<string, unknown>));
}

export function audiobookRepresentationWishDescriptor(
  wish: AudiobookRepresentationWish
): AudiobookRepresentationWishDescriptor {
  return parseAudiobookRepresentationWishDescriptor({
    id: wish.id,
    purpose: wish.purpose,
    label: wish.label,
    sourceRepresentationId: wish.sourceRepresentationId,
  });
}

export interface AudiobookWishAcquisitionState {
  /** an acquisition intent for this wish can still dispatch, download or import */
  acquiring: boolean;
  /** the filled representation a completed acquisition imported for this wish */
  representationId: string | null;
  /** the exact rendition target that completed acquisition was admitted and verified against */
  acquiredTarget?: AudioRenditionTarget | null;
}

/**
 * Derived from the immutable acquisition intents: an intent whose payload carries this wish id
 * and completed into a still-filled representation fills the wish. Payload JSON is parsed and the
 * wish id compared exactly; the LIKE prefilter is only an index-free narrowing.
 */
export async function audiobookWishAcquisitionState(
  db: Db,
  wish: Pick<AudiobookRepresentationWish, "id" | "editionId">
): Promise<AudiobookWishAcquisitionState> {
  const rows = await db
    .selectFrom("audiobook_acquisition_intents as i")
    .leftJoin("grabs as g", "g.id", "i.grab_id")
    .select([
      "i.status",
      "i.representation_id",
      "g.status as grabStatus",
      bounded(db, "i.payload", 16_384).as("payload"),
    ])
    .where("i.edition_identity_id", "=", wish.editionId)
    .where("i.payload", "like", `%${wish.id}%`)
    .limit(64)
    .execute();
  let acquiring = false,
    representationId: string | null = null,
    acquiredTarget: AudioRenditionTarget | null = null;
  for (const row of rows) {
    if (!row.payload) throw new AudiobookRepresentationWishError();
    const payload = JSON.parse(row.payload) as {
      representationWish?: { id?: unknown };
      audioTarget?: unknown;
    };
    if (payload.representationWish?.id !== wish.id) continue;
    if (row.status !== "completed") {
      // a pending intent whose grab terminally failed or was abandoned never reaches an import;
      // a journaled intent (files may be placed) or any other grab state stays in flight
      if (
        row.status === "pending" &&
        (row.grabStatus === "failed" || row.grabStatus === "abandoned")
      )
        continue;
      acquiring = true;
      continue;
    }
    if (!uuid(row.representation_id)) throw new AudiobookRepresentationWishError();
    const rep = await db
      .selectFrom("audiobook_representations")
      .select("status")
      .where("id", "=", row.representation_id)
      .where("edition_identity_id", "=", wish.editionId)
      .executeTakeFirst();
    if (rep?.status === "filled") {
      representationId = row.representation_id;
      const target = AudioRenditionTargetSchema.safeParse(payload.audioTarget);
      acquiredTarget = target.success ? target.data : null;
    }
  }
  return { acquiring, representationId, acquiredTarget };
}

export type AudiobookAlternateAdmissibility =
  | { kind: "alternate"; wishId: string; currentRepresentationIds: string[] }
  | {
      kind: "blocked";
      code:
        | "wish_unavailable"
        | "wish_filled"
        | "no_current_copy"
        | "current_incomplete"
        | "import_in_flight"
        | "job_history";
    };

/**
 * Whether the wanted wish may be acquired beside the current copy. Callers own the admission
 * locks. The current copy must be complete (every live representation filled), no import may be in
 * flight and no Audio job may be active or ambiguous; the wish must still be wanted and unfilled.
 */
export async function audiobookAlternateAdmissibility(
  db: Db,
  editionId: string,
  wishId: string
): Promise<AudiobookAlternateAdmissibility> {
  let wish: AudiobookRepresentationWish | null;
  try {
    wish = await readAudiobookRepresentationWish(db, wishId);
  } catch {
    return { kind: "blocked", code: "wish_unavailable" };
  }
  if (!wish || wish.editionId !== editionId || wish.status !== "wanted")
    return { kind: "blocked", code: "wish_unavailable" };
  const representations = await db
    .selectFrom("audiobook_representations")
    .select(["id", "status"])
    .where("edition_identity_id", "=", editionId)
    .where("status", "<>", "retired")
    .execute();
  const filled = representations.filter((rep) => rep.status === "filled").map((rep) => rep.id);
  if (!filled.length) return { kind: "blocked", code: "no_current_copy" };
  if (filled.length !== representations.length)
    return { kind: "blocked", code: "current_incomplete" };
  if (wish.sourceRepresentationId !== null && !filled.includes(wish.sourceRepresentationId))
    return { kind: "blocked", code: "wish_unavailable" };
  const pending = await db
    .selectFrom("audiobook_import_fulfillments")
    .select("plan_id")
    .where("edition_identity_id", "=", editionId)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (pending) return { kind: "blocked", code: "import_in_flight" };
  let state: AudiobookWishAcquisitionState;
  try {
    state = await audiobookWishAcquisitionState(db, wish);
  } catch {
    return { kind: "blocked", code: "wish_unavailable" };
  }
  if (state.representationId) return { kind: "blocked", code: "wish_filled" };
  const jobs = await inspectAudiobookJobsForReadiness(db, editionId);
  if (jobs.blockers.length > 0) return { kind: "blocked", code: "job_history" };
  return { kind: "alternate", wishId, currentRepresentationIds: filled.sort() };
}

/** Grab states in which an acquisition may still dispatch, download or import. */
export const AUDIOBOOK_ACTIVE_GRAB_STATES = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "reconciliation_required",
  "sent",
  "downloading",
  "completed",
] as const;

/** Stable digest helper for review revisions. */
export const audiobookWishDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
