export interface AudiobookPublisherMetadata {
  editionId: string;
  workIdentityId: string;
  publisher: string | null;
  locked: boolean;
  revision: string;
}

export interface AudiobookPublisherEdition {
  identityId: string;
  workIdentityId: string;
  publisher: string | null;
}

export type AudiobookPublisherValidation =
  | { valid: true; value: string }
  | { valid: false; reason: "type" | "blank" | "too-long" | "control" };

export interface AudiobookPublisherAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  metadataReady: boolean;
  routeEditionId: string;
  detail: unknown;
  metadata: unknown;
}

export type AudiobookPublisherAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "metadata-unknown";
    };

const IDENTITY_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;

export function isAudiobookPublisherMetadata(value: unknown): value is AudiobookPublisherMetadata {
  if (!hasExactKeys(value, ["editionId", "workIdentityId", "publisher", "locked", "revision"]))
    return false;
  const validPublisher = isCanonicalPublisher(value.publisher);
  return (
    typeof value.editionId === "string" &&
    IDENTITY_UUID_PATTERN.test(value.editionId) &&
    typeof value.workIdentityId === "string" &&
    IDENTITY_UUID_PATTERN.test(value.workIdentityId) &&
    validPublisher &&
    typeof value.locked === "boolean" &&
    typeof value.revision === "string" &&
    REVISION_PATTERN.test(value.revision)
  );
}

export function resolveAudiobookPublisherMetadata(
  value: unknown,
  detail: unknown
): AudiobookPublisherMetadata | null {
  if (!isAudiobookPublisherMetadata(value) || !isRecord(detail)) return null;
  const detailPublisher = detail.publisher;
  if (
    typeof detail.identityId !== "string" ||
    !IDENTITY_UUID_PATTERN.test(detail.identityId) ||
    typeof detail.workIdentityId !== "string" ||
    !IDENTITY_UUID_PATTERN.test(detail.workIdentityId) ||
    !isCanonicalPublisher(detailPublisher) ||
    value.editionId !== detail.identityId ||
    value.workIdentityId !== detail.workIdentityId ||
    value.publisher !== detailPublisher
  ) {
    return null;
  }
  return value;
}

export function isCurrentAudiobookPublisherMetadata(
  value: unknown,
  detail: unknown,
  routeEditionId: string,
  reviewed: unknown
): boolean {
  const current = resolveAudiobookPublisherMetadata(value, detail);
  const expected = resolveAudiobookPublisherMetadata(reviewed, detail);
  return Boolean(
    IDENTITY_UUID_PATTERN.test(routeEditionId) &&
    current &&
    expected &&
    current.editionId === routeEditionId &&
    expected.editionId === routeEditionId &&
    current.editionId === expected.editionId &&
    current.workIdentityId === expected.workIdentityId &&
    current.publisher === expected.publisher &&
    current.locked === expected.locked &&
    current.revision === expected.revision
  );
}

export function createAudiobookPublisherChange(
  metadata: unknown,
  publisher: unknown
): { publisher: string | null } | null {
  if (!isAudiobookPublisherMetadata(metadata)) return null;
  let normalized: string | null;
  if (publisher === null) {
    normalized = null;
  } else {
    const validation = validateAudiobookPublisher(publisher);
    if (!validation.valid) return null;
    normalized = validation.value;
  }
  if (metadata.publisher === normalized && metadata.locked) return null;
  return { publisher: normalized };
}

export function validateAudiobookPublisher(value: unknown): AudiobookPublisherValidation {
  if (typeof value !== "string") return { valid: false, reason: "type" };
  if (value.length > 300) return { valid: false, reason: "too-long" };
  if (CONTROL_CHARACTER_PATTERN.test(value)) return { valid: false, reason: "control" };
  const normalized = value.trim();
  if (!normalized) return { valid: false, reason: "blank" };
  return { valid: true, value: normalized };
}

export function audiobookPublisherAccess(
  input: AudiobookPublisherAccessInput
): AudiobookPublisherAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  const snapshot = resolveAudiobookPublisherMetadata(input.metadata, input.detail);
  if (
    !IDENTITY_UUID_PATTERN.test(input.routeEditionId) ||
    !snapshot ||
    snapshot.editionId !== input.routeEditionId
  ) {
    return { allowed: false, reason: "metadata-unknown" };
  }
  if (!input.metadataReady) return { allowed: false, reason: "metadata-unknown" };
  return { allowed: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function isCanonicalPublisher(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const result = validateAudiobookPublisher(value);
  return result.valid && result.value === value;
}
