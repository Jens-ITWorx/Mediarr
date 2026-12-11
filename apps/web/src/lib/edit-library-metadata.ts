import { isPartialCalendarDate } from "@mediarr/contracts";

export type LibraryMetadataDomain = "movie" | "series" | "book" | "album";
export type LibraryMetadataFieldName = "title" | "year" | "firstReleaseDate";

export interface LibraryMetadataRefreshTarget {
  queryKey: readonly string[];
  exact: boolean;
}

export function libraryMetadataRefreshTargets(
  domain: LibraryMetadataDomain,
  identityId: string
): readonly LibraryMetadataRefreshTarget[] {
  if (domain === "album") {
    return [
      "artist",
      "artists",
      "music",
      "album",
      "album-releases",
      "music-track-mappings",
      "music-quality-policy",
      "music-file-assignments",
      "music-file-assignment",
      "music-file-targets",
      "wanted",
      "activity",
      "activity-detail",
    ]
      .map((key) => ({ queryKey: [key], exact: false }))
      .concat([{ queryKey: ["media-history", `album:${identityId}`], exact: false }]);
  }
  if (domain === "book") {
    return [
      { queryKey: ["books", "work", identityId], exact: true },
      { queryKey: ["books", "authors"], exact: true },
      { queryKey: ["books", "wanted"], exact: true },
      { queryKey: ["wanted"], exact: false },
      { queryKey: ["activity"], exact: false },
      { queryKey: ["activity-detail"], exact: false },
    ];
  }
  const plural = domain === "movie" ? "movies" : "series";
  const detail = domain === "movie" ? "movie" : "series";
  const recent = domain === "movie" ? "recent-movies" : "recent-series";
  return [
    { queryKey: [detail, identityId], exact: true },
    { queryKey: [plural, "overview"], exact: true },
    { queryKey: [plural, "list"], exact: false },
    { queryKey: ["home", recent], exact: true },
  ];
}

export interface ResolvedLibraryMetadataField<T> {
  field: string;
  value: T;
  sourceProvider: string;
  sourceId: string | null;
  fetchedAt: string;
  confidence: number;
  locked: boolean;
  stale: boolean;
}

interface LibraryMetadataSnapshotBase {
  identityId: string;
  domain: LibraryMetadataDomain;
  title: string;
  year: number | null;
  firstReleaseDate?: string | null;
  revision: string;
  /** Required and validated for album responses; absent in legacy domains. */
  access?: { canEdit: boolean; reason: string | null };
  fields: {
    title: ResolvedLibraryMetadataField<string> | null;
    year: ResolvedLibraryMetadataField<number | null> | null;
    firstReleaseDate?: ResolvedLibraryMetadataField<string | null> | null;
  };
}

export type LibraryMetadataSnapshot = LibraryMetadataSnapshotBase &
  (
    | {
        domain: "album";
        firstReleaseDate: string | null;
        fields: LibraryMetadataSnapshotBase["fields"] & {
          firstReleaseDate: ResolvedLibraryMetadataField<string | null> | null;
        };
      }
    | { domain: Exclude<LibraryMetadataDomain, "album"> }
  );

export interface LibraryMetadataDraft {
  title: string;
  year: string;
  lockTitle: boolean;
  lockYear: boolean;
  firstReleaseDate?: string;
  lockFirstReleaseDate?: boolean;
}

export interface SaveLibraryMetadataRequest {
  expectedRevision: string;
  changes: {
    title?: string;
    year?: number | null;
    firstReleaseDate?: string | null;
  };
}

export type LibraryMetadataRecoveryState = "ready" | "reload" | "review";

