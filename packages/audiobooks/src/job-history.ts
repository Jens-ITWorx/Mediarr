import { createHash } from "node:crypto";
import { isPostgresDb, sql, type Db } from "@mediarr/database";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const PAGE_SIZE = 128;
const READINESS_PAGE_SIZE = 16;
const READINESS_MAX_ROWS = 512;
const READINESS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const READINESS_MAX_ENTRY_BYTES = 1024 * 1024;
// Import jobs can contain 4096 source paths. Bound SQL inspection without hydrating that manifest.
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

function boundedText(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${max} then ${ref} else null end`;
}

function editionScope(db: Db, maxPayloadBytes = MAX_PAYLOAD_BYTES) {
  if (isPostgresDb(db)) {
    // CASE nesting is intentional: neither a malformed JSONB cast nor duplicate-key collapse
    // may abort the caller's transaction or turn ambiguous history into an unrelated Edition.
    return sql<string | null>`case when octet_length(payload) <= ${maxPayloadBytes} then
      case when pg_input_is_valid(payload, 'jsonb') then
        case when payload is json object with unique keys then
          case when jsonb_typeof(payload::jsonb -> 'editionId') = 'string' then
            case when octet_length(payload::jsonb ->> 'editionId') = 36
              then payload::jsonb ->> 'editionId' else null end
          else null end
        else null end
      else null end
    else null end`;
  }
  return sql<string | null>`case when length(cast(payload as blob)) <= ${maxPayloadBytes} then
    case when json_valid(payload) then
      case when json_type(payload) = 'object' then
        (select case when count(*) = 1 and min(type) = 'text' then
          case when length(cast(min(value) as blob)) = 36 then min(value) else null end
        else null end from json_each(payload) where key = 'editionId')
      else null end
    else null end
  else null end`;
}

export interface AudiobookJobReadinessEvidence {
  blockers: string[];
  matchingSucceededJobs: number;
  evidence: Array<{
    id: string;
    type: string;
    status: string;
    editionId: string | null;
    fulfillmentPlanId: string | null;
    nonMaterial?: true;
    resultRevision?: string | null;
  }>;
}

function resultFulfillmentPlanId(db: Db) {
  const bytes = isPostgresDb(db) ? sql`octet_length(result)` : sql`length(cast(result as blob))`;
  if (isPostgresDb(db))
    return sql<string | null>`case when ${bytes} <= 16384 then
      case when pg_input_is_valid(result, 'jsonb') then
        case when result is json object with unique keys then
          case when jsonb_typeof(result::jsonb -> 'fulfillmentPlanId') = 'string' and
            octet_length(result::jsonb ->> 'fulfillmentPlanId') = 36
            then result::jsonb ->> 'fulfillmentPlanId' else null end
        else null end
      else null end
    else null end`;
  return sql<string | null>`case when ${bytes} <= 16384 then
    case when json_valid(result) then
      case when json_type(result) = 'object' then
        (select case when count(*) = 1 and min(type) = 'text' and
          length(cast(min(value) as blob)) = 36 then min(value) else null end
          from json_each(result) where key = 'fulfillmentPlanId')
      else null end
    else null end
  else null end`;
}

function provenReadinessScope(db: Db) {
  const scope = editionScope(db, READINESS_MAX_ENTRY_BYTES);
  const valid = isPostgresDb(db)
    ? sql<boolean>`${scope} ~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'`
    : sql<boolean>`length(${scope}) = 36 and length(replace(${scope}, '-', '')) = 32
      and substr(${scope}, 9, 1) = '-' and substr(${scope}, 14, 1) = '-'
      and substr(${scope}, 19, 1) = '-' and substr(${scope}, 24, 1) = '-'
      and replace(${scope}, '-', '') not glob '*[^0-9a-fA-F]*'`;
  return sql<string | null>`case when ${valid} then ${scope} else null end`;
}

