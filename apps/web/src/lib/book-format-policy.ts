export interface BookQualityProfileChoice {
  id: string;
  name: string;
  archivedAt: string | null;
  isDefault: boolean;
}

export const BOOK_QUALITY_PROFILES_QUERY_KEY = ["policy", "profiles"] as const;
export const BOOK_FORMATS = ["epub", "pdf", "azw3", "mobi"] as const;
export type BookFormat = (typeof BOOK_FORMATS)[number];

export interface BookAddFormatTarget {
  format: BookFormat;
  requirement: "required" | "optional";
  qualityProfileId: string | null;
}

export interface BookFormatTargetSnapshot {
  id: string;
  format: string;
  editionId: string | null;
  requirement: "required" | "optional";
  monitored: boolean;
  qualityProfileId: string | null;
}

export function hasValidBookFormatPolicyAssignments(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const row of value) {
    if (!isRecord(row)) return false;
    if (
      typeof row.id !== "string" ||
      !row.id.trim() ||
      ids.has(row.id) ||
      typeof row.format !== "string" ||
      !BOOK_FORMATS.includes(row.format as BookFormat) ||
      (row.requirement !== "required" && row.requirement !== "optional") ||
      (row.state !== "wanted" && row.state !== "fulfilled") ||
      typeof row.monitored !== "boolean" ||
      !(row.editionId === null || (typeof row.editionId === "string" && row.editionId.trim())) ||
      !(
        row.qualityProfileId === null ||
        (typeof row.qualityProfileId === "string" && row.qualityProfileId.trim())
      )
    )
      return false;
    ids.add(row.id);
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isFiniteNumberRecord(value: unknown): value is Record<string, number> {
  return (
    isRecord(value) &&
    Object.values(value).every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

function isSizeLimitRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.values(value).every((limit) => {
    if (!isRecord(limit)) return false;
    if (limit.unit === "MiB/min") {
      return [limit.min, limit.preferred, limit.max].every(
        (item) => item === undefined || (typeof item === "number" && Number.isFinite(item))
      );
    }
    return (
      (limit.unit === undefined || limit.unit === "GiB") &&
      [limit.minGb, limit.prefGb, limit.maxGb].every(
        (item) => item === undefined || (typeof item === "number" && Number.isFinite(item))
      )
    );
  });
}

function isProfile(value: unknown): value is BookQualityProfileChoice & Record<string, unknown> {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    (value.archivedAt === null || typeof value.archivedAt === "string") &&
    typeof value.isDefault === "boolean" &&
    typeof value.updatedAt === "string" &&
    Number.isFinite(value.restrictionCount) &&
    isStringArray(value.allowed) &&
    (value.qualityGroups === null ||
      (Array.isArray(value.qualityGroups) && value.qualityGroups.every(isStringArray))) &&
    typeof value.cutoff === "string" &&
    typeof value.upgradesAllowed === "boolean" &&
    typeof value.minFormatScore === "number" &&
    Number.isFinite(value.minFormatScore) &&
    (value.cutoffFormatScore === null ||
      (typeof value.cutoffFormatScore === "number" && Number.isFinite(value.cutoffFormatScore))) &&
    isFiniteNumberRecord(value.formatScores) &&
    isSizeLimitRecord(value.sizeLimits)
  );
}

/** Parse the existing shared GET /policy/profiles response before using any selector authority. */
export function parseBookQualityProfiles(value: unknown): BookQualityProfileChoice[] | null {
  if (!isRecord(value) || !Array.isArray(value.qualities) || !Array.isArray(value.formats))
    return null;
  if (
    !value.qualities.every(
      (quality) =>
        isRecord(quality) &&
        typeof quality.name === "string" &&
        Number.isFinite(quality.order) &&
        (quality.resolution === null ||
          (typeof quality.resolution === "number" && Number.isFinite(quality.resolution))) &&
        typeof quality.source === "string"
    ) ||
    !value.formats.every(
      (format) =>
        isRecord(format) &&
        typeof format.id === "string" &&
        format.id.trim().length > 0 &&
        typeof format.name === "string"
    ) ||
    !Array.isArray(value.profiles) ||
    !value.profiles.every(isProfile)
  )
    return null;
  const ids = value.profiles.map((profile) => profile.id);
  if (new Set(ids).size !== ids.length) return null;
  return value.profiles.map(({ id, name, archivedAt, isDefault }) => ({
    id,
    name,
    archivedAt,
    isDefault,
  }));
}

export function availableBookQualityProfiles(
  profiles: readonly BookQualityProfileChoice[]
): BookQualityProfileChoice[] {
  return profiles.filter((profile) => profile.archivedAt === null);
}

/** Build the explicit nullable profile assignment for every selected Add format. */
export function buildBookAddFormatTargets(
  formats: readonly string[],
  optionalFormats: readonly string[],
  qualityProfileIds: Readonly<Partial<Record<BookFormat, string | null>>>,
  allowEmpty = false
): BookAddFormatTarget[] | null {
  if (
    (formats.length === 0 && !allowEmpty) ||
    new Set(formats).size !== formats.length ||
    formats.some((format) => !BOOK_FORMATS.includes(format as BookFormat)) ||
    optionalFormats.some((format) => !formats.includes(format))
  )
    return null;
  for (const format of formats as BookFormat[]) {
    const selected = qualityProfileIds[format];
    if (
      selected !== undefined &&
      selected !== null &&
      (typeof selected !== "string" || !selected.trim())
    )
      return null;
  }
  return (formats as BookFormat[]).map((format) => ({
    format,
    requirement: optionalFormats.includes(format) ? "optional" : "required",
    qualityProfileId: qualityProfileIds[format] ?? null,
  }));
}

/** Require every desired-format row, including its nullable profile assignment, to match review. */
export function isCurrentBookFormatTargetSnapshot(
  current: readonly BookFormatTargetSnapshot[],
  expected: readonly BookFormatTargetSnapshot[]
): boolean {
  if (current.length !== expected.length) return false;
  const byId = new Map(current.map((target) => [target.id, target]));
  if (
    byId.size !== current.length ||
    new Set(expected.map((target) => target.id)).size !== expected.length
  )
    return false;
  return expected.every((target) => {
    const now = byId.get(target.id);
    return Boolean(
      now &&
      now.format === target.format &&
      now.editionId === target.editionId &&
      now.requirement === target.requirement &&
      now.monitored === target.monitored &&
      now.qualityProfileId === target.qualityProfileId
    );
  });
}
