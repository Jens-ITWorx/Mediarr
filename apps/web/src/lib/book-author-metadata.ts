export interface ResolvedBookAuthorMetadataField {
  field: "name" | "sortName";
  value: string;
  sourceProvider: string;
  sourceId: string | null;
  fetchedAt: string;
  confidence: number;
  locked: boolean;
  stale: boolean;
}

export interface BookAuthorMetadataSnapshot {
  identityId: string;
  name: string;
  sortName: string;
  fields: {
    name: ResolvedBookAuthorMetadataField | null;
    sortName: ResolvedBookAuthorMetadataField | null;
  };
  revision: string;
}

export interface BookAuthorMetadataDraft {
  name: string;
  sortName: string;
}

export interface SaveBookAuthorMetadataRequest {
  expectedRevision: string;
  changes: {
    name?: string;
    sortName?: string;
  };
}

export type BookAuthorMetadataFieldName = "name" | "sortName";

export class BookAuthorMetadataDraftError extends Error {
  constructor(
    readonly field: BookAuthorMetadataFieldName | "changes",
    readonly code: "invalid" | "no-changes"
  ) {
    super(code);
    this.name = "BookAuthorMetadataDraftError";
  }
}

export type BookAuthorMetadataAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "snapshot-unknown";
    };

export interface BookAuthorMetadataAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  snapshotReady: boolean;
  expectedIdentityId: string;
  snapshot: unknown;
}

export interface BookAuthorMetadataRefreshTarget {
  queryKey: readonly string[];
  exact: boolean;
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const SNAPSHOT_KEYS = ["fields", "identityId", "name", "revision", "sortName"];
const FIELD_KEYS = [
  "confidence",
  "fetchedAt",
  "field",
  "locked",
  "sourceId",
  "sourceProvider",
  "stale",
  "value",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function validAuthorValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 300 &&
    !CONTROL_CHARACTERS.test(value)
  );
}

function isResolvedField(
  value: unknown,
  expectedField: BookAuthorMetadataFieldName
): value is ResolvedBookAuthorMetadataField {
  if (!isRecord(value) || !hasExactKeys(value, FIELD_KEYS)) return false;
  return (
    value.field === expectedField &&
    validAuthorValue(value.value) &&
    typeof value.sourceProvider === "string" &&
    value.sourceProvider.trim().length > 0 &&
    (value.sourceId === null || typeof value.sourceId === "string") &&
    typeof value.fetchedAt === "string" &&
    value.fetchedAt.length > 0 &&
    typeof value.confidence === "number" &&
    Number.isFinite(value.confidence) &&
    value.confidence >= 0 &&
    value.confidence <= 1 &&
    typeof value.locked === "boolean" &&
    typeof value.stale === "boolean"
  );
}

function isResolvedOrAbsentField(
  value: unknown,
  expectedField: BookAuthorMetadataFieldName
): value is ResolvedBookAuthorMetadataField | null {
  return value === null || isResolvedField(value, expectedField);
}

export function isBookAuthorMetadataSnapshot(
  value: unknown,
  expectedIdentityId: string
): value is BookAuthorMetadataSnapshot {
  if (!isRecord(value) || !hasExactKeys(value, SNAPSHOT_KEYS)) return false;
  if (
    typeof expectedIdentityId !== "string" ||
    expectedIdentityId.trim().length === 0 ||
    value.identityId !== expectedIdentityId ||
    !validAuthorValue(value.name) ||
    !validAuthorValue(value.sortName) ||
    typeof value.revision !== "string" ||
    !REVISION_PATTERN.test(value.revision) ||
    !isRecord(value.fields) ||
    !hasExactKeys(value.fields, ["name", "sortName"])
  ) {
    return false;
  }
  return (
    isResolvedOrAbsentField(value.fields.name, "name") &&
    isResolvedOrAbsentField(value.fields.sortName, "sortName")
  );
}

export function createBookAuthorMetadataDraft(
  snapshot: BookAuthorMetadataSnapshot
): BookAuthorMetadataDraft {
  return { name: snapshot.name, sortName: snapshot.sortName };
}

function normalizedChangedValue(
  field: BookAuthorMetadataFieldName,
  draftValue: unknown,
  currentValue: string
): string | undefined {
  if (draftValue === currentValue) return undefined;
  if (
    typeof draftValue !== "string" ||
    draftValue.length > 300 ||
    CONTROL_CHARACTERS.test(draftValue)
  ) {
    throw new BookAuthorMetadataDraftError(field, "invalid");
  }
  const normalized = draftValue.trim();
  if (!normalized || normalized.length > 300) {
    throw new BookAuthorMetadataDraftError(field, "invalid");
  }
  return normalized === currentValue ? undefined : normalized;
}