function boundedReadinessResult(db: Db) {
  const bytes = isPostgresDb(db) ? sql`octet_length(result)` : sql`length(cast(result as blob))`;
  if (isPostgresDb(db))
    return sql<string | null>`case when ${bytes} <= 16384 then
      case when pg_input_is_valid(result, 'jsonb') then
        case when result is json object with unique keys then result else null end
      else null end
    else null end`;
  return sql<string | null>`case when ${bytes} <= 16384 then
    case when json_valid(result) then
      case when json_type(result) = 'object' then
        case when not exists (select 1 from json_tree(result)
          where typeof(key) = 'text' group by parent, key having count(*) > 1)
          then result else null end
      else null end
    else null end
  else null end`;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join(",") === keys.sort().join(",");
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value) <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/u.test(value);

// pipeline.ts also emits the same rejected envelope AFTER a failed journal. Only these
// exact pre-journal reasons establish a no-material outcome; status alone is not authority.
const rejectedImportReasons = new Set([
  "Acquired Audio target is invalid; review the acquisition intent.",
  "Sources are outside the admitted download root or that root changed.",
  "edition not found",
  "work/author not found",
  "Edition metadata changed while capturing the import binding; reload and review",
  "Measured audio streams do not match the exact acquired target.",
  "no readable audio files passed Media Truth",
]);

function nonMaterialResult(type: string, result: Record<string, unknown>): boolean {
  if (type === "audiobooks.import") {
    const hasRejected = Object.hasOwn(result, "rejected");
    if (
      !exact(result, [
        "status",
        "representationId",
        "files",
        "chapterCount",
        "reason",
        ...(hasRejected ? ["rejected"] : []),
      ]) ||
      result.status !== "rejected" ||
      result.representationId !== null ||
      !Array.isArray(result.files) ||
      result.files.length !== 0 ||
      result.chapterCount !== 0 ||
      typeof result.reason !== "string" ||
      !rejectedImportReasons.has(result.reason)
    )
      return false;
    if (!hasRejected) return true;
    return (
      [
        "Measured audio streams do not match the exact acquired target.",
        "no readable audio files passed Media Truth",
      ].includes(result.reason) &&
      Array.isArray(result.rejected) &&
      result.rejected.length <= 4096 &&
      result.rejected.every(
        (row) =>
          object(row) &&
          exact(row, ["path", "reason"]) &&
          text(row.path, 8192) &&
          text(row.reason, 2048)
      )
    );
  }
  // transform.ts projects this envelope only from generateM4B before journal admission.
  // A checksum, output, fulfillment, or reconciliation field belongs to a different outcome.
  if (
    type !== "audiobooks.m4b" ||
    !exact(result, ["status", "representationId", "file", "provenance", "reason"]) ||
    result.status !== "validation-failed" ||
    result.representationId !== null ||
    result.file !== null ||
    !text(result.reason, 2048) ||
    !object(result.provenance)
  )
    return false;
  const p = result.provenance;
  return (
    exact(p, [
      "sourceFiles",
      "sourceRepresentationId",
      "tool",
      "toolVersion",
      "options",
      "timestamp",
      "outputChecksum",
      "chapterSource",
    ]) &&
    Array.isArray(p.sourceFiles) &&
    p.sourceFiles.length > 0 &&
    p.sourceFiles.length <= 4096 &&
    p.sourceFiles.every((file) => text(file, 8192)) &&
    typeof p.sourceRepresentationId === "string" &&
    UUID.test(p.sourceRepresentationId) &&
    p.tool === "ffmpeg" &&
    (p.toolVersion === null || text(p.toolVersion, 1024)) &&
    Array.isArray(p.options) &&
    p.options.length <= 64 &&
    p.options.every((option) => text(option, 8192)) &&
    typeof p.timestamp === "string" &&
    p.timestamp.length === 24 &&
    Number.isFinite(Date.parse(p.timestamp)) &&
    new Date(p.timestamp).toISOString() === p.timestamp &&
    p.outputChecksum === null &&
    typeof p.chapterSource === "string" &&
    ["embedded", "provider", "manual", "derived", "none"].includes(p.chapterSource)
  );
}

