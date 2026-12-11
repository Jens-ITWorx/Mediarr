const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$/;

export interface BookEditionLanguageField {
  value: string | null;
  sourceProvider: "manual" | null;
  locked: boolean;
}

export interface BookEditionLanguageSnapshot {
  workId: string;
  editionId: string;
  language: string | null;
  field: BookEditionLanguageField;
  revision: string;
}

export interface BookEditionLanguageChange {
  workId: string;
  editionId: string;
  expectedRevision: string;
  reviewed: BookEditionLanguageSnapshot;
  changes: { language: string | null };
}

export interface BookEditionLanguageRequest {
  expectedRevision: string;
  changes: { language: string | null };
}

export interface BookEditionLanguageAccessInput {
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

export type BookEditionLanguageAccess =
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

export type BookEditionLanguageValidation =
  | { valid: true; value: string | null }
  | { valid: false; reason: "type" | "blank" | "too-long" | "control" | "grammar" };

/** Trim a language tag but preserve its case; null is reserved for an explicit clear. */
export function validateBookEditionLanguage(value: unknown): BookEditionLanguageValidation {
  if (value === null) return { valid: true, value: null };
  if (typeof value !== "string") return { valid: false, reason: "type" };
  if (CONTROL_PATTERN.test(value)) return { valid: false, reason: "control" };
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, reason: "blank" };
  if (trimmed.length > 35) return { valid: false, reason: "too-long" };
  if (!LANGUAGE_TAG_PATTERN.test(trimmed)) return { valid: false, reason: "grammar" };
  return { valid: true, value: trimmed };
}

/** Resolve endpoint metadata only when all identities and the current Work projection agree. */
export function resolveBookEditionLanguage(
  work: unknown,
  edition: unknown,
  metadata: unknown,
  expectedWorkId: string,
  expectedEditionId: string
): BookEditionLanguageSnapshot | null {
  if (
    !isRecord(work) ||
    !isRecord(edition) ||
    !isUuid(expectedWorkId) ||
    !isUuid(expectedEditionId) ||
    work.identityId !== expectedWorkId ||
    !Array.isArray(work.editions) ||
    !isCurrentEbookEdition(edition, expectedEditionId)
  ) {
    return null;
  }

  const members = work.editions.filter(
    (candidate) => isRecord(candidate) && candidate.id === expectedEditionId
  );
  if (members.length !== 1) return null;
  const member = members[0];
  if (
    !isRecord(member) ||
    !isCurrentEbookEdition(member, expectedEditionId) ||
    member.kind !== edition.kind ||
    member.language !== edition.language
  ) {
    return null;
  }

  const parsed = parseMetadata(metadata);
  if (
    !parsed ||
    parsed.workIdentityId !== expectedWorkId ||
    parsed.editionId !== expectedEditionId ||
    parsed.kind !== "ebook" ||
    parsed.language !== edition.language
  ) {
    return null;
  }

  return {
    workId: parsed.workIdentityId,
    editionId: parsed.editionId,
    language: parsed.language,
    field: parsed.field,
    revision: parsed.revision,
  };
}

export function bookEditionLanguageAccess(
  input: BookEditionLanguageAccessInput
): BookEditionLanguageAccess {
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
    members[0].kind !== input.edition.kind ||
    members[0].language !== input.edition.language
  ) {
    return { allowed: false, reason: "edition-unknown" };
  }
  return { allowed: true };
}

export function createBookEditionLanguageChange(
  snapshot: BookEditionLanguageSnapshot,
  desiredValue: unknown
): BookEditionLanguageChange | null {
  if (!isValidSnapshot(snapshot)) return null;
  const validated = validateBookEditionLanguage(desiredValue);
  if (!validated.valid || validated.value === snapshot.language) return null;
  return {
    workId: snapshot.workId,
    editionId: snapshot.editionId,
    expectedRevision: snapshot.revision,
    reviewed: {
      workId: snapshot.workId,
      editionId: snapshot.editionId,
      language: snapshot.language,
      field: { ...snapshot.field },
      revision: snapshot.revision,
    },
    changes: { language: validated.value },
  };
}