export class LibraryMetadataDraftError extends Error {
  constructor(
    readonly field: LibraryMetadataFieldName | "changes",
    readonly code: "titleInvalid" | "yearInvalid" | "dateInvalid" | "dateYearMismatch" | "noChanges"
  ) {
    super(code);
    this.name = "LibraryMetadataDraftError";
  }
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const validYear = (value: unknown) =>
  value === null || (Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 9999);
function validAlbumSnapshot(snapshot: LibraryMetadataSnapshot): boolean {
  const access = snapshot.access;
  if (
    !UUID_PATTERN.test(snapshot.identityId) ||
    !boundedText(snapshot.title, 1000) ||
    !validYear(snapshot.year) ||
    !Object.hasOwn(snapshot, "firstReleaseDate") ||
    !(snapshot.firstReleaseDate === null || isPartialCalendarDate(snapshot.firstReleaseDate)) ||
    (typeof snapshot.firstReleaseDate === "string" &&
      Number(snapshot.firstReleaseDate.slice(0, 4)) !== snapshot.year) ||
    !Object.hasOwn(snapshot.fields, "firstReleaseDate") ||
    !isResolvedField(snapshot.fields.firstReleaseDate) ||
    !access ||
    typeof access.canEdit !== "boolean" ||
    !(access.reason === null || boundedText(access.reason, 1000))
  )
    return false;
  for (const name of ["title", "year", "firstReleaseDate"] as const) {
    const field = snapshot.fields[name];
    if (!field) continue;
    if (
      field.field !== name ||
      !boundedText(field.sourceProvider, 256) ||
      !(field.sourceId === null || boundedText(field.sourceId, 1024)) ||
      !boundedText(field.fetchedAt, 64) ||
      !Number.isFinite(Date.parse(field.fetchedAt)) ||
      field.confidence < 0 ||
      field.confidence > 1 ||
      (name === "title"
        ? !boundedText(field.value, 1000)
        : name === "year"
          ? !validYear(field.value)
          : !(field.value === null || isPartialCalendarDate(field.value)))
    )
      return false;
  }
  return true;
}

/** Compare parsed review evidence without depending on JSON object key order. */
export function sameLibraryMetadataReview(
  a: LibraryMetadataSnapshot,
  b: LibraryMetadataSnapshot
): boolean {
  const evidence = (s: LibraryMetadataSnapshot) => [
    s.identityId,
    s.domain,
    s.revision,
    s.title,
    s.year,
    ...(s.domain === "album" ? [s.firstReleaseDate] : []),
    ...(
      ["title", "year", ...(s.domain === "album" ? ["firstReleaseDate" as const] : [])] as const
    ).map((name) => {
      const f = s.fields[name];
      return resolvedFieldReview(f);
    }),
    s.access?.canEdit,
    s.access?.reason,
  ];
  return JSON.stringify(evidence(a)) === JSON.stringify(evidence(b));
}

function resolvedFieldReview(field: ResolvedLibraryMetadataField<unknown> | null | undefined) {
  return (
    field && [
      field.field,
      field.value,
      field.sourceProvider,
      field.sourceId,
      field.fetchedAt,
      field.confidence,
      field.locked,
      field.stale,
    ]
  );
}

function isResolvedField(value: unknown): value is ResolvedLibraryMetadataField<unknown> | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const field = value as Partial<ResolvedLibraryMetadataField<unknown>>;
  return (
    typeof field.field === "string" &&
    typeof field.sourceProvider === "string" &&
    (field.sourceId === null || typeof field.sourceId === "string") &&
    typeof field.fetchedAt === "string" &&
    typeof field.confidence === "number" &&
    Number.isFinite(field.confidence) &&
    typeof field.locked === "boolean" &&
    typeof field.stale === "boolean"
  );
}