/** Bounded job evidence for reconfiguration; unlike the pristine guard, settled history may pass. */
export async function inspectAudiobookJobsForReadiness(
  db: Db,
  editionId: string
): Promise<AudiobookJobReadinessEvidence> {
  if (typeof editionId !== "string" || !UUID.test(editionId))
    return { blockers: ["invalid_edition"], matchingSucceededJobs: 0, evidence: [] };
  const resourceRef = `audiobook-edition:${editionId}`;
  const blockers = new Set<string>();
  const evidence: AudiobookJobReadinessEvidence["evidence"] = [];
  const scopedEdition = provenReadinessScope(db);
  let cursor: string | undefined;
  let rowsSeen = 0;
  let payloadBytes = 0;
  let matchingSucceededJobs = 0;
  for (;;) {
    let query = db
      .selectFrom("jobs")
      .select([
        boundedText(db, "id", 200).as("id"),
        boundedText(db, "type", 128).as("type"),
        boundedText(db, "resource_ref", 256).as("resourceRef"),
        sql<number>`case when resource_ref is null then 0 else 1 end`.as("hasResource"),
        boundedText(db, "status", 32).as("status"),
        resultFulfillmentPlanId(db).as("fulfillmentPlanId"),
        boundedReadinessResult(db).as("result"),
        sql<number>`case when ${isPostgresDb(db) ? sql`octet_length(result)` : sql`length(cast(result as blob))`} <= 16384 then coalesce(${isPostgresDb(db) ? sql`octet_length(result)` : sql`length(cast(result as blob))`}, 0) else 16385 end`.as(
          "resultBytes"
        ),
        sql<number>`case when ${isPostgresDb(db) ? sql`octet_length(payload)` : sql`length(cast(payload as blob))`} <= ${READINESS_MAX_ENTRY_BYTES} then ${isPostgresDb(db) ? sql`octet_length(payload)` : sql`length(cast(payload as blob))`} else ${READINESS_MAX_ENTRY_BYTES + 1} end`.as(
          "payloadBytes"
        ),
        editionScope(db, READINESS_MAX_ENTRY_BYTES).as("editionId"),
      ])
      .where((eb) =>
        eb.or([eb("type", "like", "audiobooks.%"), eb("resource_ref", "=", resourceRef)])
      )
      // Skip only supported jobs with valid, non-conflicting edition scope for another edition.
      // Invalid, unknown, and resource-conflicting legacy rows remain visible and fail closed.
      .where(
        sql<boolean>`not (
          type in ('audiobooks.import', 'audiobooks.m4b') and
          ${scopedEdition} is not null and lower(${scopedEdition}) <> ${editionId.toLowerCase()} and
          (resource_ref is null or resource_ref = 'audiobook-edition:' || ${scopedEdition})
        )`
      )
      .orderBy("id")
      .limit(READINESS_PAGE_SIZE);
    if (cursor !== undefined) query = query.where("id", ">", cursor);
    const rows = await query.execute();
    if (rowsSeen + rows.length > READINESS_MAX_ROWS) {
      blockers.add("job_history_overflow");
      break;
    }
    for (const row of rows) {
      rowsSeen++;
      if (!row.id || row.id === cursor || !row.type || !row.status) {
        blockers.add("job_history_ambiguous");
        continue;
      }
      payloadBytes += row.payloadBytes + row.resultBytes;
      if (payloadBytes > READINESS_MAX_PAYLOAD_BYTES) {
        blockers.add("job_history_overflow");
        break;
      }
      let result: Record<string, unknown> | null = null;
      if (row.result !== null) {
        const parsed: unknown = JSON.parse(row.result);
        if (object(parsed)) result = parsed;
      }
      const nonMaterial =
        row.status === "succeeded" && !!result && nonMaterialResult(row.type, result);
      const completion = {
        ...(nonMaterial ? { nonMaterial: true as const } : {}),
        resultRevision:
          row.result === null ? null : createHash("sha256").update(row.result).digest("hex"),
      };
      const inspectCompletion = () => {
        matchingSucceededJobs++;
        const materialStatus = row.type === "audiobooks.import" ? "imported" : "generated";
        if (
          !nonMaterial &&
          (!row.fulfillmentPlanId ||
            !UUID.test(row.fulfillmentPlanId) ||
            !result ||
            (Object.hasOwn(result, "status") && result.status !== materialStatus))
        )
          blockers.add("job_completion_uncorrelated");
      };
      if (row.resourceRef === resourceRef) {
        if (row.type !== "audiobooks.import" && row.type !== "audiobooks.m4b") {
          blockers.add("job_scope_unknown");
          evidence.push({
            id: row.id,
            type: row.type,
            status: row.status,
            editionId: null,
            fulfillmentPlanId: null,
          });
          continue;
        }
        if (
          !row.editionId ||
          !UUID.test(row.editionId) ||
          row.editionId.toLowerCase() !== editionId.toLowerCase()
        ) {
          blockers.add("job_scope_ambiguous");
          evidence.push({
            id: row.id,
            type: row.type,
            status: row.status,
            editionId: null,
            fulfillmentPlanId: null,
          });
          continue;
        }
        evidence.push({
          id: row.id,
          type: row.type,
          status: row.status,
          editionId: row.editionId,
          fulfillmentPlanId: row.fulfillmentPlanId,
          ...completion,
        });
        if (row.status === "succeeded") {
          inspectCompletion();
        } else if (!["failed", "cancelled"].includes(row.status)) blockers.add("job_active");
        continue;
      }
      if (row.type !== "audiobooks.import" && row.type !== "audiobooks.m4b") {
        blockers.add("job_scope_unknown");
        evidence.push({
          id: row.id,
          type: row.type,
          status: row.status,
          editionId: null,
          fulfillmentPlanId: null,
        });
        continue;
      }
      if (
        !row.editionId ||
        !UUID.test(row.editionId) ||
        (row.hasResource !== 0 && row.resourceRef !== `audiobook-edition:${row.editionId}`)
      ) {
        blockers.add("job_scope_unknown");
        evidence.push({
          id: row.id,
          type: row.type,
          status: row.status,
          editionId: null,
          fulfillmentPlanId: null,
        });
        continue;
      }
      if (row.editionId.toLowerCase() !== editionId.toLowerCase()) continue;
      evidence.push({
        id: row.id,
        type: row.type,
        status: row.status,
        editionId: row.editionId,
        fulfillmentPlanId: row.fulfillmentPlanId,
        ...completion,
      });
      if (row.status === "succeeded") {
        inspectCompletion();
      } else if (!["failed", "cancelled"].includes(row.status)) blockers.add("job_active");
    }
    if (blockers.has("job_history_overflow") || rows.length < READINESS_PAGE_SIZE) break;
    const next = rows.at(-1)?.id;
    if (!next || next === cursor) {
      blockers.add("job_history_ambiguous");
      break;
    }
    cursor = next;
  }
  return { blockers: [...blockers].sort(), matchingSucceededJobs, evidence };
}

