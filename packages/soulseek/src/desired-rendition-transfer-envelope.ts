import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { AUDIO_EXT } from "./client.js";
import { renditionTransferCandidateSchema } from "./transfer-candidate.js";
import {
  validateSavedMusicDesiredRenditionBinding,
  type MusicDesiredRenditionBinding,
} from "./desired-rendition-binding.js";
import {
  validateSavedMusicRenditionBinding,
  type MusicRenditionBinding,
} from "./rendition-binding.js";
import type { PeerCandidate } from "./types.js";

const envelopeLimit = 64 * 1024 * 1024;
const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);

const savedBinding = z.custom<MusicRenditionBinding>((value) => {
  try {
    validateSavedMusicRenditionBinding(value);
    return true;
  } catch {
    return false;
  }
});
const savedDesiredBinding = z.custom<MusicDesiredRenditionBinding>((value) => {
  try {
    validateSavedMusicDesiredRenditionBinding(value);
    return true;
  } catch {
    return false;
  }
});

const envelopeSchema = z
  .object({
    version: z.literal(4),
    candidate: renditionTransferCandidateSchema,
    batchId: uuid,
    destination: z.string().max(64),
    binding: savedBinding,
    desiredBinding: savedDesiredBinding,
    trackId: uuid,
    policy: z
      .object({
        requireLossless: z.boolean(),
        allowUpgrade: z.literal(false),
        preserveSource: z.literal(true),
      })
      .strict(),
    integrity: hash,
  })
  .strict();

export interface DesiredRenditionTransferEnvelope {
  version: 4;
  candidate: PeerCandidate;
  batchId: string;
  destination: string;
  /** The original prepared v2 binding; never rewritten to the desired root or goal. */
  binding: MusicRenditionBinding;
  desiredBinding: MusicDesiredRenditionBinding;
  trackId: string;
  policy: { requireLossless: boolean; allowUpgrade: false; preserveSource: true };
  integrity: string;
}

export class DesiredRenditionTransferEnvelopeError extends Error {
  constructor() {
    super("Desired Music rendition transfer envelope is invalid or exceeds its bound");
    this.name = "DesiredRenditionTransferEnvelopeError";
  }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reject = (): never => {
  throw new DesiredRenditionTransferEnvelopeError();
};

function snapshotCandidate(value: unknown): unknown {
  let nodes = 0;
  const visit = (entry: unknown, depth: number): unknown => {
    if (++nodes > 100_000 || depth > 8) return reject();
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return entry;
    if (typeof entry === "number") return Number.isFinite(entry) ? entry : reject();
    if (Array.isArray(entry)) {
      if (
        Object.getPrototypeOf(entry) !== Array.prototype ||
        entry.length > 5000 ||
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
    const copy: Record<string, unknown> = Object.create(null);
    const keys = Reflect.ownKeys(entry);
    if (keys.length > 32) return reject();
    for (const key of keys) {
      if (typeof key !== "string" || key.length > 256 || key === "toJSON") return reject();
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return reject();
      copy[key] = visit(descriptor.value, depth + 1);
    }
    return copy;
  };
  return visit(value, 0);
}

function policyFor(desiredBinding: MusicDesiredRenditionBinding) {
  return {
    requireLossless: desiredBinding.audioGoal.tier === "lossless",
    allowUpgrade: false as const,
    preserveSource: true as const,
  };
}

function validateScope(envelope: Omit<DesiredRenditionTransferEnvelope, "integrity">): void {
  const { binding, desiredBinding, candidate } = envelope;
  const extensions = candidate.files.map((file) =>
    posix.extname(file.filename.replace(/\\/g, "/")).slice(1).toLowerCase()
  );
  if (
    JSON.stringify(desiredBinding.preparedBinding) !== JSON.stringify(binding) ||
    desiredBinding.target.representationId !== binding.representationId ||
    desiredBinding.track.id !== envelope.trackId ||
    !binding.tracks.some(
      (track) =>
        track.id === envelope.trackId &&
        JSON.stringify(track) === JSON.stringify(desiredBinding.track)
    ) ||
    candidate.audioFileCount !== 1 ||
    extensions.filter((extension) => AUDIO_EXT.has(extension)).length !== 1 ||
    candidate.files.some(
      (file, index) => file.extension !== null && file.extension.toLowerCase() !== extensions[index]
    ) ||
    JSON.stringify(envelope.policy) !== JSON.stringify(policyFor(desiredBinding))
  )
    reject();
}

/** Creates a bounded v4 envelope for one validated desired track; this grants no acquisition authority. */
export function serializeDesiredRenditionTransferEnvelope(
  rawDesiredBinding: unknown,
  rawCandidate: unknown,
  batchId = randomUUID()
): string {
  try {
    if (!uuid.safeParse(batchId).success) return reject();
    const desiredBinding = validateSavedMusicDesiredRenditionBinding(rawDesiredBinding);
    const binding = validateSavedMusicRenditionBinding(desiredBinding.preparedBinding);
    const parsedCandidate = renditionTransferCandidateSchema.safeParse(
      snapshotCandidate(rawCandidate)
    );
    if (!parsedCandidate.success) return reject();
    const payload = {
      version: 4 as const,
      candidate: parsedCandidate.data as PeerCandidate,
      batchId,
      destination: `mediarr/${batchId}`,
      binding,
      desiredBinding,
      trackId: desiredBinding.track.id,
      policy: policyFor(desiredBinding),
    };
    validateScope(payload);
    const serialized = JSON.stringify({ ...payload, integrity: digest(payload) });
    if (Buffer.byteLength(serialized) > envelopeLimit) return reject();
    return serialized;
  } catch {
    return reject();
  }
}

/** Strict bounded restart decoding. Integrity covers the exact JSON property order on the wire. */
export function parseDesiredRenditionTransferEnvelope(
  raw: string
): DesiredRenditionTransferEnvelope {
  try {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > envelopeLimit) return reject();
    const value: unknown = JSON.parse(raw);
    if (JSON.stringify(value) !== raw) return reject();
    const parsed = envelopeSchema.safeParse(value);
    if (!parsed.success) return reject();
    const envelope = value as DesiredRenditionTransferEnvelope;
    const { integrity, ...payload } = envelope;
    validateScope(payload);
    if (
      digest(payload) !== integrity ||
      envelope.destination !== `mediarr/${envelope.batchId}` ||
      envelope.desiredBinding.canAcquire !== false ||
      envelope.binding.canAcquire !== false
    )
      return reject();
    return envelope;
  } catch {
    return reject();
  }
}