export function isLibraryMetadataSnapshot(
  value: unknown,
  expectedDomain: LibraryMetadataDomain,
  expectedIdentityId: string
): value is LibraryMetadataSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<LibraryMetadataSnapshot>;
  const fields = snapshot.fields;
  return (
    snapshot.identityId === expectedIdentityId &&
    snapshot.domain === expectedDomain &&
    typeof snapshot.title === "string" &&
    (snapshot.year === null ||
      (typeof snapshot.year === "number" && Number.isInteger(snapshot.year))) &&
    typeof snapshot.revision === "string" &&
    REVISION_PATTERN.test(snapshot.revision) &&
    Boolean(fields) &&
    typeof fields === "object" &&
    Object.hasOwn(fields, "title") &&
    Object.hasOwn(fields, "year") &&
    isResolvedField(fields.title) &&
    (fields.title === null || typeof fields.title.value === "string") &&
    isResolvedField(fields.year) &&
    (expectedDomain !== "book" ||
      fields.year === null ||
      fields.year.field === "firstPublishedYear") &&
    (fields.year === null ||
      fields.year.value === null ||
      (typeof fields.year.value === "number" && Number.isInteger(fields.year.value))) &&
    (expectedDomain !== "album" || validAlbumSnapshot(snapshot as LibraryMetadataSnapshot))
  );
}

export function createLibraryMetadataDraft(
  snapshot: LibraryMetadataSnapshot
): LibraryMetadataDraft {
  return {
    title: snapshot.title,
    year: snapshot.year === null ? "" : String(snapshot.year),
    lockTitle: snapshot.fields.title?.locked ?? false,
    lockYear: snapshot.fields.year?.locked ?? false,
    ...(snapshot.domain === "album"
      ? {
          firstReleaseDate: snapshot.firstReleaseDate ?? "",
          lockFirstReleaseDate: snapshot.fields.firstReleaseDate?.locked ?? false,
        }
      : {}),
  };
}

function parseYear(value: string): number | null {
  const normalized = value.trim();
  if (!normalized) return null;
  if (!/^\d+$/.test(normalized)) {
    throw new LibraryMetadataDraftError("year", "yearInvalid");
  }
  const year = Number(normalized);
  if (!Number.isSafeInteger(year) || year < 1 || year > 9999) {
    throw new LibraryMetadataDraftError("year", "yearInvalid");
  }
  return year;
}

export function buildSaveLibraryMetadataRequest(
  snapshot: LibraryMetadataSnapshot,
  draft: LibraryMetadataDraft
): SaveLibraryMetadataRequest {
  const title = draft.title.trim();
  if (!title || title.length > 1000 || (snapshot.domain === "album" && !boundedText(title, 1000))) {
    throw new LibraryMetadataDraftError("title", "titleInvalid");
  }
  const changes: SaveLibraryMetadataRequest["changes"] = {};

  if (title !== snapshot.title || (draft.lockTitle && snapshot.fields.title?.locked !== true)) {
    changes.title = title;
  }
  const normalizedDraftYear = draft.year.trim();
  const normalizedSnapshotYear = snapshot.year === null ? "" : String(snapshot.year);
  const yearNeedsParsing =
    normalizedDraftYear !== normalizedSnapshotYear ||
    (draft.lockYear && snapshot.fields.year?.locked !== true);
  const year = yearNeedsParsing ? parseYear(draft.year) : snapshot.year;
  if (year !== snapshot.year || (draft.lockYear && snapshot.fields.year?.locked !== true)) {
    changes.year = year;
  }
  if (snapshot.domain === "album") {
    const date =
      draft.firstReleaseDate === undefined
        ? (snapshot.firstReleaseDate ?? null)
        : draft.firstReleaseDate.trim() || null;
    if (date !== null && !isPartialCalendarDate(date)) {
      throw new LibraryMetadataDraftError("firstReleaseDate", "dateInvalid");
    }
    if (
      date !== snapshot.firstReleaseDate ||
      (draft.lockFirstReleaseDate && snapshot.fields.firstReleaseDate?.locked !== true)
    ) {
      changes.firstReleaseDate = date;
    }
    if (
      (changes.year !== undefined || changes.firstReleaseDate !== undefined) &&
      date !== null &&
      Number(date.slice(0, 4)) !== year
    ) {
      throw new LibraryMetadataDraftError("firstReleaseDate", "dateYearMismatch");
    }
  }
  if (Object.keys(changes).length === 0) {
    throw new LibraryMetadataDraftError("changes", "noChanges");
  }
  return { expectedRevision: snapshot.revision, changes };
}

