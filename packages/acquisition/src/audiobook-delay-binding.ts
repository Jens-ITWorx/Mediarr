import path from "node:path";
import { createHash } from "node:crypto";
import {
  parseAudiobookDesiredAssignmentDescriptor,
  type AudiobookAcquisitionPayload,
  type AudiobookDesiredAssignmentDescriptor,
} from "@mediarr/audiobooks";

interface AudiobookDelayBindingBase {
  editionId: string;
  manual: false;
  materialBindingSha256: string;
  libraryRoot: string;
}
export type AudiobookDelayBinding = AudiobookDelayBindingBase &
  ({ version: 1 } | { version: 2; desiredAssignment: AudiobookDesiredAssignmentDescriptor });

/** Existing pick-shaped callers remain legacy; new descriptor fields require explicit V2. */
export type AudiobookDelayBindingSource = Pick<
  AudiobookAcquisitionPayload,
  "editionId" | "manual" | "materialBindingSha256" | "libraryRoot"
> & { version?: unknown; desiredAssignment?: unknown };

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const KEYS = ["version", "editionId", "manual", "materialBindingSha256", "libraryRoot"];
const invalid = () => new Error("Audiobook delay binding is invalid or unavailable");

function validate(value: unknown): AudiobookDelayBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const binding = value as Record<string, unknown>;
  const bindingKeys = binding.version === 2 ? [...KEYS, "desiredAssignment"] : KEYS;
  if (
    Object.keys(binding).length !== bindingKeys.length ||
    bindingKeys.some((key) => !Object.hasOwn(binding, key)) ||
    (binding.version !== 1 && binding.version !== 2) ||
    typeof binding.editionId !== "string" ||
    !UUID.test(binding.editionId) ||
    binding.manual !== false ||
    typeof binding.materialBindingSha256 !== "string" ||
    !SHA256.test(binding.materialBindingSha256) ||
    typeof binding.libraryRoot !== "string" ||
    binding.libraryRoot.includes("\0") ||
    Buffer.byteLength(binding.libraryRoot, "utf8") > 4096 ||
    !path.isAbsolute(binding.libraryRoot)
  )
    throw invalid();
  return {
    version: binding.version,
    editionId: binding.editionId,
    manual: false,
    materialBindingSha256: binding.materialBindingSha256,
    libraryRoot: binding.libraryRoot,
    ...(binding.version === 2
      ? { desiredAssignment: parseAudiobookDesiredAssignmentDescriptor(binding.desiredAssignment) }
      : {}),
  } as AudiobookDelayBinding;
}

export function createAudiobookDelayBinding(
  payload: AudiobookDelayBindingSource
): AudiobookDelayBinding {
  const version = Object.hasOwn(payload, "version") ? payload.version : 1;
  if (
    (version !== 1 && version !== 2) ||
    (version === 1 && Object.hasOwn(payload, "desiredAssignment"))
  )
    throw invalid();
  return validate({
    version,
    editionId: payload.editionId,
    manual: payload.manual,
    materialBindingSha256: payload.materialBindingSha256,
    libraryRoot: payload.libraryRoot,
    ...(version === 2 ? { desiredAssignment: payload.desiredAssignment } : {}),
  });
}

export function serializeAudiobookDelayBinding(binding: AudiobookDelayBinding): string {
  const checked = validate(binding);
  const raw = JSON.stringify(checked);
  if (Buffer.byteLength(raw, "utf8") > 8192) throw invalid();
  return raw;
}

export function parseAudiobookDelayBinding(raw: string): AudiobookDelayBinding {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 8192) throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  return validate(value);
}

export function matchesAudiobookDelayBinding(
  binding: AudiobookDelayBinding,
  payload: AudiobookDelayBindingSource
): boolean {
  try {
    const expected = validate(binding);
    const current = createAudiobookDelayBinding(payload);
    return (
      expected.version === current.version &&
      expected.editionId === current.editionId &&
      expected.manual === current.manual &&
      expected.materialBindingSha256 === current.materialBindingSha256 &&
      expected.libraryRoot === current.libraryRoot &&
      (expected.version === 1 ||
        (current.version === 2 &&
          expected.desiredAssignment.sequence === current.desiredAssignment.sequence &&
          expected.desiredAssignment.assignmentSha256 ===
            current.desiredAssignment.assignmentSha256 &&
          expected.desiredAssignment.rootAuthoritySha256 ===
            current.desiredAssignment.rootAuthoritySha256))
    );
  } catch {
    return false;
  }
}

export function audiobookDelayBindingDigest(binding: AudiobookDelayBinding): string {
  return createHash("sha256").update(serializeAudiobookDelayBinding(binding)).digest("hex");
}
