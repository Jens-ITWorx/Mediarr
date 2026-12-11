const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;

export interface BookEditionNameField {
  value: string | null;
  sourceProvider: "manual" | null;
  locked: boolean;
}

export interface BookEditionNameSnapshot {
  workId: string;
  editionId: string;
  editionName: string | null;
  field: BookEditionNameField;
  revision: string;
}

export interface BookEditionNameChange {
  workId: string;
  editionId: string;
  expectedRevision: string;
  reviewed: BookEditionNameSnapshot;
  changes: { editionName: string | null };
}

export interface BookEditionNameRequest {
  expectedRevision: string;
  changes: { editionName: string | null };
}

export interface BookEditionNameAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  expectedWorkId: string;
  expectedEditionId: string;
  work: unknown;
  edition: unknown;
}

export type BookEditionNameAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "edition-unknown";
    };

export type BookEditionNameValidation =
  | { valid: true; value: string | null }
  | { valid: false; reason: "type" | "blank" | "too-long" | "control" };

/** Validate a name value without turning an accidental blank input into a clear. */
export function validateBookEditionName(value: unknown): BookEditionNameValidation {
  if (value === null) return { valid: true, value: null };
  if (typeof value !== "string") return { valid: false, reason: "type" };
  if (CONTROL_PATTERN.test(value)) return { valid: false, reason: "control" };
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, reason: "blank" };
  if (value.length > 300) return { valid: false, reason: "too-long" };
  return { valid: true, value: trimmed };
}

/** Resolve an endpoint snapshot only when it agrees with the current Work detail row. */
export function resolveBookEditionName(
  work: unknown,
  edition: unknown,
  metadata: unknown,
  expectedWorkId: string,
  expectedEditionId: string
): BookEditionNameSnapshot | null {
  if (!isRecord(work) || !isRecord(edition)) return null;
  if (!isUuid(expectedWorkId) || !isUuid(expectedEditionId)) return null;
  if (work.identityId !== expectedWorkId || !Array.isArray(work.editions)) return null;
  if (!isCurrentEbookEdition(edition, expectedEditionId)) return null;

  const members = work.editions.filter(
    (candidate) => isRecord(candidate) && candidate.id === expectedEditionId
  );
  if (members.length !== 1) return null;
  const member = members[0];
  if (
    !isRecord(member) ||
    !isCurrentEbookEdition(member, expectedEditionId) ||
    member.kind !== edition.kind ||
    member.editionName !== edition.editionName
  ) {
    return null;
  }

  const parsed = parseMetadata(metadata);
  if (
    !parsed ||
    parsed.workIdentityId !== expectedWorkId ||
    parsed.editionId !== expectedEditionId ||
    parsed.kind !== "ebook" ||
    parsed.editionName !== edition.editionName
  ) {
    return null;
  }

  return {
    workId: parsed.workIdentityId,
    editionId: parsed.editionId,
    editionName: parsed.editionName,
    field: parsed.field,
    revision: parsed.revision,
  };
}

export function bookEditionNameAccess(input: BookEditionNameAccessInput): BookEditionNameAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (
    !isUuid(input.expectedWorkId) ||
    !isUuid(input.expectedEditionId) ||
    !isRecord(input.work) ||
    input.work.identityId !== input.expectedWorkId ||
    !Array.isArray(input.work.editions) ||
    !isRecord(input.edition) ||
    !isCurrentEbookEdition(input.edition, input.expectedEditionId)
  ) {
    return { allowed: false, reason: "edition-unknown" };
  }
  const members = input.work.editions.filter(
    (candidate) => isRecord(candidate) && candidate.id === input.expectedEditionId
  );
  if (
    members.length !== 1 ||
    !isRecord(members[0]) ||
    !isCurrentEbookEdition(members[0], input.expectedEditionId) ||
    members[0].editionName !== input.edition.editionName
  ) {
    return { allowed: false, reason: "edition-unknown" };
  }
  return { allowed: true };
}

export function createBookEditionNameChange(
  snapshot: BookEditionNameSnapshot,
  desiredValue: unknown
): BookEditionNameChange | null {
  if (!isValidSnapshot(snapshot)) return null;
  const validated = validateBookEditionName(desiredValue);
  if (!validated.valid || validated.value === snapshot.editionName) return null;
  return {
    workId: snapshot.workId,
    editionId: snapshot.editionId,
    expectedRevision: snapshot.revision,
    reviewed: {
      workId: snapshot.workId,
      editionId: snapshot.editionId,
      editionName: snapshot.editionName,
      field: { ...snapshot.field },
      revision: snapshot.revision,
    },
    changes: { editionName: validated.value },
  };
}

/** Remove the local review witness so the HTTP body follows the strict backend contract. */
export function bookEditionNameRequest(
  change: BookEditionNameChange
): BookEditionNameRequest | null {
  if (!isValidChange(change)) return null;
  return {
    expectedRevision: change.expectedRevision,
    changes: { editionName: change.changes.editionName },
  };
}

