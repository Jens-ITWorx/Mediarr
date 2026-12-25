import type {
  ActivityDetail,
  ActivityItem,
  ActivityListQuery,
  ActivityListResponse,
  ActivityPhase,
  ActivityProgress,
} from "@mediarr/contracts";
import {
  sql,
  type Db,
  type GrabsTable,
  type JobsTable,
  type OutboxTable,
  type SoulseekTransfersTable,
  type EventsTable,
} from "@mediarr/database";
import type { ClientJob } from "@mediarr/download-clients";
import type { Runtime } from "./runtime.js";
import { activityTextMatches } from "./activity-text-match.js";
import { hideAdultRef, hidePrivateCorrelation, hidePrivateIncident } from "./adultScope.js";
import { isPermissionError, permissionDetail } from "./permission-fix.js";
import { readVideoReplacementHistory } from "./videoUpgradeHistory.js";

/** Adult privacy boundary: keep rows whose type is not an `adult.*` job/event type. */
const hideAdultType = (column: string) =>
  sql<boolean>`substr(${sql.ref(column)}, 1, 6) <> 'adult.'`;
/** Outbox rows carry no ref/correlation column; one whose payload names an adult ref is hidden. */
const hideAdultOutbox = sql<boolean>`(outbox.payload not like '%"adult-%')`;

type SourceKind = "grab" | "job" | "soulseek" | "event" | "outbox";
type ActivityDraft = ActivityItem & {
  correlationId: string | null;
  sourceKind: SourceKind;
  rawGrab?: GrabsTable;
  /** SN098: the person recorded on the row itself; null/undefined falls back to its correlation */
  actorUserId?: string | null;
};

/** OP017: a recorded search trigger + intent as the grab's origin. */
export function grabOrigin(trigger: string, intent: string): "automatic" | "upgrade" | "manual" {
  if (trigger === "interactive") return "manual";
  try {
    const parsed = JSON.parse(intent) as { currentQuality?: unknown };
    if (typeof parsed.currentQuality === "string" && parsed.currentQuality) return "upgrade";
  } catch {
    // an unreadable intent says nothing about an upgrade
  }
  return "automatic";
}

interface PageCursor {
  at: string;
  seen: string[];
}

const ACTIVE_GRABS: GrabsTable["status"][] = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
];
const TERMINAL_GRABS: GrabsTable["status"][] = [
  "imported",
  "failed",
  "reconciliation_required",
  "abandoned",
];
const EMPTY_PROGRESS: ActivityProgress = {
  percent: null,
  downloadedBytes: null,
  totalBytes: null,
  speedBytesPerSecond: null,
  uploadSpeedBytesPerSecond: null,
  etaSeconds: null,
  ratio: null,
  seeding: null,
  trackerState: null,
  labels: [],
  downloadPath: null,
  infoHash: null,
};

const ASSIGNMENT_EVENTS = [
  "library.movie.file-assignment.changed",
  "library.series.file-assignment.changed",
];
const MUSIC_ASSIGNMENT_EVENT = "music.file-assignment.changed";
const MUSIC_ARTIST_QUALITY_EVENT = "music.artist-quality-policy.updated";
const COUNTED_ASSIGNMENT_EVENTS = [...ASSIGNMENT_EVENTS, MUSIC_ASSIGNMENT_EVENT];
const MUSIC_ALBUM_AUDIT_EVENTS = [
  "music.audio-analyzed",
  "music.title-copied",
  "music.title-copy-retired",
  "music.retag.queued",
  "library.renamed",
  "music.album-metadata.updated",
  "music.album-metadata.refreshed",
  "music.quality-policy.updated",
  "music.album.release.changed",
  "music.import.recovered",
  "music.import.continued",
  MUSIC_ASSIGNMENT_EVENT,
];
const MUSIC_AUDIT_EVENTS = [...MUSIC_ALBUM_AUDIT_EVENTS, MUSIC_ARTIST_QUALITY_EVENT];
const HISTORY_AUDIT_EVENTS = [...ASSIGNMENT_EVENTS, ...MUSIC_AUDIT_EVENTS];
// Only assignment counts need payloads, bounded before they cross the database boundary.
const PUBLIC_EVENT_COLUMNS = [
  "id",
  "type",
  "occurred_at",
  "correlation_id",
  "resource_ref",
  "job_id",
  sql<string>`case when type in (${sql.join(COUNTED_ASSIGNMENT_EVENTS)}) and length(payload) <= 128000 then payload else '{}' end`.as(
    "payload"
  ),
] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function historyAuditEvent(row: Pick<EventsTable, "id" | "type" | "resource_ref">): boolean {
  const kind =
    row.type === ASSIGNMENT_EVENTS[0]
      ? "movie"
      : row.type === ASSIGNMENT_EVENTS[1]
        ? "series"
        : row.type === MUSIC_ARTIST_QUALITY_EVENT
          ? "artist"
          : MUSIC_ALBUM_AUDIT_EVENTS.includes(row.type)
            ? "album"
            : null;
  const prefix = `${kind}:`;
  return (
    !!kind &&
    UUID.test(row.id) &&
    !!row.resource_ref?.startsWith(prefix) &&
    UUID.test(row.resource_ref.slice(prefix.length))
  );
}
function assignmentCounts(payload: string): { before: number; after: number } | null {
  if (payload.length > 128_000) return null;
  try {
    const value: unknown = JSON.parse(payload);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const data = value as Record<string, unknown>;
    const valid = (ids: unknown): ids is string[] =>
      Array.isArray(ids) &&
      ids.length <= 500 &&
      ids.every((id) => typeof id === "string" && UUID.test(id)) &&
      new Set(ids).size === ids.length;
    return valid(data.previousTargetIds) && valid(data.targetIds)
      ? { before: data.previousTargetIds.length, after: data.targetIds.length }
      : null;
  } catch {
    return null;
  }
}
// Portable SQL validation keeps malformed audit identities out before cursor limiting.
function uuidPredicate(value: ReturnType<typeof sql<string>>) {
  let remainder = sql<string>`lower(${value})`;
  for (const character of "0123456789abcdef-")
    remainder = sql<string>`replace(${remainder}, ${character}, '')`;
  return sql<boolean>`length(${value}) = 36 and substr(${value}, 9, 1) = '-' and substr(${value}, 14, 1) = '-' and substr(${value}, 19, 1) = '-' and substr(${value}, 24, 1) = '-' and substr(${value}, 15, 1) in ('1','2','3','4','5','6','7','8') and lower(substr(${value}, 20, 1)) in ('8','9','a','b') and length(replace(${value}, '-', '')) = 32 and ${remainder} = ''`;
}

function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): PageCursor | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as PageCursor;
    return typeof value.at === "string" && Array.isArray(value.seen) ? value : null;
  } catch {
    return null;
  }
}

function domainOf(resourceRef: string | null): string {
  const kind = resourceRef?.split(":", 1)[0] || "system";
  if (kind === "album" || kind === "artist") return "music";
  return kind === "book-work" || kind === "book-edition" ? "book" : kind;
}

function domainPrefixes(domain: string): string[] {
  if (domain === "music") return ["music", "album", "artist"];
  return domain === "book" ? ["book", "book-work", "book-edition"] : [domain];
}

function publicText(value: string): string {
  return value
    .replace(/\b(?:https?|magnet):[^\s]+/gi, "[withheld URL]")
    .replace(/\b(?:bearer|basic)\s+[^\s]+/gi, "[withheld authorization]")
    .replace(/\b(api[_-]?key|token|password|secret)=([^\s&]+)/gi, "$1=[withheld]");
}

function entityHref(resourceRef: string): string | null {
  const [kind, id] = resourceRef.split(":", 2);
  if (!id) return null;
  if (kind === "movie") return `/movie/${encodeURIComponent(id)}`;
  if (kind === "series") return `/series/${encodeURIComponent(id)}`;
  if (kind === "audiobook-edition") return `/audiobooks/${encodeURIComponent(id)}`;
  return null;
}

function terminal(phase: ActivityPhase): boolean {
  return phase === "COMPLETED" || phase === "FAILED" || phase === "CANCELLED";
}

/** An Attention item an administrator dismissed stays in History but leaves Attention. */
function notDismissed(prefix: string, idColumn: string) {
  return sql<boolean>`not exists (select 1 from activity_attention_dismissals d where d.activity_id = ${prefix} || ${sql.ref(idColumn)})`;
}

const SUBJOB_COLUMNS = [
  "id", "type", "status", "phase", "attempt", "execution_generation", "started_at", "finished_at",
] as const;
const ACTIVITY_JOB_COLUMNS = [
  "status", "waiting_reason", "phase", "type", "progress_total", "progress_current",
  "cancel_requested", "error", "id", "resource_ref", "started_at", "queued_at",
  "finished_at", "heartbeat_at", "correlation_id", "actor_user_id",
] as const;
type ActivityJob = Pick<JobsTable, (typeof ACTIVITY_JOB_COLUMNS)[number]>;

// Preserve the first match in query order across both keys, including nulls.
function relatedLookup<T extends { correlation_id: string | null; resource_ref: string | null }>(
  rows: readonly T[]
) {
  const correlations = new Map<string | null | undefined, number>();
  const resources = new Map<string | null | undefined, number>();
  for (let i = rows.length - 1; i >= 0; i--) {
    correlations.set(rows[i]!.correlation_id, i);
    resources.set(rows[i]!.resource_ref, i);
  }
  return (item: ActivityDraft) => rows[Math.min(
    correlations.get(item.correlationId) ?? rows.length,
    resources.get(item.entityRef) ?? rows.length
  )];
}