export function buildBookAuthorMetadataRequest(
  snapshot: BookAuthorMetadataSnapshot,
  draft: BookAuthorMetadataDraft
): SaveBookAuthorMetadataRequest {
  if (!isBookAuthorMetadataSnapshot(snapshot, snapshot.identityId)) {
    throw new BookAuthorMetadataDraftError("changes", "invalid");
  }
  const name = normalizedChangedValue("name", draft.name, snapshot.name);
  const sortName = normalizedChangedValue("sortName", draft.sortName, snapshot.sortName);
  const changes: SaveBookAuthorMetadataRequest["changes"] = {};
  if (name !== undefined) changes.name = name;
  if (sortName !== undefined) changes.sortName = sortName;
  if (Object.keys(changes).length === 0) {
    throw new BookAuthorMetadataDraftError("changes", "no-changes");
  }
  return { expectedRevision: snapshot.revision, changes };
}

function sameResolvedField(
  left: ResolvedBookAuthorMetadataField | null,
  right: ResolvedBookAuthorMetadataField | null
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.field === right.field &&
      left.value === right.value &&
      left.sourceProvider === right.sourceProvider &&
      left.sourceId === right.sourceId &&
      left.fetchedAt === right.fetchedAt &&
      left.confidence === right.confidence &&
      left.locked === right.locked)
  );
}

export function isCurrentBookAuthorMetadataSnapshot(
  current: unknown,
  reviewed: BookAuthorMetadataSnapshot
): current is BookAuthorMetadataSnapshot {
  return (
    isBookAuthorMetadataSnapshot(current, reviewed.identityId) &&
    current.revision === reviewed.revision &&
    current.name === reviewed.name &&
    current.sortName === reviewed.sortName &&
    sameResolvedField(current.fields.name, reviewed.fields.name) &&
    sameResolvedField(current.fields.sortName, reviewed.fields.sortName)
  );
}

export function isMatchingBookAuthorMetadataAcknowledgment(
  value: unknown,
  identityId: string,
  previous: BookAuthorMetadataSnapshot,
  request: SaveBookAuthorMetadataRequest
): value is BookAuthorMetadataSnapshot {
  const requestIsValid =
    isRecord(request) &&
    hasExactKeys(request, ["changes", "expectedRevision"]) &&
    request.expectedRevision === previous.revision &&
    isRecord(request.changes) &&
    Object.keys(request.changes).length > 0 &&
    Object.keys(request.changes).every((field) => field === "name" || field === "sortName") &&
    Object.values(request.changes).every(
      (changedValue) => validAuthorValue(changedValue) && changedValue.trim() === changedValue
    );
  if (
    !isBookAuthorMetadataSnapshot(value, identityId) ||
    identityId !== previous.identityId ||
    !requestIsValid ||
    value.revision === previous.revision
  ) {
    return false;
  }
  for (const field of ["name", "sortName"] as const) {
    const requestedValue = request.changes[field];
    const nextValue = value[field];
    const nextResolved = value.fields[field];
    if (requestedValue === undefined) {
      if (
        nextValue !== previous[field] ||
        !sameResolvedField(nextResolved, previous.fields[field])
      ) {
        return false;
      }
    } else if (
      nextValue !== requestedValue ||
      nextResolved?.value !== requestedValue ||
      nextResolved.locked !== true ||
      nextResolved.sourceProvider !== "manual"
    ) {
      return false;
    }
  }
  return Object.keys(request.changes).length > 0;
}

export function bookAuthorMetadataAccess(
  input: BookAuthorMetadataAccessInput
): BookAuthorMetadataAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (
    !input.snapshotReady ||
    !isBookAuthorMetadataSnapshot(input.snapshot, input.expectedIdentityId)
  ) {
    return { allowed: false, reason: "snapshot-unknown" };
  }
  return { allowed: true };
}

/** Prefix keys verified in BookDetail, BooksLibrary, AudiobookDetail and AudiobooksLibrary. */
export function bookAuthorMetadataRefreshTargets(): readonly BookAuthorMetadataRefreshTarget[] {
  return [
    { queryKey: ["books"], exact: false },
    { queryKey: ["audiobook"], exact: false },
    { queryKey: ["audiobooks"], exact: false },
    { queryKey: ["wanted"], exact: false },
  ];
}

export function bookAuthorMetadataRecoveryState(status: number | undefined): "ready" | "reload" {
  return status === 409 || status === 404 ? "reload" : "ready";
}