export function isCurrentBookEditionNameChange(
  work: unknown,
  edition: unknown,
  metadata: unknown,
  expectedWorkId: string,
  expectedEditionId: string,
  change: BookEditionNameChange | null
): boolean {
  if (!change || !isValidChange(change)) return false;
  const current = resolveBookEditionName(
    work,
    edition,
    metadata,
    expectedWorkId,
    expectedEditionId
  );
  return Boolean(
    current &&
    change.workId === current.workId &&
    change.editionId === current.editionId &&
    change.expectedRevision === current.revision &&
    sameSnapshot(current, change.reviewed) &&
    change.changes.editionName !== current.editionName
  );
}

export function isBookEditionNameResponse(value: unknown, change: BookEditionNameChange): boolean {
  if (!isValidChange(change)) return false;
  const parsed = parseMetadata(value);
  const expected = change.changes.editionName;
  return Boolean(
    parsed &&
    parsed.workIdentityId === change.workId &&
    parsed.editionId === change.editionId &&
    parsed.kind === "ebook" &&
    parsed.editionName === expected &&
    parsed.field.value === expected &&
    parsed.field.sourceProvider === "manual" &&
    parsed.field.locked === true &&
    parsed.revision !== change.expectedRevision
  );
}

interface ParsedMetadata {
  workIdentityId: string;
  editionId: string;
  kind: "ebook";
  editionName: string | null;
  field: BookEditionNameField;
  revision: string;
}

function parseMetadata(value: unknown): ParsedMetadata | null {
  if (
    !hasExactKeys(value, [
      "workIdentityId",
      "editionId",
      "kind",
      "editionName",
      "field",
      "revision",
    ])
  ) {
    return null;
  }
  const input = value;
  if (
    !isUuid(input.workIdentityId) ||
    !isUuid(input.editionId) ||
    input.kind !== "ebook" ||
    !isValidNameOrNull(input.editionName) ||
    typeof input.revision !== "string" ||
    !SHA256_PATTERN.test(input.revision) ||
    !hasExactKeys(input.field, ["value", "sourceProvider", "locked"])
  ) {
    return null;
  }
  const field = input.field;
  if (
    !isValidNameOrNull(field.value) ||
    field.value !== input.editionName ||
    (field.sourceProvider !== null && field.sourceProvider !== "manual") ||
    typeof field.locked !== "boolean" ||
    (field.sourceProvider === "manual" && field.locked !== true) ||
    (field.sourceProvider === null && field.locked !== false)
  ) {
    return null;
  }
  return {
    workIdentityId: input.workIdentityId,
    editionId: input.editionId,
    kind: "ebook",
    editionName: input.editionName,
    field: {
      value: field.value,
      sourceProvider: field.sourceProvider,
      locked: field.locked,
    },
    revision: input.revision,
  };
}

function isCurrentEbookEdition(value: Record<string, unknown>, expectedId: string): boolean {
  return (
    value.id === expectedId &&
    isUuid(value.id) &&
    value.kind === "ebook" &&
    isValidNameOrNull(value.editionName)
  );
}

function isValidSnapshot(value: unknown): value is BookEditionNameSnapshot {
  if (!hasExactKeys(value, ["workId", "editionId", "editionName", "field", "revision"])) {
    return false;
  }
  const field = value.field;
  return Boolean(
    isUuid(value.workId) &&
    isUuid(value.editionId) &&
    isValidNameOrNull(value.editionName) &&
    hasExactKeys(field, ["value", "sourceProvider", "locked"]) &&
    isValidNameOrNull(field.value) &&
    field.value === value.editionName &&
    (field.sourceProvider === null || field.sourceProvider === "manual") &&
    typeof field.locked === "boolean" &&
    ((field.sourceProvider === "manual" && field.locked === true) ||
      (field.sourceProvider === null && field.locked === false)) &&
    SHA256_PATTERN.test(String(value.revision))
  );
}

function isValidChange(value: unknown): value is BookEditionNameChange {
  return Boolean(
    hasExactKeys(value, ["workId", "editionId", "expectedRevision", "reviewed", "changes"]) &&
    isUuid(value.workId) &&
    isUuid(value.editionId) &&
    SHA256_PATTERN.test(String(value.expectedRevision)) &&
    isValidSnapshot(value.reviewed) &&
    value.reviewed.workId === value.workId &&
    value.reviewed.editionId === value.editionId &&
    value.reviewed.revision === value.expectedRevision &&
    hasExactKeys(value.changes, ["editionName"]) &&
    isValidNameOrNull(value.changes.editionName)
  );
}

function sameSnapshot(left: BookEditionNameSnapshot, right: BookEditionNameSnapshot): boolean {
  return (
    left.workId === right.workId &&
    left.editionId === right.editionId &&
    left.editionName === right.editionName &&
    left.field.value === right.field.value &&
    left.field.sourceProvider === right.field.sourceProvider &&
    left.field.locked === right.field.locked &&
    left.revision === right.revision
  );
}

function isValidNameOrNull(value: unknown): value is string | null {
  if (value === null) return true;
  const validated = validateBookEditionName(value);
  return validated.valid && validated.value === value;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
