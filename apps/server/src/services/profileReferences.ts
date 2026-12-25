import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  AppError,
  ErrorCode,
  seriesTypeSchema,
  storedSeriesMonitorModeSchema,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";

export interface ProfileReferences {
  counts: Record<string, number | null>;
  isDefault: boolean;
  deletionAvailable: false;
  reason: string;
}

const MAX_ROWS = 2000;
const MAX_TEXT_BYTES = 262_144;
const MAX_TOTAL_BYTES = 2_097_152;
const MAX_SLOTS = 10_000;
const TEXT_SOURCES = {
  representation_profiles: { table: "representation_profiles", column: "slots", key: "id" },
  movies: { table: "movies", column: "monitor_policy", key: "identity_id" },
  series: { table: "series", column: "monitor_policy", key: "identity_id" },
  migration_previews: { table: "migration_reports", column: "plan", key: "id" },
  migration_history: { table: "migration_reports", column: "plan", key: "id" },
  import_list_metadata: { table: "metadata_fields", column: "value", key: "identity_id" },
  import_list_candidates: { table: "metadata_field_candidates", column: "value", key: "id" },
  reconstruction_history: { table: "events", column: "payload", key: "id" },
} as const;
type TextSource = keyof typeof TEXT_SOURCES;

function safeCount(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

// Bound the SQL result before text crosses the driver boundary. Window totals apply to
// at most MAX_ROWS + 1 rows; an overflow sentinel suppresses every text value.
async function boundedText(
  db: Db,
  source: TextSource
): Promise<{ value: string | null; knownProfile: number }[]> {
  const definition = TEXT_SOURCES[source];
  const column = sql.ref(definition.column);
  const key = sql.ref(definition.key);
  let filter = sql`1 = 1`;
  if (source === "migration_previews") filter = sql`mode = 'preview'`;
  else if (source === "migration_history") filter = sql`mode = 'apply'`;
  else if (source === "import_list_metadata" || source === "import_list_candidates")
    filter = sql`substr(field, 1, 11) = 'importList:'`;
  else if (source === "reconstruction_history")
    filter = sql`type in ('recovery.movie.reconstructed', 'recovery.series.reconstructed', 'recovery.series.pack.reconstructed')`;
  const bytes = isPostgresDb(db) ? sql`octet_length(value)` : sql`length(cast(value as blob))`;
  const knownProfile =
    source === "movies" || source === "series"
      ? sql`case when exists (select 1 from quality_profiles where id = bounded.value) then 1 else 0 end`
      : sql`0`;
  const result = await sql<{ value: string | null; knownProfile: number }>`
    select case when count(*) over () <= ${MAX_ROWS}
      and max(${bytes}) over () <= ${MAX_TEXT_BYTES}
      and sum(${bytes}) over () <= ${MAX_TOTAL_BYTES}
      then value else null end as value,
      ${knownProfile} as "knownProfile"
    from (
      select ${column} as value from ${sql.table(definition.table)}
      where ${column} is not null and ${filter} order by ${key} limit ${MAX_ROWS + 1}
    ) as bounded
  `.execute(db);
  return result.rows;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonRecord(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

function profileId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const PLAN_KINDS = new Set([
  "movie",
  "series",
  "comic-series",
  "artist",
  "author",
  "quality-profile",
  "custom-format",
  "indexer",
  "download-client",
  "tag",
  "tag-rule",
  "list-exclusions",
  "delay-profile",
  "release-restriction",
  "naming",
  "language-profile",
  "subtitle-default",
  "subtitle-assignment",
  "music-follow",
]);

async function migrationReferences(
  db: Db,
  source: "migration_previews" | "migration_history",
  id: string
): Promise<number | null> {
  const rows = await boundedText(db, source);
  let count = 0;
  let inspected = 0;
  for (const row of rows) {
    const plan = jsonRecord(row.value);
    if (!plan || !Array.isArray(plan.items)) return null;
    let matched = false;
    inspected += plan.items.length;
    if (inspected > MAX_SLOTS) return null;
    for (const item of plan.items) {
      if (!record(item) || typeof item.kind !== "string" || !PLAN_KINDS.has(item.kind)) return null;
      if (item.kind !== "quality-profile") continue;
      if (!record(item.payload)) return null;
      const target = item.payload.targetProfile;
      if (target === undefined) continue;
      if (!record(target) || !profileId(target.id)) return null;
      if (target.id === id) matched = true;
    }
    if (plan.options !== undefined) {
      if (!record(plan.options)) return null;
      const assignments = plan.options.arrProfileAssignments;
      if (assignments !== undefined) {
        if (!Array.isArray(assignments)) return null;
        inspected += assignments.length;
        if (inspected > MAX_SLOTS) return null;
        for (const assignment of assignments) {
          if (!record(assignment) || !record(assignment.target) || !profileId(assignment.target.id))
            return null;
          if (assignment.target.id === id) matched = true;
        }
      }
    }
    // The same reviewed choice occurs in options and items; count each report only once.
    if (matched) count++;
  }
  return count;
}

async function provenanceReferences(
  db: Db,
  source: "import_list_metadata" | "import_list_candidates" | "reconstruction_history",
  id: string
): Promise<number | null> {
  const rows = await boundedText(db, source);
  let count = 0;
  for (const row of rows) {
    const payload = jsonRecord(row.value);
    if (!payload) return null;
    const selection = source === "reconstruction_history" ? payload.selection : payload;
    if (!record(selection) || !Object.hasOwn(selection, "qualityProfileId")) return null;
    const reference = selection.qualityProfileId;
    if (reference !== null && !profileId(reference)) return null;
    if (reference === id) count++;
  }
  return count;
}

async function slotReferences(db: Db, id: string): Promise<number | null> {
  const rows = await boundedText(db, "representation_profiles");
  let count = 0;
  let inspectedSlots = 0;
  for (const row of rows) {
    if (row.value === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      return null;
    }
    if (!Array.isArray(value)) return null;
    inspectedSlots += value.length;
    if (inspectedSlots > MAX_SLOTS) return null;
    for (const slot of value) {
      if (!slot || typeof slot !== "object" || Array.isArray(slot)) return null;
      const reference: unknown = slot.qualityProfileId;
      if (
        reference !== undefined &&
        reference !== null &&
        (typeof reference !== "string" || !reference.trim())
      )
        return null;
      if (reference === id) count++;
    }
  }
  return count;
}

async function legacyReferences(db: Db, table: "movies" | "series", id: string) {
  const rows = await boundedText(db, table);
  let count = 0;
  for (const row of rows) {
    if (row.value === null) return null;
    if (row.value === id) {
      count++;
      continue;
    }
    if (Number(row.knownProfile) === 1) continue;
    if (table === "movies") return null;
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      return null;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const options = value as Record<string, unknown>;
    // Compat also wrote monitorMode-only options. Unknown keys are preserved by the
    // options editor, so they cannot be certified as reference-free here.
    if (
      Object.keys(options).some(
        (key) => key !== "seriesType" && key !== "monitorMode" && key !== "monitorSpecials"
      ) ||
      (options.monitorSpecials !== undefined && typeof options.monitorSpecials !== "boolean") ||
      !seriesTypeSchema.optional().safeParse(options.seriesType).success ||
      !storedSeriesMonitorModeSchema.optional().safeParse(options.monitorMode).success
    )
      return null;
  }
  return count;
}

async function read(db: Db, id: string): Promise<ProfileReferences> {
  const profile = await db
    .selectFrom("quality_profiles")
    .select("created_at")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!profile)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.profile_not_found_999930725d"),
      404
    );
  const first = await db
    .selectFrom("quality_profiles")
    .select("created_at")
    .orderBy("created_at")
    .limit(1)
    .executeTakeFirstOrThrow();
  const counts: Record<string, number | null> = {};
  for (const table of [
    "movie_representations",
    "episode_representations",
    "audiobook_editions",
    "comic_series",
    "audiobook_desired_assignments",
    "book_format_targets",
    "list_sources",
  ] as const) {
    const row = await db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll().as("count"))
      .where("quality_profile_id", "=", id)
      .executeTakeFirstOrThrow();
    counts[table] = safeCount(row.count);
  }
  for (const table of ["decision_snapshots", "acquisition_delays"] as const) {
    const row = await db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll().as("count"))
      .where("profile_id", "=", id)
      .executeTakeFirstOrThrow();
    counts[table === "decision_snapshots" ? "decision_history" : table] = safeCount(row.count);
  }
  const restrictions = await db
    .selectFrom("release_restrictions")
    .select((eb) => eb.fn.countAll().as("count"))
    .where("scope_type", "=", "profile")
    .where("scope_id", "=", id)
    .executeTakeFirstOrThrow();
  counts.release_restrictions = safeCount(restrictions.count);
  const compat = await db
    .selectFrom("compat_numeric_ids")
    .select((eb) => eb.fn.countAll().as("count"))
    .where("resource_ref", "=", `quality-profile:${id}`)
    .executeTakeFirstOrThrow();
  counts.compat_numeric_ids = safeCount(compat.count);
  counts.representation_slots = await slotReferences(db, id);
  counts.movies_monitor_policy = await legacyReferences(db, "movies", id);
  counts.series_monitor_policy = await legacyReferences(db, "series", id);
  for (const source of ["migration_previews", "migration_history"] as const)
    counts[source] = await migrationReferences(db, source, id);
  for (const source of [
    "import_list_metadata",
    "import_list_candidates",
    "reconstruction_history",
  ] as const)
    counts[source] = await provenanceReferences(db, source, id);
  return {
    counts,
    isDefault: profile.created_at === first.created_at,
    deletionAvailable: false,
    reason:
      "Partial reference inventory only. Null counts indicate evidence that could not be inspected completely. Migration previews are reusable intent; historical reports, metadata and recovery evidence are retained provenance. Queued jobs and other opaque JSON are not fully inspected; deletion remains unavailable.",
  };
}

/** Read-only inventory, not deletion authorization or a fence against reference writers. */
export async function readProfileReferences(db: Db, id: string): Promise<ProfileReferences> {
  if (db.isTransaction) return read(db, id);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => read(trx, id));
}