function jobPhase(row: ActivityJob): ActivityPhase {
  if (row.status === "succeeded") return "COMPLETED";
  if (row.status === "failed") return "FAILED";
  if (row.status === "cancelled") return "CANCELLED";
  if (row.waiting_reason) return "BLOCKED";
  if (row.status === "queued") return "QUEUED";
  const hint = `${row.phase ?? ""} ${row.type}`.toLowerCase();
  if (/reconcil/.test(hint)) return "RECONCILING";
  if (/decision|score/.test(hint)) return "DECIDING";
  if (/search|hunt/.test(hint)) return "SEARCHING";
  if (/dispatch|acquire/.test(hint)) return "DISPATCHING";
  if (/download|transfer/.test(hint)) return "DOWNLOADING";
  if (/media.?truth|verify|probe/.test(hint)) return "VERIFYING";
  if (/import/.test(hint)) return "IMPORTING";
  if (/publish|refresh/.test(hint)) return "PUBLISHING";
  if (/subtitle|transcod|extract|unpack|m4b|post/.test(hint)) return "POST_PROCESSING";
  return "QUEUED";
}

function grabPhase(status: GrabsTable["status"]): ActivityPhase {
  switch (status) {
    case "pending":
      return "QUEUED";
    case "dispatching":
      return "DISPATCHING";
    case "dispatch_unknown":
    case "reconciliation_required":
      return "RECONCILING";
    case "sent":
    case "downloading":
      return "DOWNLOADING";
    case "completed":
      return "DOWNLOADED";
    case "imported":
      return "COMPLETED";
    case "failed":
      return "FAILED";
    case "abandoned":
      return "CANCELLED";
  }
}

function soulseekPhase(state: string): ActivityPhase {
  switch (state) {
    case "queued":
      return "QUEUED";
    case "downloading":
      return "DOWNLOADING";
    case "completed":
      return "DOWNLOADED";
    case "imported":
      return "COMPLETED";
    case "failed":
      return "FAILED";
    case "needs_review":
      return "BLOCKED";
    default:
      return "BLOCKED";
  }
}

function explainFailure(reason: string | null, phase: ActivityPhase) {
  if (!reason && phase !== "BLOCKED") return null;
  const text = publicText(reason ?? "waiting for a required resource");
  if (/dispatch_unknown|unprovable_absence|reconciliation/i.test(text)) {
    return {
      code: "RECONCILIATION_REQUIRED",
      whatHappened: "Download outcome is ambiguous.",
      why: "The client may have accepted the release, but Mediarr cannot prove the external result.",
      mediarrAction: "Mediarr stopped automatic retry and is reconciling with the download client.",
      userActionRequired: true,
    };
  }
  if (/stalled/i.test(text)) {
    return {
      code: "DOWNLOAD_STALLED",
      whatHappened: "The download stopped making progress.",
      why: "The configured consecutive no-progress threshold was reached.",
      mediarrAction:
        "Mediarr failed the activity closed and preserved the client payload for inspection.",
      userActionRequired: true,
    };
  }
  if (/client_reported_failure|client error|client_job_missing/i.test(text)) {
    return {
      code: "DOWNLOAD_CLIENT_ERROR",
      whatHappened: "The download client reported a failure or no longer has the job.",
      why: text,
      mediarrAction:
        "Mediarr stopped the acquisition and preserved the client-side evidence for inspection.",
      userActionRequired: true,
    };
  }
  if (isPermissionError(text)) {
    const permission = permissionDetail(text);
    return {
      code: "PATH_PERMISSION_DENIED",
      whatHappened: "Mediarr was not allowed to read or write a path.",
      why: text,
      mediarrAction: "Mediarr stopped before changing anything; fix the rights and retry the import.",
      userActionRequired: true,
      ...(permission ? { permission } : {}),
    };
  }
  if (/source.*changed|identity.*changed/i.test(text)) {
    return {
      code: "SOURCE_CHANGED",
      whatHappened: "Import was refused because the source file changed after planning.",
      why: "The journal fence no longer matches the planned source identity.",
      mediarrAction: "Mediarr performed no file operation and requires a fresh plan.",
      userActionRequired: true,
    };
  }
  if (/unpack_|archive unpack|unsafe_archive|archive_budget|extractor_unavailable/i.test(text)) {
    const operational = /extractor_unavailable|insufficient_staging|extraction_failed/i.test(text);
    return {
      code: operational ? "UNPACK_RECONCILIATION_REQUIRED" : "UNSAFE_ARCHIVE",
      whatHappened: operational
        ? "The downloaded archive could not be prepared for import."
        : "The downloaded archive failed the unpack safety gate.",
      why: text,
      mediarrAction: operational
        ? "Mediarr kept the original payload and stopped before import so the environment can be repaired safely."
        : "Mediarr rejected the exact release, removed partial staging output and preserved the original payload as evidence.",
      userActionRequired: true,
    };
  }
  if (/representation.*(missing|unresolved|no longer)|target.*missing/i.test(text)) {
    return {
      code: "REPRESENTATION_MISSING",
      whatHappened: "The target representation no longer exists.",
      why: "The durable representation identity could not be resolved at execution time.",
      mediarrAction: "Mediarr failed closed without importing to a guessed target.",
      userActionRequired: true,
    };
  }
  if (/media.?truth|invalid media|validation/i.test(text)) {
    return {
      code: "MEDIA_TRUTH_FAILED",
      whatHappened: "Download completed but Media Truth validation failed.",
      why: text,
      mediarrAction: "Mediarr refused publication and retained the evidence for inspection.",
      userActionRequired: true,
    };
  }
  if (/import[_ ]failure|import failed|no media files|no files matched/i.test(text)) {
    return {
      code: "IMPORT_FAILED",
      whatHappened: "The download could not be imported.",
      why: text,
      mediarrAction: "Mediarr stopped before publication and retained the journal evidence.",
      userActionRequired: true,
    };
  }
  return {
    code: phase === "BLOCKED" ? "BLOCKED" : "OPERATION_FAILED",
    whatHappened: phase === "BLOCKED" ? "The activity is waiting." : "The operation failed.",
    why: text,
    mediarrAction: "Mediarr stopped the unsafe continuation and preserved the operational record.",
    userActionRequired: phase === "FAILED" || phase === "BLOCKED",
  };
}

function progressFromJob(row: ActivityJob): ActivityProgress {
  const total = row.progress_total;
  const current = row.progress_current;
  return {
    ...EMPTY_PROGRESS,
    percent:
      current != null && total != null && total > 0
        ? Math.min(100, Math.max(0, (current / total) * 100))
        : null,
  };
}

function baseActions(input: {
  resourceRef: string | null;
  resolvedEntityHref?: string;
  jobId?: string | null;
  decisionId?: string | null;
  attentionId?: string | null;
  cancellation: ActivityItem["cancellation"];
  observe: boolean;
}) {
  const actions: ActivityItem["actions"] = [];
  if (input.resourceRef) {
    const href = input.resolvedEntityHref ?? entityHref(input.resourceRef);
    if (href)
      actions.push({
        kind: "OPEN_ENTITY",
        label: "Open entity",
        enabled: true,
        disabledReason: null,
        href,
        command: null,
      });
    actions.push({
      kind: "OPEN_SEARCH",
      label: "Open interactive search",
      enabled: true,
      disabledReason: null,
      href: `/explorer?resourceRef=${encodeURIComponent(input.resourceRef)}`,
      command: null,
    });
  }
  if (input.decisionId)
    actions.push({
      kind: "INSPECT_DECISION",
      label: "Inspect decision",
      enabled: true,
      disabledReason: null,
      href: input.resourceRef
        ? `/explorer?resourceRef=${encodeURIComponent(input.resourceRef)}&decision=${encodeURIComponent(input.decisionId)}`
        : null,
      command: null,
    });
  if (input.attentionId)
    actions.push({
      kind: "OPEN_ATTENTION",
      label: "Open Attention item",
      enabled: true,
      disabledReason: null,
      // The Operations page scrolls to and highlights `#attention-<id>` (it reads no query parameter).
      href: `/operations#attention-${encodeURIComponent(input.attentionId)}`,
      command: null,
    });
  if (
    input.jobId &&
    (input.cancellation === "CANCEL_SUPPORTED" || input.cancellation === "CANCEL_REQUESTED")
  ) {
    const requested = input.cancellation === "CANCEL_REQUESTED";
    actions.push({
      kind: "CANCEL",
      label: requested ? "Cancel requested" : "Cancel",
      enabled: !requested && !input.observe,
      disabledReason: requested
        ? "Cancellation is already requested"
        : input.observe
          ? "SHADOW_OBSERVE denies effectful controls"
          : null,
      href: null,
      command: `/jobs/${input.jobId}/cancel`,
    });
  }
  return actions;
}

type BookContext = Map<string, { title: string; href: string }>;

export class ActivityProjection {
  constructor(
    private readonly db: Db,
    private readonly runtime: Runtime
  ) {}

