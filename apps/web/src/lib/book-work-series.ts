const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sha = /^[a-f0-9]{64}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  record(value) &&
  Reflect.ownKeys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const isUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);

export interface BookWorkSeriesPair {
  seriesName: string | null;
  seriesPosition: number | null;
}
export interface BookWorkSeriesSnapshot extends BookWorkSeriesPair {
  workIdentityId: string;
  authorIdentityId: string;
  field: { value: BookWorkSeriesPair; sourceProvider: "manual" | null; locked: boolean };
  revision: string;
}
export interface BookWorkSeriesChange {
  reviewed: BookWorkSeriesSnapshot;
  expectedRevision: string;
  changes: BookWorkSeriesPair;
}
export type BookWorkSeriesValidation =
  | { valid: true; value: BookWorkSeriesPair }
  | { valid: false; reason: "pair" | "name" | "position" };

export function validateBookWorkSeriesPair(value: unknown): BookWorkSeriesValidation {
  if (!exact(value, ["seriesName", "seriesPosition"])) return { valid: false, reason: "pair" };
  const { seriesName, seriesPosition } = value;
  if (
    seriesName !== null &&
    (typeof seriesName !== "string" ||
      !seriesName.trim() ||
      seriesName.length > 1000 ||
      new TextEncoder().encode(seriesName).length > 4000 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(seriesName))
  )
    return { valid: false, reason: "name" };
  if (
    (seriesPosition !== null &&
      (typeof seriesPosition !== "number" ||
        !Number.isFinite(seriesPosition) ||
        seriesPosition < 0)) ||
    (seriesName === null && seriesPosition !== null)
  )
    return { valid: false, reason: "position" };
  return { valid: true, value: { seriesName, seriesPosition } };
}

export function parseBookWorkSeriesDraft(
  seriesName: string,
  position: string,
  clear: boolean
): BookWorkSeriesValidation {
  if (clear) return { valid: true, value: { seriesName: null, seriesPosition: null } };
  if (position !== "" && !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(position))
    return { valid: false, reason: "position" };
  return validateBookWorkSeriesPair({
    seriesName,
    seriesPosition: position === "" ? null : Number(position),
  });
}

const samePair = (a: BookWorkSeriesPair, b: BookWorkSeriesPair) =>
  a.seriesName === b.seriesName && a.seriesPosition === b.seriesPosition;
export function parseBookWorkSeriesSnapshot(value: unknown): BookWorkSeriesSnapshot | null {
  if (
    !exact(value, [
      "workIdentityId",
      "authorIdentityId",
      "seriesName",
      "seriesPosition",
      "field",
      "revision",
    ]) ||
    !isUuid(value.workIdentityId) ||
    !isUuid(value.authorIdentityId) ||
    typeof value.revision !== "string" ||
    !sha.test(value.revision) ||
    !exact(value.field, ["value", "sourceProvider", "locked"])
  )
    return null;
  const pair = validateBookWorkSeriesPair({
    seriesName: value.seriesName,
    seriesPosition: value.seriesPosition,
  });
  const mirror = validateBookWorkSeriesPair(value.field.value);
  if (
    !pair.valid ||
    !mirror.valid ||
    !samePair(pair.value, mirror.value) ||
    !(
      (value.field.sourceProvider === null && value.field.locked === false) ||
      (value.field.sourceProvider === "manual" && value.field.locked === true)
    )
  )
    return null;
  return {
    workIdentityId: value.workIdentityId,
    authorIdentityId: value.authorIdentityId,
    ...pair.value,
    field: {
      value: { ...mirror.value },
      sourceProvider: value.field.sourceProvider,
      locked: value.field.locked,
    },
    revision: value.revision,
  };
}

export function bookWorkSeriesAccess(input: {
  expectedWorkId: string;
  work: unknown;
  author: unknown;
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
}): { allowed: boolean } {
  const { work, author } = input;
  return {
    allowed:
      input.sessionReady &&
      input.isAdmin &&
      input.observeReady &&
      input.observe === false &&
      input.detailReady &&
      isUuid(input.expectedWorkId) &&
      record(work) &&
      work.identityId === input.expectedWorkId &&
      isUuid(work.authorIdentityId) &&
      record(author) &&
      author.identityId === work.authorIdentityId &&
      validateBookWorkSeriesPair({
        seriesName: work.seriesName,
        seriesPosition: work.seriesPosition,
      }).valid,
  };
}

export function resolveBookWorkSeries(
  work: unknown,
  author: unknown,
  value: unknown,
  workId: string
): BookWorkSeriesSnapshot | null {
  const parsed = parseBookWorkSeriesSnapshot(value);
  if (
    !parsed ||
    !record(work) ||
    !record(author) ||
    !isUuid(workId) ||
    parsed.workIdentityId !== workId ||
    work.identityId !== workId ||
    parsed.authorIdentityId !== work.authorIdentityId ||
    author.identityId !== parsed.authorIdentityId ||
    parsed.seriesName !== work.seriesName ||
    parsed.seriesPosition !== work.seriesPosition
  )
    return null;
  return parsed;
}

export function createBookWorkSeriesChange(
  snapshot: BookWorkSeriesSnapshot,
  input: unknown
): BookWorkSeriesChange | null {
  const reviewed = parseBookWorkSeriesSnapshot(snapshot),
    pair = validateBookWorkSeriesPair(input);
  if (!reviewed || !pair.valid || (reviewed.field.locked && samePair(reviewed, pair.value)))
    return null;
  return { reviewed, expectedRevision: reviewed.revision, changes: { ...pair.value } };
}

export function bookWorkSeriesRequest(
  change: BookWorkSeriesChange
): { expectedRevision: string; changes: BookWorkSeriesPair } | null {
  if (!exact(change, ["reviewed", "expectedRevision", "changes"])) return null;
  const reviewed = parseBookWorkSeriesSnapshot(change.reviewed),
    pair = validateBookWorkSeriesPair(change.changes);
  if (
    !reviewed ||
    !pair.valid ||
    change.expectedRevision !== reviewed.revision ||
    (reviewed.field.locked && samePair(reviewed, pair.value))
  )
    return null;
  return { expectedRevision: reviewed.revision, changes: { ...pair.value } };
}

export function isCurrentBookWorkSeriesChange(
  work: unknown,
  author: unknown,
  value: unknown,
  workId: string,
  change: BookWorkSeriesChange
): boolean {
  if (!bookWorkSeriesRequest(change)) return false;
  const current = resolveBookWorkSeries(work, author, value, workId),
    reviewed = parseBookWorkSeriesSnapshot(change.reviewed);
  return !!current && !!reviewed && JSON.stringify(current) === JSON.stringify(reviewed);
}

export function isBookWorkSeriesResponse(value: unknown, change: BookWorkSeriesChange): boolean {
  if (!bookWorkSeriesRequest(change)) return false;
  const parsed = parseBookWorkSeriesSnapshot(value);
  return (
    !!parsed &&
    parsed.workIdentityId === change.reviewed.workIdentityId &&
    parsed.authorIdentityId === change.reviewed.authorIdentityId &&
    samePair(parsed, change.changes) &&
    parsed.field.sourceProvider === "manual" &&
    parsed.field.locked &&
    parsed.revision !== change.expectedRevision
  );
}