/** Remove the review witness so the JSON body matches the strict route contract. */
export function bookEditionLanguageRequest(
  change: BookEditionLanguageChange
): BookEditionLanguageRequest | null {
  if (!isValidChange(change)) return null;
  return {
    expectedRevision: change.expectedRevision,
    changes: { language: change.changes.language },
  };
}

export function isCurrentBookEditionLanguageChange(
  work: unknown,
  edition: unknown,
  metadata: unknown,
  expectedWorkId: string,
  expectedEditionId: string,
  change: BookEditionLanguageChange | null
): boolean {
  if (!change || !isValidChange(change)) return false;
  const current = resolveBookEditionLanguage(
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
    change.changes.language !== current.language
  );
}

export function isBookEditionLanguageResponse(
  value: unknown,
  change: BookEditionLanguageChange
): boolean {
  if (!isValidChange(change)) return false;
  const parsed = parseMetadata(value);
  const expected = change.changes.language;
  return Boolean(
    parsed &&
    parsed.workIdentityId === change.workId &&
    parsed.editionId === change.editionId &&
    parsed.kind === "ebook" &&
    parsed.language === expected &&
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
  language: string | null;
  field: BookEditionLanguageField;
  revision: string;
}

function parseMetadata(value: unknown): ParsedMetadata | null {
  if (
    !hasExactKeys(value, ["workIdentityId", "editionId", "kind", "language", "field", "revision"])
  ) {
    return null;
  }
  const input = value;
  if (
    !isUuid(input.workIdentityId) ||
    !isUuid(input.editionId) ||
    input.kind !== "ebook" ||
    !isLanguageOrNull(input.language) ||
    typeof input.revision !== "string" ||
    !SHA256_PATTERN.test(input.revision) ||
    !hasExactKeys(input.field, ["value", "sourceProvider", "locked"])
  ) {
    return null;
  }
  const field = input.field;
  if (
    !isLanguageOrNull(field.value) ||
    field.value !== input.language ||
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
    language: input.language,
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
    isLanguageOrNull(value.language)
  );
}

function isValidSnapshot(value: unknown): value is BookEditionLanguageSnapshot {
  if (!hasExactKeys(value, ["workId", "editionId", "language", "field", "revision"])) return false;
  const field = value.field;
  return Boolean(
    isUuid(value.workId) &&
    isUuid(value.editionId) &&
    isLanguageOrNull(value.language) &&
    hasExactKeys(field, ["value", "sourceProvider", "locked"]) &&
    isLanguageOrNull(field.value) &&
    field.value === value.language &&
    (field.sourceProvider === null || field.sourceProvider === "manual") &&
    typeof field.locked === "boolean" &&
    ((field.sourceProvider === "manual" && field.locked === true) ||
      (field.sourceProvider === null && field.locked === false)) &&
    typeof value.revision === "string" &&
    SHA256_PATTERN.test(value.revision)
  );
}

function isValidChange(value: unknown): value is BookEditionLanguageChange {
  return Boolean(
    hasExactKeys(value, ["workId", "editionId", "expectedRevision", "reviewed", "changes"]) &&
    isUuid(value.workId) &&
    isUuid(value.editionId) &&
    typeof value.expectedRevision === "string" &&
    SHA256_PATTERN.test(value.expectedRevision) &&
    isValidSnapshot(value.reviewed) &&
    value.reviewed.workId === value.workId &&
    value.reviewed.editionId === value.editionId &&
    value.reviewed.revision === value.expectedRevision &&
    hasExactKeys(value.changes, ["language"]) &&
    isLanguageOrNull(value.changes.language)
  );
}

function sameSnapshot(
  left: BookEditionLanguageSnapshot,
  right: BookEditionLanguageSnapshot
): boolean {
  return (
    left.workId === right.workId &&
    left.editionId === right.editionId &&
    left.language === right.language &&
    left.field.value === right.field.value &&
    left.field.sourceProvider === right.field.sourceProvider &&
    left.field.locked === right.field.locked &&
    left.revision === right.revision
  );
}

function isLanguageOrNull(value: unknown): value is string | null {
  if (value === null) return true;
  const validated = validateBookEditionLanguage(value);
  return validated.valid && validated.value === value;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