/** Shared pristine-Edition guard: all retained Audio jobs count. Callers own admission locks. */
export async function hasAudiobookJobHistory(db: Db, editionId: string): Promise<boolean> {
  if (typeof editionId !== "string" || !UUID.test(editionId)) return true;
  const resourceRef = `audiobook-edition:${editionId}`;
  let cursor: string | undefined;
  for (;;) {
    let query = db
      .selectFrom("jobs")
      .select([
        boundedText(db, "id", 200).as("id"),
        boundedText(db, "type", 128).as("type"),
        boundedText(db, "resource_ref", 256).as("resourceRef"),
        sql<number>`case when resource_ref is null then 0 else 1 end`.as("hasResource"),
        editionScope(db).as("editionId"),
      ])
      .where((eb) =>
        eb.or([eb("type", "like", "audiobooks.%"), eb("resource_ref", "=", resourceRef)])
      )
      .orderBy("id")
      .limit(PAGE_SIZE);
    if (cursor !== undefined) query = query.where("id", ">", cursor);
    const rows = await query.execute();
    const pageIds = new Set<string>();
    for (const row of rows) {
      if (!row.id || row.id === cursor || pageIds.has(row.id) || !row.type) return true;
      pageIds.add(row.id);
      if (row.resourceRef === resourceRef) return true;
      if (row.type !== "audiobooks.import" && row.type !== "audiobooks.m4b") return true;
      if (
        !row.editionId ||
        !UUID.test(row.editionId) ||
        (row.hasResource !== 0 && row.resourceRef !== `audiobook-edition:${row.editionId}`)
      )
        return true;
      if (row.editionId.toLowerCase() === editionId.toLowerCase()) return true;
    }
    if (rows.length < PAGE_SIZE) return false;
    const next = rows.at(-1)?.id;
    if (!next || next === cursor) return true;
    cursor = next;
  }
}