export function isMatchingLibraryMetadataAcknowledgment(
  value: unknown,
  domain: LibraryMetadataDomain,
  identityId: string,
  request: SaveLibraryMetadataRequest,
  previous?: LibraryMetadataSnapshot
): value is LibraryMetadataSnapshot {
  if (!isLibraryMetadataSnapshot(value, domain, identityId)) return false;
  if (value.revision === request.expectedRevision) return false;
  if (domain !== "album" && request.changes.firstReleaseDate !== undefined) return false;
  if (
    request.changes.title !== undefined &&
    (value.title !== request.changes.title ||
      value.fields.title?.value !== request.changes.title ||
      value.fields.title.locked !== true ||
      value.fields.title.sourceProvider !== "manual")
  ) {
    return false;
  }
  if (
    request.changes.year !== undefined &&
    (value.year !== request.changes.year ||
      value.fields.year?.value !== request.changes.year ||
      value.fields.year.locked !== true ||
      value.fields.year.sourceProvider !== "manual")
  ) {
    return false;
  }
  if (domain === "album") {
    if (
      !previous ||
      previous.domain !== domain ||
      previous.identityId !== identityId ||
      previous.revision !== request.expectedRevision
    )
      return false;
    for (const name of ["title", "year", "firstReleaseDate"] as const) {
      const expected = request.changes[name];
      const next = value.fields[name];
      if (expected !== undefined) {
        if (
          value[name] !== expected ||
          next?.value !== expected ||
          !next.locked ||
          next.sourceProvider !== "manual" ||
          next.stale
        )
          return false;
      } else if (
        value[name] !== previous[name] ||
        JSON.stringify(resolvedFieldReview(next)) !==
          JSON.stringify(resolvedFieldReview(previous.fields[name]))
      )
        return false;
    }
    if (
      (request.changes.year !== undefined || request.changes.firstReleaseDate !== undefined) &&
      value.firstReleaseDate != null &&
      Number(value.firstReleaseDate.slice(0, 4)) !== value.year
    )
      return false;
  }
  return true;
}

export function isMatchingLibraryMetadataUnlockAcknowledgment(
  value: unknown,
  domain: LibraryMetadataDomain,
  identityId: string,
  previous: LibraryMetadataSnapshot,
  field: LibraryMetadataFieldName
): value is LibraryMetadataSnapshot {
  if (!isLibraryMetadataSnapshot(value, domain, identityId)) return false;
  if (field === "firstReleaseDate" && domain !== "album") return false;
  if (value.revision === previous.revision) return false;
  if (domain === "album") {
    if (value.domain !== "album" || previous.domain !== "album") return false;
    const prior = previous.fields[field],
      next = value.fields[field];
    if (
      !prior ||
      !next ||
      value.title !== previous.title ||
      value.year !== previous.year ||
      value.firstReleaseDate !== previous.firstReleaseDate ||
      next.value !== prior.value
    )
      return false;
    const normalized = {
      ...value,
      revision: previous.revision,
      ...(previous.access ? { access: previous.access } : {}),
      fields: { ...value.fields, [field]: { ...next, locked: prior.locked } },
    };
    if (!sameLibraryMetadataReview(normalized, previous)) return false;
  }
  const previousValue = previous[field];
  const currentValue = value[field];
  return (
    currentValue === previousValue &&
    value.fields[field]?.locked === false &&
    value.fields[field]?.sourceProvider === previous.fields[field]?.sourceProvider
  );
}

export function libraryMetadataRecoveryState(
  status: number | undefined
): LibraryMetadataRecoveryState {
  return status === 404 || status === 409 ? "reload" : "ready";
}