  /**
   * `scope.adult` false (the fail-closed default) omits adult-ref rows, `adult.*` jobs/events and
   * every row of a private correlation (ADULT_DOMAIN_PLAN).
   */
  async list(
    bucket: "ACTIVE" | "HISTORY" | "ATTENTION",
    query: ActivityListQuery,
    /** `actors`: who did it (SN098) is shown to administrators only; others get no `actor` */
    scope: { adult: boolean; actors?: boolean } = { adult: false }
  ): Promise<ActivityListResponse> {
    const observe = (await this.runtime.mode.observeStatus()).observe;
    const hide = !scope.adult;
    const cursor = decodeCursor(query.cursor);
    const fetchLimit = Math.min(401, query.limit * 4 + 1);
    const { grabs, jobs, soulseek, eventActivities, outbox, filtered, bookContext } = await this.#gather(
      bucket,
      query,
      cursor,
      fetchLimit,
      observe,
      hide
    );
    const direction = query.order === "asc" ? 1 : -1;
    filtered.sort(
      (a, b) => direction * (a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))
    );
    const selected = filtered.slice(0, query.limit);
    await this.#enrich(selected, bucket === "ACTIVE", bookContext);
    if (scope.actors) await this.#resolveActors(selected);
    await this.#resolveOrigins(selected);
    await this.#resolveReplacementHistory(selected, scope.adult);
    const hasMore =
      filtered.length > query.limit ||
      grabs.length === fetchLimit ||
      jobs.length === fetchLimit ||
      soulseek.length === fetchLimit ||
      eventActivities.length === fetchLimit ||
      outbox.length === fetchLimit;
    const all = [grabs, jobs, soulseek, eventActivities, outbox]
      .flat()
      .sort(
        (a, b) => direction * (a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))
      );
    const boundary = selected.at(-1)?.updatedAt ?? all.at(-1)?.updatedAt;
    const previouslySeen = cursor && cursor.at === boundary ? cursor.seen : [];
    const boundaryIds = boundary
      ? (selected.length ? selected : all)
          .filter((item) => item.updatedAt === boundary)
          .map((item) => item.id)
      : [];
    const seen = [...new Set([...previouslySeen, ...boundaryIds])];
    return {
      items: selected.map(this.#public),
      page: {
        cursor: hasMore && boundary ? encodeCursor({ at: boundary, seen }) : null,
        hasMore,
        limit: query.limit,
      },
    };
  }

  /**
   * Dismiss a finished failure from Attention. Only an item the caller can see, that is in
   * Attention now and is finished (failed, cancelled or completed) can be dismissed; one that still
   * needs an action (reconciliation, review, a waiting job) stays. Idempotent.
   */
  async dismiss(
    id: string,
    scope: { adult: boolean },
    actor: string
  ): Promise<"dismissed" | "not_found" | "not_dismissable"> {
    const item = await this.detail(id, scope);
    if (!item) return "not_found";
    if (item.item.bucket !== "ATTENTION" || !terminal(item.item.phase)) return "not_dismissable";
    await this.db
      .insertInto("activity_attention_dismissals")
      .values({ activity_id: item.item.id, dismissed_at: new Date().toISOString(), dismissed_by: actor })
      .onConflict((conflict) => conflict.column("activity_id").doNothing())
      .execute();
    return "dismissed";
  }

  /**
   * OP012 / OP014 — how many logical activities a bucket holds under the same filters and privacy
   * scope as its list, counted from the same five sources with the same de-duplication, without the
   * per-item enrichment. Bounded: beyond `cap` the answer is "more than cap", never a guess.
   */
  async count(
    bucket: "ACTIVE" | "HISTORY" | "ATTENTION",
    query: ActivityListQuery,
    scope: { adult: boolean },
    cap = 500
  ): Promise<{ count: number; more: boolean }> {
    const observe = (await this.runtime.mode.observeStatus()).observe;
    const fetchLimit = cap + 1;
    const { grabs, jobs, soulseek, eventActivities, outbox, filtered } = await this.#gather(
      bucket,
      query,
      null,
      fetchLimit,
      observe,
      !scope.adult
    );
    const truncated = [grabs, jobs, soulseek, eventActivities, outbox].some(
      (rows) => rows.length === fetchLimit
    );
    return { count: Math.min(filtered.length, cap), more: filtered.length > cap || truncated };
  }

  async #gather(
    bucket: "ACTIVE" | "HISTORY" | "ATTENTION",
    query: ActivityListQuery,
    cursor: PageCursor | null,
    fetchLimit: number,
    observe: boolean,
    hide: boolean
  ) {
    const [grabs, jobs, soulseek, eventActivities, outbox] = await Promise.all([
      this.#grabs(bucket, query, cursor, fetchLimit, observe, hide),
      this.#jobs(bucket, query, cursor, fetchLimit, observe, hide),
      this.#soulseek(bucket, query, cursor, fetchLimit, observe, hide),
      this.#eventActivities(bucket, query, cursor, fetchLimit, observe, hide),
      this.#outbox(bucket, query, cursor, fetchLimit, observe, hide),
    ]);

    const grabCorrelations = new Set(grabs.map((item) => item.correlationId).filter(Boolean));
    const soulseekCorrelations = new Set(
      soulseek.map((item) => item.correlationId).filter(Boolean)
    );
    const jobCorrelations = new Set(jobs.map((item) => item.correlationId).filter(Boolean));
    const logical = [
      ...grabs,
      ...soulseek,
      ...jobs.filter(
        (item) =>
          !grabCorrelations.has(item.correlationId) && !soulseekCorrelations.has(item.correlationId)
      ),
      ...eventActivities.filter(
        (item) =>
          HISTORY_AUDIT_EVENTS.includes(item.type) ||
          (!grabCorrelations.has(item.correlationId) &&
            !soulseekCorrelations.has(item.correlationId) &&
            !jobCorrelations.has(item.correlationId))
      ),
      ...outbox,
    ];
    const bookContext = query.text
      ? await this.#bookEntityContext(
          logical.map((item) => item.entityRef).filter((ref): ref is string => Boolean(ref))
        )
      : undefined;
    const filtered = logical.filter((item) =>
      this.#matches(item, query, bookContext?.get(item.entityRef ?? "")?.title)
    );
    return { grabs, jobs, soulseek, eventActivities, outbox, filtered, bookContext };
  }

  async detail(
    id: string,
    scope: { adult: boolean; actors?: boolean } = { adult: false }
  ): Promise<ActivityDetail | null> {
    const [kind, rawId] = id.split(":", 2) as [SourceKind, string];
    if (kind === "event" && id !== `event:${rawId}`) return null;
    const observe = (await this.runtime.mode.observeStatus()).observe;
    const hide = !scope.adult;
    let draft: ActivityDraft | undefined;
    if (kind === "grab") draft = (await this.#grabById(rawId, observe, hide)) ?? undefined;
    if (kind === "job") draft = (await this.#jobById(rawId, observe, hide)) ?? undefined;
    if (kind === "soulseek") draft = (await this.#soulseekById(rawId, observe, hide)) ?? undefined;
    if (kind === "event") draft = (await this.#eventById(rawId, observe, hide)) ?? undefined;
    if (kind === "outbox") draft = (await this.#outboxById(rawId, observe, hide)) ?? undefined;
    if (!draft) return null;
    await this.#enrich([draft], !terminal(draft.phase));
    if (scope.actors) await this.#resolveActors([draft]);
    await this.#resolveOrigins([draft]);
    await this.#resolveReplacementHistory([draft], scope.adult);
    if (HISTORY_AUDIT_EVENTS.includes(draft.type))
      return {
        item: this.#public(draft),
        selectedRelease: null,
        score: null,
        transitions: [
          {
            phase: "COMPLETED",
            state: draft.state,
            occurredAt: draft.updatedAt,
            explanation: draft.representation,
          },
        ],
        subjobs: [],
        mediaTruth: null,
        journal: null,
        recovery: null,
      };

    const correlations = draft.correlationId ? [draft.correlationId] : [];
    const jobs = correlations.length
      ? await this.db
          .selectFrom("jobs")
          .select(SUBJOB_COLUMNS)
          .where("correlation_id", "in", correlations)
          .orderBy("queued_at")
          .limit(100)
          .execute()
      : draft.jobRef
        ? await this.db.selectFrom("jobs").select(SUBJOB_COLUMNS).where("id", "=", draft.jobRef).execute()
        : [];
    const events = await this.#eventsFor(draft, 200);
    const importId = draft.importRef;
    const plan = importId
      ? await this.db
          .selectFrom("import_plans")
          .select(["id", "status", "op_count", "error"])
          .where("id", "=", importId)
          .executeTakeFirst()
      : null;
    const ops = importId
      ? await this.db
          .selectFrom("file_operations")
          .select("state")
          .where("plan_id", "=", importId)
          .orderBy("step_index")
          .limit(1000)
          .execute()
      : [];
    const decision = draft.decisionRef
      ? await this.db
          .selectFrom("decision_snapshots")
          .select(["winner_title", "candidates"])
          .where("id", "=", draft.decisionRef)
          .executeTakeFirst()
      : null;
    const winnerScore = decision
      ? this.#winnerScore(decision.candidates, decision.winner_title)
      : null;
    const mediaEvent = events.find(
      (event) =>
        /media.?truth|validat/i.test(event.type) || /media.?truth|validat/i.test(event.payload)
    );
    return {
      item: this.#public(draft),
      selectedRelease: draft.rawGrab?.release_title ?? decision?.winner_title ?? null,
      score: winnerScore,
      transitions: events.map((event) => ({
        phase: this.#eventPhase(event.type, draft.phase),
        state: event.type,
        occurredAt: event.occurred_at,
        explanation: this.#safeEventExplanation(event.payload),
      })),
      subjobs: jobs.map((job) => ({
        id: job.id,
        type: job.type,
        status: job.status,
        phase: job.phase,
        attempt: job.attempt,
        executionGeneration: job.execution_generation,
        startedAt: job.started_at,
        finishedAt: job.finished_at,
      })),
      mediaTruth: mediaEvent
        ? {
            status: /fail|invalid|blocked/i.test(`${mediaEvent.type} ${mediaEvent.payload}`)
              ? "FAILED"
              : "VERIFIED",
            explanation: this.#safeEventExplanation(mediaEvent.payload),
          }
        : null,
      journal: plan
        ? {
            planId: plan.id,
            status: plan.status,
            operationCount: plan.op_count,
            completedOperations: ops.filter((op) => op.state === "done").length,
            failedOperations: ops.filter(
              (op) => op.state === "failed" || op.state === "needs_review"
            ).length,
            result: plan.error
              ? (explainFailure(plan.error, "FAILED")?.whatHappened ?? "Import failed")
              : null,
          }
        : null,
      recovery:
        draft.phase === "RECONCILING" || draft.error?.code === "DOWNLOAD_STALLED"
          ? {
              state: draft.error?.code ?? "RECONCILING",
              explanation:
                draft.error?.mediarrAction ?? "Mediarr is reconciling authoritative state.",
            }
          : null,
    };
  }

  async #grabs(
    bucket: string,
    query: ActivityListQuery,
    cursor: PageCursor | null,
    limit: number,
    observe: boolean,
    hide: boolean
  ): Promise<ActivityDraft[]> {
    const statuses =
      bucket === "ACTIVE"
        ? ACTIVE_GRABS
        : bucket === "ATTENTION"
          ? (["failed", "reconciliation_required"] as GrabsTable["status"][])
          : TERMINAL_GRABS;
    let q = this.db
      .selectFrom("grabs as g")
      .leftJoin("download_clients as dc", "dc.id", "g.download_client_id")
      .leftJoin("indexers as ix", "ix.id", "g.indexer_id")
      .selectAll("g")
      .select(["dc.name as client_name", "dc.kind as client_kind", "ix.name as indexer_name"])
      .where("g.status", "in", statuses);
    if (bucket === "ATTENTION")
      q = q.where(notDismissed("grab:", "g.id")).where(
        // A failed grab is settled once a later grab of the same item (and version) imported.
        sql<boolean>`not (g.status = 'failed' and exists (select 1 from grabs later
          where later.resource_ref = g.resource_ref
            and coalesce(later.representation_slot_key, '') = coalesce(g.representation_slot_key, '')
            and later.status = 'imported'
            and later.grabbed_at > g.grabbed_at))`
      );
    if (hide)
      q = q.where(hideAdultRef("g.resource_ref")).where(hidePrivateCorrelation("g.correlation_id"));
    const grabUpdated = sql<string>`coalesce(g.last_progress_at, g.completed_at, g.grabbed_at)`;
    if (cursor) {
      q = q.where(grabUpdated, query.order === "asc" ? ">=" : "<=", cursor.at);
      const seen = cursor.seen.filter((id) => id.startsWith("grab:")).map((id) => id.slice(5));
      if (seen.length) q = q.where("g.id", "not in", seen);
    }
    if (query.domain)
      q = q.where((eb) =>
        eb.or(
          domainPrefixes(query.domain!).map((prefix) => eb("g.resource_ref", "like", `${prefix}:%`))
        )
      );
    if (query.entity) q = q.where("g.resource_ref", "=", query.entity);
    if (query.representation) q = q.where("g.representation_slot_key", "=", query.representation);
    if (query.client)
      q = q.where((eb) => eb("dc.id", "=", query.client!).or("dc.name", "=", query.client!));
    if (query.source)
      q = q.where((eb) => eb("ix.id", "=", query.source!).or("ix.name", "=", query.source!));
    if (query.from) q = q.where("g.grabbed_at", ">=", query.from);
    if (query.to) q = q.where("g.grabbed_at", "<=", query.to);
    const rows = await q
      .orderBy(grabUpdated, query.order)
      .orderBy("g.id", query.order)
      .limit(limit)
      .execute();
    return rows.map((row) => this.#mapGrab(row, observe));
  }

  async #jobs(
    bucket: string,
    query: ActivityListQuery,
    cursor: PageCursor | null,
    limit: number,
    observe: boolean,
    hide: boolean
  ): Promise<ActivityDraft[]> {
    let q = this.db.selectFrom("jobs").select(ACTIVITY_JOB_COLUMNS);
    if (hide)
      q = q
        .where(hideAdultRef("jobs.resource_ref"))
        .where(hideAdultType("jobs.type"))
        .where(hidePrivateCorrelation("jobs.correlation_id"));
    if (bucket === "ACTIVE") q = q.where("status", "in", ["queued", "running"]);
    else if (bucket === "ATTENTION")
      q = q
        .where((eb) =>
          eb("status", "=", "failed").or(
            eb("status", "in", ["queued", "running"]).and("waiting_reason", "is not", null)
          )
        )
        .where(notDismissed("job:", "jobs.id"));
    else q = q.where("status", "in", ["succeeded", "failed", "cancelled"]);
    const jobUpdated = sql<string>`coalesce(finished_at, heartbeat_at, started_at, queued_at)`;
    if (cursor) {
      q = q.where(jobUpdated, query.order === "asc" ? ">=" : "<=", cursor.at);
      const seen = cursor.seen.filter((id) => id.startsWith("job:")).map((id) => id.slice(4));
      if (seen.length) q = q.where("id", "not in", seen);
    }
    if (query.domain)
      q = q.where((eb) =>
        eb.or(
          domainPrefixes(query.domain!).map((prefix) => eb("resource_ref", "like", `${prefix}:%`))
        )
      );
    if (query.entity) q = q.where("resource_ref", "=", query.entity);
    if (query.from) q = q.where("queued_at", ">=", query.from);
    if (query.to) q = q.where("queued_at", "<=", query.to);
    const rows = await q
      .orderBy(jobUpdated, query.order)
      .orderBy("id", query.order)
      .limit(limit)
      .execute();
    return rows.map((row) => this.#mapJob(row, observe));
  }

  async #soulseek(
    bucket: string,
    query: ActivityListQuery,
    cursor: PageCursor | null,
    limit: number,
    observe: boolean,
    hide: boolean
  ): Promise<ActivityDraft[]> {
    let q = this.db.selectFrom("soulseek_transfers").selectAll();
    if (hide)
      q = q
        .where(hideAdultRef("soulseek_transfers.resource_ref"))
        .where(hidePrivateCorrelation("soulseek_transfers.correlation_id"));
    if (bucket === "ACTIVE") q = q.where("state", "in", ["queued", "downloading", "completed"]);
    else if (bucket === "ATTENTION")
      q = q.where("state", "in", ["failed", "needs_review"]).where(notDismissed("soulseek:", "soulseek_transfers.id"));
    else q = q.where("state", "in", ["imported", "failed"]);
    if (cursor) {
      q = q.where("updated_at", query.order === "asc" ? ">=" : "<=", cursor.at);
      const seen = cursor.seen.filter((id) => id.startsWith("soulseek:")).map((id) => id.slice(9));
      if (seen.length) q = q.where("id", "not in", seen);
    }
    if (query.domain && query.domain !== "music") return [];
    if (query.entity) q = q.where("resource_ref", "=", query.entity);
    if (query.from) q = q.where("created_at", ">=", query.from);
    if (query.to) q = q.where("created_at", "<=", query.to);
    const rows = await q.orderBy("updated_at", query.order).orderBy("id", query.order).limit(limit).execute();
    return rows.map((row) => this.#mapSoulseek(row, observe));
  }

  async #eventActivities(
    bucket: string,
    query: ActivityListQuery,
    cursor: PageCursor | null,
    limit: number,
    observe: boolean,
    hide: boolean
  ): Promise<ActivityDraft[]> {
    const history = bucket === "HISTORY";
    let q = this.db
      .selectFrom("events")
      .select(PUBLIC_EVENT_COLUMNS)
      .where("type", "in", history ? HISTORY_AUDIT_EVENTS : ["search.interactive_started"]);
    if (bucket === "ATTENTION") q = q.where(notDismissed("event:", "events.id"));
    if (hide)
      q = q
        .where(hideAdultRef("events.resource_ref"))
        .where(hideAdultType("events.type"))
        .where(hidePrivateCorrelation("events.correlation_id"));
    if (history)
      q = q.where(uuidPredicate(sql<string>`id`)).where(sql<boolean>`(
      (type = ${ASSIGNMENT_EVENTS[0]} and substr(resource_ref, 1, 6) = 'movie:' and ${uuidPredicate(sql<string>`substr(resource_ref, 7)`)}) or
      (type = ${ASSIGNMENT_EVENTS[1]} and substr(resource_ref, 1, 7) = 'series:' and ${uuidPredicate(sql<string>`substr(resource_ref, 8)`)}) or
      (type in (${sql.join(MUSIC_ALBUM_AUDIT_EVENTS)}) and substr(resource_ref, 1, 6) = 'album:' and ${uuidPredicate(sql<string>`substr(resource_ref, 7)`)}) or
      (type = ${MUSIC_ARTIST_QUALITY_EVENT} and substr(resource_ref, 1, 7) = 'artist:' and ${uuidPredicate(sql<string>`substr(resource_ref, 8)`)})
    )`);
    if (cursor) {
      q = q.where("occurred_at", query.order === "asc" ? ">=" : "<=", cursor.at);
      const seen = cursor.seen.filter((id) => id.startsWith("event:")).map((id) => id.slice(6));
      if (seen.length) q = q.where("id", "not in", seen);
    }
    if (query.domain)
      q = q.where((eb) =>
        eb.or(
          domainPrefixes(query.domain!).map((prefix) => eb("resource_ref", "like", `${prefix}:%`))
        )
      );
    if (query.entity) q = q.where("resource_ref", "=", query.entity);
    if (query.from) q = q.where("occurred_at", ">=", query.from);
    if (query.to) q = q.where("occurred_at", "<=", query.to);
    const starts = await q
      .orderBy("occurred_at", query.order)
      .orderBy("id", query.order)
      .limit(limit)
      .execute();
    if (history) {
      const items = starts.map((row) => this.#mapHistoryAuditEvent(row));
      const titles = await this.#entityTitles(
        items.flatMap((item) => (item.entityRef ? [item.entityRef] : []))
      );
      for (const item of items) item.entityTitle = titles.get(item.entityRef!) ?? item.entityTitle;
      return items;
    }
    const correlations = starts
      .map((row) => row.correlation_id)
      .filter((value): value is string => Boolean(value));
    const terminal = correlations.length
      ? await this.db
          .selectFrom("events")
          .select("correlation_id")
          .where("correlation_id", "in", correlations)
          .where("type", "in", ["search.interactive_evaluated", "search.interactive_failed"])
          .execute()
      : [];
    const done = new Set(terminal.map((row) => row.correlation_id));
    const staleBefore = Date.now() - 30 * 60_000;
    return starts
      .filter((row) => !done.has(row.correlation_id))
      .filter((row) =>
        bucket === "ATTENTION"
          ? new Date(row.occurred_at).getTime() < staleBefore
          : new Date(row.occurred_at).getTime() >= staleBefore
      )
      .map((row) => this.#mapSearchEvent(row, observe, bucket === "ATTENTION"));
  }

  async #outbox(
    bucket: string,
    query: ActivityListQuery,
    cursor: PageCursor | null,
    limit: number,
    observe: boolean,
    hide: boolean
  ): Promise<ActivityDraft[]> {
    if (query.entity || (query.domain && query.domain !== "system")) return [];
    let q = this.db.selectFrom("outbox").selectAll();
    if (hide) q = q.where(hideAdultOutbox);
    if (bucket === "ACTIVE") q = q.where("status", "in", ["pending", "delivering"]);
    else if (bucket === "ATTENTION") q = q.where("status", "=", "dead").where(notDismissed("outbox:", "outbox.id"));
    else q = q.where("status", "in", ["delivered", "dead"]);
    if (cursor) {
      q = q.where("created_at", query.order === "asc" ? ">=" : "<=", cursor.at);
      const seen = cursor.seen.filter((id) => id.startsWith("outbox:")).map((id) => id.slice(7));
      if (seen.length) q = q.where("id", "not in", seen);
    }
    if (query.source) q = q.where("kind", "=", query.source);
    if (query.from) q = q.where("created_at", ">=", query.from);
    if (query.to) q = q.where("created_at", "<=", query.to);
    const rows = await q
      .orderBy("created_at", query.order)
      .orderBy("id", query.order)
      .limit(limit)
      .execute();
    return rows.map((row) => this.#mapOutbox(row, observe));
  }

  async #grabById(id: string, observe: boolean, hide: boolean): Promise<ActivityDraft | null> {
    const row = await this.db
      .selectFrom("grabs as g")
      .leftJoin("download_clients as dc", "dc.id", "g.download_client_id")
      .leftJoin("indexers as ix", "ix.id", "g.indexer_id")
      .selectAll("g")
      .select(["dc.name as client_name", "dc.kind as client_kind", "ix.name as indexer_name"])
      .where("g.id", "=", id)
      .$if(hide, (q) =>
        q.where(hideAdultRef("g.resource_ref")).where(hidePrivateCorrelation("g.correlation_id"))
      )
      .executeTakeFirst();
    return row ? this.#mapGrab(row, observe) : null;
  }

  async #jobById(id: string, observe: boolean, hide: boolean): Promise<ActivityDraft | null> {
    const row = await this.db
      .selectFrom("jobs")
      .select(ACTIVITY_JOB_COLUMNS)
      .where("id", "=", id)
      .$if(hide, (q) =>
        q
          .where(hideAdultRef("jobs.resource_ref"))
          .where(hideAdultType("jobs.type"))
          .where(hidePrivateCorrelation("jobs.correlation_id"))
      )
      .executeTakeFirst();
    return row ? this.#mapJob(row, observe) : null;
  }

  async #soulseekById(id: string, observe: boolean, hide: boolean): Promise<ActivityDraft | null> {
    const row = await this.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .$if(hide, (q) =>
        q
          .where(hideAdultRef("soulseek_transfers.resource_ref"))
          .where(hidePrivateCorrelation("soulseek_transfers.correlation_id"))
      )
      .executeTakeFirst();
    return row ? this.#mapSoulseek(row, observe) : null;
  }

  async #eventById(id: string, observe: boolean, hide: boolean): Promise<ActivityDraft | null> {
    const row = await this.db
      .selectFrom("events")
      .select(PUBLIC_EVENT_COLUMNS)
      .where("id", "=", id)
      .where("type", "in", ["search.interactive_started", ...HISTORY_AUDIT_EVENTS])
      .$if(hide, (q) =>
        q
          .where(hideAdultRef("events.resource_ref"))
          .where(hideAdultType("events.type"))
          .where(hidePrivateCorrelation("events.correlation_id"))
      )
      .executeTakeFirst();
    if (row && HISTORY_AUDIT_EVENTS.includes(row.type))
      return historyAuditEvent(row) ? this.#mapHistoryAuditEvent(row) : null;
    return row
      ? this.#mapSearchEvent(
          row,
          observe,
          Date.now() - new Date(row.occurred_at).getTime() > 30 * 60_000
        )
      : null;
  }

  async #outboxById(id: string, observe: boolean, hide: boolean): Promise<ActivityDraft | null> {
    const row = await this.db
      .selectFrom("outbox")
      .selectAll()
      .where("id", "=", id)
      .$if(hide, (q) => q.where(hideAdultOutbox))
      .executeTakeFirst();
    return row ? this.#mapOutbox(row, observe) : null;
  }

  #mapGrab(
    row: GrabsTable & {
      client_name: string | null;
      client_kind: string | null;
      indexer_name: string | null;
    },
    observe: boolean
  ): ActivityDraft {
    const phase = grabPhase(row.status);
    const bucket = ACTIVE_GRABS.includes(row.status)
      ? "ACTIVE"
      : row.status === "failed" || row.status === "reconciliation_required"
        ? "ATTENTION"
        : "HISTORY";
    const cancellation =
      terminal(phase) || phase === "RECONCILING" || phase === "DOWNLOADED"
        ? "ALREADY_TERMINAL"
        : "NOT_CANCELLABLE";
    const progress = {
      ...EMPTY_PROGRESS,
      percent:
        row.last_progress == null ? null : Math.min(100, Math.max(0, row.last_progress * 100)),
    };
    const item: ActivityDraft = {
      id: `grab:${row.id}`,
      type: "acquisition",
      bucket,
      domain: domainOf(row.resource_ref),
      entityRef: row.resource_ref,
      entityTitle: row.release_title,
      canonicalIdentity: row.resource_ref,
      representation: row.representation_slot_key ?? row.representation_slot,
      phase,
      state: row.status,
      progress,
      source: row.indexer_name,
      client:
        row.download_client_id && row.client_name && row.client_kind
          ? { id: row.download_client_id, name: row.client_name, kind: row.client_kind }
          : null,
      jobRef: null,
      grabRef: row.id,
      importRef: row.import_plan_id,
      decisionRef: null,
      attentionRef: null,
      startedAt: row.grabbed_at,
      updatedAt: row.last_progress_at ?? row.completed_at ?? row.grabbed_at,
      completedAt: row.completed_at,
      error: explainFailure(row.failure_reason, phase),
      attention: bucket === "ATTENTION",
      provenance: [
        "grabs",
        ...(row.indexer_id ? ["indexers"] : []),
        ...(row.download_client_id ? ["download_clients"] : []),
      ],
      lastEvent: null,
      cancellation,
      actions: [],
      correlationId: row.correlation_id,
      sourceKind: "grab",
      rawGrab: row,
      actorUserId: (row as { actor_user_id?: string | null }).actor_user_id ?? null,
    };
    item.actions = baseActions({ resourceRef: row.resource_ref, cancellation, observe });
    return item;
  }

  #mapJob(row: ActivityJob, observe: boolean): ActivityDraft {
    const phase = jobPhase(row);
    const active = row.status === "queued" || row.status === "running";
    const cancellation: ActivityItem["cancellation"] = !active
      ? "ALREADY_TERMINAL"
      : row.cancel_requested
        ? "CANCEL_REQUESTED"
        : "CANCEL_SUPPORTED";
    const message = row.error ? this.#safeJobError(row.error) : row.waiting_reason;
    const item: ActivityDraft = {
      id: `job:${row.id}`,
      type: row.type,
      bucket: active
        ? "ACTIVE"
        : row.status === "failed" || row.waiting_reason
          ? "ATTENTION"
          : "HISTORY",
      domain: domainOf(row.resource_ref),
      entityRef: row.resource_ref,
      entityTitle: row.resource_ref ?? row.type,
      canonicalIdentity: row.resource_ref,
      representation: null,
      phase,
      state: row.status,
      progress: progressFromJob(row),
      source: null,
      client: null,
      jobRef: row.id,
      grabRef: null,
      importRef: null,
      decisionRef: null,
      attentionRef: null,
      startedAt: row.started_at ?? row.queued_at,
      updatedAt: row.finished_at ?? row.heartbeat_at ?? row.started_at ?? row.queued_at,
      completedAt: row.finished_at,
      error: explainFailure(message, phase),
      attention: row.status === "failed" || Boolean(row.waiting_reason),
      provenance: ["jobs"],
      lastEvent: null,
      cancellation,
      actions: [],
      correlationId: row.correlation_id,
      sourceKind: "job",
      actorUserId: (row as { actor_user_id?: string | null }).actor_user_id ?? null,
    };
    item.actions = baseActions({
      resourceRef: row.resource_ref,
      jobId: row.id,
      cancellation,
      observe,
    });
    return item;
  }

  #mapSoulseek(row: SoulseekTransfersTable, observe: boolean): ActivityDraft {
    const phase = soulseekPhase(row.state);
    const needsReview = row.state === "needs_review";
    const bucket = row.state === "failed" || needsReview ? "ATTENTION" : terminal(phase) ? "HISTORY" : "ACTIVE";
    const item: ActivityDraft = {
      id: `soulseek:${row.id}`,
      type: "soulseek-acquisition",
      bucket,
      domain: "music",
      entityRef: row.resource_ref,
      entityTitle: row.resource_ref,
      canonicalIdentity: row.album_identity_id,
      representation: "audio",
      phase,
      state: row.state,
      progress: EMPTY_PROGRESS,
      source: "slskd",
      client: { id: "slskd", name: "Soulseek", kind: "slskd" },
      jobRef: null,
      grabRef: null,
      importRef: null,
      decisionRef: row.snapshot_id,
      attentionRef: null,
      startedAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: terminal(phase) ? row.updated_at : null,
      error: needsReview ? {
        code: "IMPORT_REVIEW_REQUIRED",
        whatHappened: "Music acquisition requires review before it can continue.",
        why: publicText(row.error ?? "Music acquisition requires operator review."),
        mediarrAction: "Mediarr retained the transfer and available download or import evidence for inspection.",
        userActionRequired: true,
      } : explainFailure(row.error, phase),
      attention: bucket === "ATTENTION",
      provenance: ["soulseek_transfers", "soulseek_candidate_snapshots"],
      lastEvent: null,
      cancellation: terminal(phase) ? "ALREADY_TERMINAL" : "NOT_CANCELLABLE",
      actions: [],
      correlationId: row.correlation_id,
      sourceKind: "soulseek",
    };
    item.actions = baseActions({
      resourceRef: row.resource_ref,
      decisionId: row.snapshot_id,
      cancellation: item.cancellation,
      observe,
    });
    return item;
  }

  #mapHistoryAuditEvent(row: EventsTable): ActivityDraft {
    const music = MUSIC_AUDIT_EVENTS.includes(row.type);
    const counted = COUNTED_ASSIGNMENT_EVENTS.includes(row.type);
    const counts = counted ? assignmentCounts(row.payload) : null;
    const musicStates: Record<string, { state: string; label: string }> = {
      "music.audio-analyzed": { state: "audio_analyzed", label: "Audio and embedded tags analyzed" },
      "music.title-copied": { state: "title_copied", label: "Corrected FLAC copy created; original retained" },
      "music.title-copy-retired": { state: "title_copy_retired", label: "Interrupted copy retired; original retained" },
      "music.retag.queued": { state: "retag_queued", label: "Reviewed profile retag queued; original retained" },
      "library.renamed": { state: "file_renamed", label: "Track filename corrected" },
      "music.album-metadata.updated": { state: "metadata_updated", label: "Album metadata updated" },
      "music.album-metadata.refreshed": { state: "metadata_refreshed", label: "Reviewed album metadata applied" },
      [MUSIC_ARTIST_QUALITY_EVENT]: {
        state: "quality_policy_updated",
        label: "Artist quality updated",
      },
      "music.quality-policy.updated": {
        state: "quality_policy_updated",
        label: "Album quality updated",
      },
      "music.album.release.changed": { state: "edition_changed", label: "Album edition changed" },
      "music.import.recovered": {
        state: "import_metadata_recovered",
        label: "Import metadata recovered",
      },
      "music.import.continued": { state: "import_continued", label: "Reviewed import completed" },
      [MUSIC_ASSIGNMENT_EVENT]: {
        state: "file_assignments_updated",
        label: "Track assignments updated",
      },
    };
    const audit = musicStates[row.type];
    const href = row.resource_ref ? entityHref(row.resource_ref) : null;
    return {
      id: `event:${row.id}`,
      type: row.type,
      bucket: "HISTORY",
      domain: domainOf(row.resource_ref),
      entityRef: row.resource_ref,
      entityTitle:
        row.type === MUSIC_ARTIST_QUALITY_EVENT
          ? "Music artist"
          : music ? "Music album" : "File assignments",
      canonicalIdentity: row.resource_ref,
      representation: counts
        ? `${music ? "Track links" : "Representations"}: ${counts.before} to ${counts.after}`
        : audit?.label ?? null,
      phase: "COMPLETED",
      state: counted ? (counts?.after === 0 ? "file_detached" : "file_assignments_updated") : audit!.state,
      progress: EMPTY_PROGRESS,
      source: music ? "Music audit" : "Manual assignment",
      client: null,
      jobRef: null,
      grabRef: null,
      importRef: null,
      decisionRef: null,
      attentionRef: null,
      startedAt: row.occurred_at,
      updatedAt: row.occurred_at,
      completedAt: row.occurred_at,
      error: null,
      attention: false,
      provenance: ["events"],
      lastEvent: { type: row.type, occurredAt: row.occurred_at },
      cancellation: "NOT_CANCELLABLE",
      actions: href
        ? [
            {
              kind: "OPEN_ENTITY",
              label: "Open entity",
              enabled: true,
              disabledReason: null,
              href,
              command: null,
            },
          ]
        : [],
      correlationId: row.correlation_id,
      sourceKind: "event",
    };
  }

  #mapSearchEvent(
    row: {
      id: string;
      type: string;
      occurred_at: string;
      correlation_id: string | null;
      resource_ref: string | null;
    },
    observe: boolean,
    stale: boolean
  ): ActivityDraft {
    const phase: ActivityPhase = stale ? "BLOCKED" : "SEARCHING";
    const item: ActivityDraft = {
      id: `event:${row.id}`,
      type: "interactive-search",
      bucket: stale ? "ATTENTION" : "ACTIVE",
      domain: domainOf(row.resource_ref),
      entityRef: row.resource_ref,
      entityTitle: row.resource_ref ?? "Interactive search",
      canonicalIdentity: row.resource_ref,
      representation: null,
      phase,
      state: stale ? "stale" : "running",
      progress: EMPTY_PROGRESS,
      source: "indexers",
      client: null,
      jobRef: null,
      grabRef: null,
      importRef: null,
      decisionRef: null,
      attentionRef: null,
      startedAt: row.occurred_at,
      updatedAt: row.occurred_at,
      completedAt: null,
      error: stale
        ? explainFailure(
            "Interactive search did not record a terminal event within 30 minutes.",
            "BLOCKED"
          )
        : null,
      attention: stale,
      provenance: ["events"],
      lastEvent: { type: row.type, occurredAt: row.occurred_at },
      cancellation: "NOT_CANCELLABLE",
      actions: [],
      correlationId: row.correlation_id,
      sourceKind: "event",
    };
    item.actions = baseActions({
      resourceRef: row.resource_ref,
      cancellation: item.cancellation,
      observe,
    });
    return item;
  }

  #mapOutbox(row: OutboxTable, observe: boolean): ActivityDraft {
    const phase: ActivityPhase =
      row.status === "delivered" ? "COMPLETED" : row.status === "dead" ? "FAILED" : "PUBLISHING";
    const item: ActivityDraft = {
      id: `outbox:${row.id}`,
      type: `outbox.${row.kind}`,
      bucket:
        row.status === "dead" ? "ATTENTION" : row.status === "delivered" ? "HISTORY" : "ACTIVE",
      domain: "system",
      entityRef: null,
      entityTitle: row.kind.replaceAll(".", " "),
      canonicalIdentity: row.id,
      representation: null,
      phase,
      state: row.status,
      progress: EMPTY_PROGRESS,
      source: row.kind,
      client: null,
      jobRef: null,
      grabRef: null,
      importRef: null,
      decisionRef: null,
      attentionRef: null,
      startedAt: row.created_at,
      updatedAt: row.delivered_at ?? row.created_at,
      completedAt: row.delivered_at,
      error:
        row.status === "dead"
          ? explainFailure(row.last_error ?? "outbox delivery exhausted its attempts", "FAILED")
          : null,
      attention: row.status === "dead",
      provenance: ["outbox"],
      lastEvent: null,
      cancellation: terminal(phase) ? "ALREADY_TERMINAL" : "NOT_CANCELLABLE",
      actions: [],
      correlationId: null,
      sourceKind: "outbox",
    };
    item.actions = baseActions({ resourceRef: null, cancellation: item.cancellation, observe });
    return item;
  }

  #matches(item: ActivityDraft, query: ActivityListQuery, resolvedTitle?: string): boolean {
    if (query.entity && item.entityRef !== query.entity) return false;
    if (query.state && item.state !== query.state) return false;
    if (query.phase && item.phase !== query.phase) return false;
    if (query.representation && item.representation !== query.representation) return false;
    if (
      query.client &&
      item.client?.id !== query.client &&
      item.client?.name !== query.client &&
      item.client?.kind !== query.client
    )
      return false;
    if (query.source && item.source !== query.source) return false;
    if (query.text) {
      // OP023: S01E03, 1x03 and (2021) are understood, not only matched as raw text
      if (
        !activityTextMatches(
          `${item.entityTitle} ${resolvedTitle ?? ""} ${item.entityRef ?? ""} ${item.type}`,
          query.text
        )
      )
        return false;
    }
    return true;
  }

  async #enrich(
    items: ActivityDraft[],
    liveClients: boolean,
    existingBookContext?: BookContext
  ): Promise<void> {
    const correlatedItems = items.filter((item) => !HISTORY_AUDIT_EVENTS.includes(item.type));
    const correlations = [
      ...new Set(
        correlatedItems
          .map((item) => item.correlationId)
          .filter((value): value is string => Boolean(value))
      ),
    ];
    const resources = [
      ...new Set(
        items.map((item) => item.entityRef).filter((value): value is string => Boolean(value))
      ),
    ];
    const correlatedResources = [
      ...new Set(correlatedItems.flatMap((item) => (item.entityRef ? [item.entityRef] : []))),
    ];
    const [events, decisions, incidents, entityTitles, bookContext] = await Promise.all([
      correlations.length || correlatedResources.length
        ? this.db
            .selectFrom("events")
            .select(["type", "occurred_at", "correlation_id", "resource_ref"])
            .where((eb) =>
              eb.or([
                ...(correlations.length ? [eb("correlation_id", "in", correlations)] : []),
                ...(correlatedResources.length ? [eb("resource_ref", "in", correlatedResources)] : []),
              ])
            )
            .orderBy("occurred_at", "desc")
            .limit(Math.min(1000, items.length * 20 + 20))
            .execute()
        : [],
      correlations.length || correlatedResources.length
        ? this.db
            .selectFrom("decision_snapshots")
            .select(["id", "correlation_id", "resource_ref", "decided_at"])
            .where((eb) =>
              eb.or([
                ...(correlations.length ? [eb("correlation_id", "in", correlations)] : []),
                ...(correlatedResources.length ? [eb("resource_ref", "in", correlatedResources)] : []),
              ])
            )
            .orderBy("decided_at", "desc")
            .limit(Math.min(500, items.length * 5 + 5))
            .execute()
        : [],
      correlatedItems.length
        ? this.db
            .selectFrom("attention_incidents")
            .select(["id", "fingerprint", "affected", "state", "last_seen_at"])
            .where("state", "in", ["open", "snoozed"])
            // private incidents never enrich shared activity rows
            .where(hidePrivateIncident("attention_incidents.privacy_scope"))
            .orderBy("last_seen_at", "desc")
            .limit(500)
            .execute()
        : [],
      this.#entityTitles(resources),
      existingBookContext ?? this.#bookEntityContext(resources),
    ]);
    const eventFor = relatedLookup(events);
    const decisionFor = relatedLookup(decisions);
    const affected = new Map<string, string>();
    for (const item of items) {
      const book = item.entityRef ? bookContext.get(item.entityRef) : undefined;
      if (book) item.entityTitle = book.title;
      if (item.entityRef && entityTitles.has(item.entityRef))
        item.entityTitle = entityTitles.get(item.entityRef)!;
      if (HISTORY_AUDIT_EVENTS.includes(item.type)) continue;
      const event = eventFor(item);
      if (event) item.lastEvent = { type: event.type, occurredAt: event.occurred_at };
      const decision = decisionFor(item);
      if (decision) item.decisionRef = decision.id;
      const refs = [item.grabRef, item.jobRef, item.entityRef, item.correlationId];
      const incident = incidents.find(({ fingerprint, affected: raw }) => {
        if (refs.some(value => value && fingerprint.includes(value))) return true;
        if (!raw) return false;
        if (!affected.has(raw)) {
          try {
            affected.set(raw, JSON.stringify(JSON.parse(raw)));
          } catch {
            affected.set(raw, "");
          }
        }
        const text = affected.get(raw)!;
        return refs.some(value => value && text.includes(value));
      });
      if (incident) {
        item.attentionRef = incident.id;
        item.attention = true;
      }
      item.actions = baseActions({
        resourceRef: item.entityRef,
        ...(book ? { resolvedEntityHref: book.href } : {}),
        jobId: item.jobRef,
        decisionId: item.decisionRef,
        attentionId: item.attentionRef,
        cancellation: item.cancellation,
        observe: item.actions.some((action) => action.disabledReason?.includes("SHADOW_OBSERVE")),
      });
    }
    if (liveClients) await this.#enrichClientTelemetry(items);
  }

  /** Book editions link to their actual parent Work; unresolved refs keep their diagnostic identity. */
  async #bookEntityContext(resourceRefs: string[]): Promise<BookContext> {
    const workIds = [
      ...new Set(
        resourceRefs
          .filter((ref) => ref.startsWith("book-work:") || ref.startsWith("book:"))
          .map((ref) => ref.slice(ref.indexOf(":") + 1))
      ),
    ];
    const editionIds = [
      ...new Set(
        resourceRefs
          .filter((ref) => ref.startsWith("book-edition:"))
          .map((ref) => ref.slice("book-edition:".length))
      ),
    ];
    const [works, editions] = await Promise.all([
      workIds.length
        ? this.db
            .selectFrom("works")
            .select(["identity_id", "title"])
            .where("identity_id", "in", workIds)
            .execute()
        : [],
      editionIds.length
        ? this.db
            .selectFrom("book_editions as e")
            .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
            .select(["e.id", "e.work_identity_id", "e.edition_name", "e.kind", "w.title"])
            .where("e.id", "in", editionIds)
            .execute()
        : [],
    ]);
    const context = new Map<string, { title: string; href: string }>();
    for (const work of works) {
      const entry = { title: work.title, href: `/books/${encodeURIComponent(work.identity_id)}` };
      context.set(`book-work:${work.identity_id}`, entry);
      context.set(`book:${work.identity_id}`, entry);
    }
    for (const edition of editions)
      context.set(`book-edition:${edition.id}`, {
        title: `${edition.title} · ${edition.edition_name || edition.kind}`,
        href: `/books/${encodeURIComponent(edition.work_identity_id)}`,
      });
    return context;
  }

  /** Resolve human titles in one bounded query per represented domain, never one lookup per row. */
  async #entityTitles(resourceRefs: string[]): Promise<Map<string, string>> {
    const ids = (prefix: string): string[] =>
      resourceRefs
        .filter((ref) => ref.startsWith(`${prefix}:`))
        .map((ref) => ref.slice(prefix.length + 1));
    const movieIds = ids("movie");
    const seriesIds = ids("series");
    const episodeIds = ids("episode");
    const albumIds = ids("album");
    const comicIds = ids("comic-issue");
    const podcastIds = ids("podcast-episode");
    const creatorIds = ids("creator-media");
    const audiobookIds = ids("audiobook-edition");
    const [movies, series, episodes, albums, comics, podcasts, creators, audiobooks] =
      await Promise.all([
        movieIds.length
          ? this.db
              .selectFrom("movies")
              .select(["identity_id", "title", "year"])
              .where("identity_id", "in", movieIds)
              .execute()
          : [],
        seriesIds.length
          ? this.db
              .selectFrom("series")
              .select(["identity_id", "title", "year"])
              .where("identity_id", "in", seriesIds)
              .execute()
          : [],
        episodeIds.length
          ? this.db
              .selectFrom("episodes as e")
              .innerJoin("series as s", "s.identity_id", "e.series_identity_id")
              .select([
                "e.identity_id",
                "e.title",
                "e.season_number",
                "e.episode_number",
                "s.title as series_title",
              ])
              .where("e.identity_id", "in", episodeIds)
              .execute()
          : [],
        albumIds.length
          ? this.db
              .selectFrom("album_groups as a")
              .innerJoin("artists as ar", "ar.identity_id", "a.artist_identity_id")
              .select(["a.identity_id", "a.title", "ar.name as artist_name"])
              .where("a.identity_id", "in", albumIds)
              .execute()
          : [],
        comicIds.length
          ? this.db
              .selectFrom("comic_issues as i")
              .innerJoin("comic_series as s", "s.identity_id", "i.series_identity_id")
              .select(["i.identity_id", "i.title", "i.issue_identifier", "s.title as series_title"])
              .where("i.identity_id", "in", comicIds)
              .execute()
          : [],
        podcastIds.length
          ? this.db
              .selectFrom("podcast_episodes as e")
              .innerJoin("podcast_shows as s", "s.identity_id", "e.show_identity_id")
              .select(["e.identity_id", "e.title", "s.title as show_title"])
              .where("e.identity_id", "in", podcastIds)
              .execute()
          : [],
        creatorIds.length
          ? this.db
              .selectFrom("creator_media")
              .select(["identity_id", "title"])
              .where("identity_id", "in", creatorIds)
              .execute()
          : [],
        audiobookIds.length
          ? this.db
              .selectFrom("audiobook_editions as a")
              .innerJoin("works as w", "w.identity_id", "a.work_identity_id")
              .select(["a.identity_id", "a.subtitle", "w.title"])
              .where("a.identity_id", "in", audiobookIds)
              .execute()
          : [],
      ]);
    const titles = new Map<string, string>();
    for (const row of movies)
      titles.set(`movie:${row.identity_id}`, `${row.title}${row.year ? ` (${row.year})` : ""}`);
    for (const row of series)
      titles.set(`series:${row.identity_id}`, `${row.title}${row.year ? ` (${row.year})` : ""}`);
    for (const row of episodes)
      titles.set(
        `episode:${row.identity_id}`,
        `${row.series_title} · S${String(row.season_number).padStart(2, "0")}E${String(row.episode_number).padStart(2, "0")}${row.title ? ` · ${row.title}` : ""}`
      );
    for (const row of albums)
      titles.set(`album:${row.identity_id}`, `${row.artist_name} · ${row.title}`);
    for (const row of comics)
      titles.set(
        `comic-issue:${row.identity_id}`,
        `${row.series_title} #${row.issue_identifier}${row.title ? ` · ${row.title}` : ""}`
      );
    for (const row of podcasts)
      titles.set(`podcast-episode:${row.identity_id}`, `${row.show_title} · ${row.title}`);
    for (const row of creators) titles.set(`creator-media:${row.identity_id}`, row.title);
    for (const row of audiobooks)
      titles.set(
        `audiobook-edition:${row.identity_id}`,
        `${row.title}${row.subtitle ? ` · ${row.subtitle}` : ""}`
      );
    return titles;
  }

  /**
   * SN098: who did it. A row records its own actor (jobs, grabs); anything else sharing a
   * correlation with a job someone started inherits that person. No actor at all is the system.
   */
  async #resolveActors(items: ActivityDraft[]): Promise<void> {
    if (!items.length) return;
    const correlations = [
      ...new Set(
        items
          .filter((item) => !item.actorUserId && item.correlationId)
          .map((item) => item.correlationId!)
      ),
    ];
    const byCorrelation = new Map<string, string>();
    if (correlations.length) {
      const rows = await this.db
        .selectFrom("jobs")
        .select(["correlation_id", "actor_user_id", "queued_at"])
        .where("correlation_id", "in", correlations)
        .where("actor_user_id", "is not", null)
        .orderBy("queued_at")
        .execute();
      for (const row of rows)
        if (row.actor_user_id && !byCorrelation.has(row.correlation_id))
          byCorrelation.set(row.correlation_id, row.actor_user_id);
    }
    const actorOf = (item: ActivityDraft): string | null =>
      item.actorUserId ??
      (item.correlationId ? (byCorrelation.get(item.correlationId) ?? null) : null);
    const userIds = [...new Set(items.map(actorOf).filter((id): id is string => Boolean(id)))];
    const names = new Map<string, string>();
    if (userIds.length) {
      const users = await this.db
        .selectFrom("users")
        .select(["id", "username"])
        .where("id", "in", userIds)
        .execute();
      for (const user of users) names.set(user.id, user.username);
    }
    for (const item of items) {
      const id = actorOf(item);
      item.actor = id
        ? { kind: "user", name: names.get(id) ?? null }
        : { kind: "system", name: null };
    }
  }

  /**
   * OP017: the origin chip of a grab. The search that found it shares the grab's correlation and
   * records its trigger and intent: interactive = manual; an intent that carried the current file's
   * quality = upgrade; any other trigger = automatic. A grab without an indexer and without a search
   * was adopted from a client (recovery). Anything else stays unknown (null), never guessed.
   */
  async #resolveOrigins(items: ActivityDraft[]): Promise<void> {
    const grabs = items.filter((item) => item.sourceKind === "grab" && item.correlationId);
    if (!grabs.length) return;
    const correlations = [...new Set(grabs.map((item) => item.correlationId!))];
    const rows = await this.db
      .selectFrom("search_attempts")
      .select(["correlation_id", "trigger", "intent", "started_at"])
      .where("correlation_id", "in", correlations)
      .orderBy("started_at", "desc")
      .execute();
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) if (!latest.has(row.correlation_id)) latest.set(row.correlation_id, row);
    for (const item of grabs) {
      const attempt = latest.get(item.correlationId!);
      item.origin = attempt
        ? grabOrigin(attempt.trigger, attempt.intent)
        : item.rawGrab && !item.rawGrab.indexer_id
          ? "recovery"
          : null;
    }
  }

  async #resolveReplacementHistory(items: ActivityDraft[], adult: boolean): Promise<void> {
    const relevant = items.filter(item => item.rawGrab?.status === "imported" &&
      /^(movie|episode|season|seasons|series):/.test(item.rawGrab.resource_ref ?? ""));
    const histories = await readVideoReplacementHistory(this.db, relevant.map(item => item.rawGrab!.id), adult);
    for (const item of relevant) item.replacementHistory = histories.get(item.rawGrab!.id) ?? { status: "unknown" };
  }

  async #enrichClientTelemetry(items: ActivityDraft[]): Promise<void> {
    const grabs = items.filter(
      (item) => item.rawGrab?.download_client_id && item.rawGrab.external_client_job_id
    );
    if (!grabs.length) return;
    const configured = await this.runtime.clientRouter.listConfigured();
    const relevant = configured.filter((client) =>
      grabs.some((item) => item.rawGrab?.download_client_id === client.config.id)
    );
    const snapshots = await Promise.all(
      relevant.map(async (client) => {
        try {
          return { id: client.config.id, jobs: await client.adapter.getJobs(client.config) };
        } catch {
          return { id: client.config.id, jobs: [] as ClientJob[] };
        }
      })
    );
    for (const item of grabs) {
      const grab = item.rawGrab!;
      const snapshot = snapshots.find((entry) => entry.id === grab.download_client_id);
      const job = snapshot?.jobs.find(
        (candidate) =>
          candidate.externalId.toLowerCase() === grab.external_client_job_id!.toLowerCase()
      );
      if (!job) continue;
      item.progress = {
        percent: Number.isFinite(job.progress)
          ? Math.min(100, Math.max(0, job.progress * 100))
          : null,
        downloadedBytes:
          job.downloadedBytes ??
          (job.sizeBytes != null && Number.isFinite(job.progress)
            ? Math.round(job.sizeBytes * job.progress)
            : null),
        totalBytes: job.sizeBytes,
        speedBytesPerSecond: job.downloadSpeedBytesPerSecond ?? null,
        uploadSpeedBytesPerSecond: job.uploadSpeedBytesPerSecond ?? null,
        etaSeconds: job.etaSeconds,
        ratio: job.ratio,
        seeding: job.seeding,
        trackerState: job.trackerState ?? null,
        labels: [...new Set([...(job.tags ?? []), ...(job.category ? [job.category] : [])])],
        downloadPath: job.contentPath ?? job.savePath,
        infoHash:
          item.client?.kind === "deluge" ||
          item.client?.kind === "qbittorrent" ||
          item.client?.kind === "transmission"
            ? job.externalId
            : null,
      };
    }
  }

  async #eventsFor(item: ActivityDraft, limit: number) {
    if (!item.correlationId && !item.entityRef && !item.jobRef) return [];
    return this.db
      .selectFrom("events")
      .selectAll()
      .where((eb) =>
        eb.or([
          ...(item.correlationId ? [eb("correlation_id", "=", item.correlationId)] : []),
          ...(item.entityRef ? [eb("resource_ref", "=", item.entityRef)] : []),
          ...(item.jobRef ? [eb("job_id", "=", item.jobRef)] : []),
        ])
      )
      .orderBy("occurred_at")
      .limit(limit)
      .execute();
  }

  #eventPhase(type: string, fallback: ActivityPhase): ActivityPhase {
    const value = type.toLowerCase();
    if (/search/.test(value)) return "SEARCHING";
    if (/decision/.test(value)) return "DECIDING";
    if (/dispatch|grab.sent/.test(value)) return "DISPATCHING";
    if (/reconcil/.test(value)) return "RECONCILING";
    if (/download.completed/.test(value)) return "DOWNLOADED";
    if (/download/.test(value)) return "DOWNLOADING";
    if (/media.?truth|validat/.test(value)) return "VERIFYING";
    if (/import.failed/.test(value)) return "FAILED";
    if (/import/.test(value)) return "IMPORTING";
    if (/publish/.test(value)) return "PUBLISHING";
    if (/failed|rejected/.test(value)) return "FAILED";
    if (/completed|imported/.test(value)) return "COMPLETED";
    return fallback;
  }

  #safeJobError(raw: string): string {
    try {
      const parsed = JSON.parse(raw) as { message?: unknown; code?: unknown };
      return publicText(
        typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.code === "string"
            ? parsed.code
            : "job failed"
      );
    } catch {
      return "job failed";
    }
  }

  #safeEventExplanation(raw: string): string | null {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const key of ["reason", "status", "failureKind", "mode"])
        if (typeof parsed[key] === "string") return publicText(String(parsed[key]));
    } catch {
      /* malformed legacy payload stays private */
    }
    return null;
  }

  #winnerScore(raw: string, winner: string | null): number | null {
    try {
      const candidates = JSON.parse(raw) as Array<{ title?: unknown; formatScore?: unknown }>;
      const match = candidates.find((candidate) => candidate.title === winner);
      return typeof match?.formatScore === "number" ? match.formatScore : null;
    } catch {
      return null;
    }
  }

  #public(item: ActivityDraft): ActivityItem {
    const {
      correlationId: _correlationId,
      sourceKind: _sourceKind,
      rawGrab: _rawGrab,
      actorUserId: _actorUserId,
      ...publicItem
    } = item;
    return publicItem;
  }
}
