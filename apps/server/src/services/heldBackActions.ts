import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";

/**
 * SN111: a read-only count of the actions the runtime held back (Observe, Safe Mode, admission
 * denials, exclusions/tombstones) since a moment, grouped per job type and effect class with the
 * latest recorded reason. It reads the durable event log only; it changes nothing.
 */
export const HELD_BACK_EVENT_TYPES = [
  "job.suppressed",
  "job.admission_denied",
  "acquire.suppressed",
  "import.suppressed",
] as const;

export type HeldBackEventType = (typeof HELD_BACK_EVENT_TYPES)[number];

/** Default and maximum look-back windows. */
export const HELD_BACK_DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const HELD_BACK_MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many groups are reported; the rest is summed into `total` and flagged. */
const MAX_GROUPS = 50;
const MAX_REASON_CHARS = 300;

export interface HeldBackGroup {
  /** what was held back: a durable job, an acquisition (search/grab) or an import */
  kind: "job" | "acquire" | "import";
  /** the job type (`job.*` events, `import.grab` for imports); null for acquisitions */
  jobType: string | null;
  effectClass: string | null;
  count: number;
  latestAt: string;
  latestReason: string | null;
  latestMode: string | null;
}

export interface HeldBackSummary {
  since: string;
  until: string;
  total: number;
  groups: HeldBackGroup[];
  /** more groups existed than reported */
  truncated: boolean;
}

/** The window start: a valid past timestamp within the maximum window, else the 24-hour default. */
export function heldBackSince(raw: string | undefined, now: Date = new Date()): string {
  const nowMs = now.getTime();
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(parsed)) return new Date(nowMs - HELD_BACK_DEFAULT_WINDOW_MS).toISOString();
  const clamped = Math.min(nowMs, Math.max(parsed, nowMs - HELD_BACK_MAX_WINDOW_MS));
  return new Date(clamped).toISOString();
}

const KIND_BY_EVENT: Record<HeldBackEventType, HeldBackGroup["kind"]> = {
  "job.suppressed": "job",
  "job.admission_denied": "job",
  "acquire.suppressed": "acquire",
  "import.suppressed": "import",
};

/**
 * One text field of the event payload (a JSON text column, always written by the event log).
 * SQLite's json_extract does not exist on PostgreSQL, where the held-back summary, its list and the
 * Observe release preview failed; there the payload is read as jsonb, as the other event readers do.
 */
function payloadField(db: Db, field: "type" | "effectClass") {
  return isPostgresDb(db)
    ? sql<string | null>`(events.payload::jsonb ->> ${sql.lit(field)})`
    : sql<string | null>`json_extract(events.payload, ${sql.lit(`$.${field}`)})`;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function reasonText(value: unknown): string | null {
  const text = str(sanitizeForEgress(value).value);
  return text ? text.slice(0, MAX_REASON_CHARS) : null;
}

export async function summarizeHeldBackActions(
  db: Db,
  options: { since: string; hidePrivate: boolean; now?: Date }
): Promise<HeldBackSummary> {
  const until = (options.now ?? new Date()).toISOString();
  const jobTypeExpr = payloadField(db, "type");
  const effectExpr = payloadField(db, "effectClass");
  let base = db
    .selectFrom("events")
    .where("events.type", "in", [...HELD_BACK_EVENT_TYPES])
    .where("events.occurred_at", ">=", options.since);
  if (options.hidePrivate) {
    // Same scope as GET /events: no adult-ref rows, no private correlations, no adult job types.
    base = base
      .where(hideAdultRef("events.resource_ref"))
      .where(hidePrivateCorrelation("events.correlation_id"))
      .where(
        sql<boolean>`(${jobTypeExpr} is null or substr(${jobTypeExpr}, 1, 6) <> 'adult.')`
      );
  }
  const rows = await base
    .select([
      "events.type as type",
      jobTypeExpr.as("job_type"),
      effectExpr.as("effect_class"),
      sql<number>`count(*)`.as("n"),
      sql<string>`max(events.occurred_at)`.as("latest_at"),
    ])
    .groupBy(["events.type", jobTypeExpr, effectExpr])
    .execute();

  // job.suppressed and job.admission_denied for one job type and effect class are one group.
  const merged = new Map<string, HeldBackGroup & { sources: { type: string; jobType: string | null; effectClass: string | null; latestAt: string }[] }>();
  let total = 0;
  for (const row of rows) {
    const eventType = row.type as HeldBackEventType;
    const kind = KIND_BY_EVENT[eventType];
    if (!kind) continue;
    const rawJobType = kind === "job" ? str(row.job_type) : null;
    const jobType = kind === "import" ? "import.grab" : rawJobType;
    const effectClass =
      kind === "job" ? str(row.effect_class) : kind === "acquire" ? "ACQUISITION" : "FILESYSTEM_WRITE";
    const key = `${kind}|${jobType ?? ""}|${effectClass ?? ""}`;
    const count = Number(row.n);
    total += count;
    const existing = merged.get(key);
    const source = { type: eventType, jobType: rawJobType, effectClass: kind === "job" ? str(row.effect_class) : null, latestAt: row.latest_at };
    if (existing) {
      existing.count += count;
      existing.sources.push(source);
      if (row.latest_at > existing.latestAt) existing.latestAt = row.latest_at;
    } else {
      merged.set(key, {
        kind,
        jobType,
        effectClass,
        count,
        latestAt: row.latest_at,
        latestReason: null,
        latestMode: null,
        sources: [source],
      });
    }
  }
  const ordered = [...merged.values()].sort(
    (a, b) => b.count - a.count || b.latestAt.localeCompare(a.latestAt)
  );
  const reported = ordered.slice(0, MAX_GROUPS);
  const groups: HeldBackGroup[] = [];
  for (const group of reported) {
    // The latest event of the group carries the reason shown; read it exactly (bounded: ≤ 50 reads).
    const newest = group.sources.reduce((a, b) => (b.latestAt > a.latestAt ? b : a));
    let latest = base
      .select(["events.payload as payload"])
      .where("events.type", "=", newest.type)
      .where("events.occurred_at", "=", newest.latestAt);
    latest =
      newest.jobType === null
        ? latest.where(sql<boolean>`${jobTypeExpr} is null`)
        : latest.where(sql<boolean>`${jobTypeExpr} = ${newest.jobType}`);
    if (group.kind === "job")
      latest =
        newest.effectClass === null
          ? latest.where(sql<boolean>`${effectExpr} is null`)
          : latest.where(sql<boolean>`${effectExpr} = ${newest.effectClass}`);
    const row = await latest.orderBy("events.id", "desc").limit(1).executeTakeFirst();
    let payload: Record<string, unknown> = {};
    try {
      const parsed = row ? (JSON.parse(row.payload) as unknown) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
    groups.push({
      kind: group.kind,
      jobType: group.jobType ? reasonText(group.jobType) : null,
      effectClass: group.effectClass,
      count: group.count,
      latestAt: group.latestAt,
      latestReason: reasonText(payload.reason),
      latestMode: reasonText(payload.mode),
    });
  }
  return {
    since: options.since,
    until,
    total,
    groups,
    truncated: ordered.length > reported.length,
  };
}

/** SN118: one held-back action, for the Activity filter "only held back by Observe". */
export interface HeldBackItem {
  id: string;
  occurredAt: string;
  kind: HeldBackGroup["kind"];
  jobType: string | null;
  effectClass: string | null;
  reason: string | null;
  mode: string | null;
  resourceRef: string | null;
  title: string | null;
  href: string | null;
}

export const HELD_BACK_ITEMS_MAX = 200;

/**
 * SN118: the individual held-back actions since a moment, newest first, each with the action and
 * (when known) the title it concerned. Same event log and privacy scope as the summary; read-only.
 */
export async function listHeldBackActions(
  db: Db,
  options: {
    since: string;
    hidePrivate: boolean;
    limit: number;
    labels: (refs: string[]) => Promise<Map<string, { title: string; href: string | null }>>;
  }
): Promise<{ since: string; items: HeldBackItem[]; truncated: boolean }> {
  const jobTypeExpr = payloadField(db, "type");
  let query = db
    .selectFrom("events")
    .select(["events.id", "events.type", "events.occurred_at", "events.resource_ref", "events.payload"])
    .where("events.type", "in", [...HELD_BACK_EVENT_TYPES])
    .where("events.occurred_at", ">=", options.since);
  if (options.hidePrivate)
    query = query
      .where(hideAdultRef("events.resource_ref"))
      .where(hidePrivateCorrelation("events.correlation_id"))
      .where(sql<boolean>`(${jobTypeExpr} is null or substr(${jobTypeExpr}, 1, 6) <> 'adult.')`);
  const limit = Math.max(1, Math.min(options.limit, HELD_BACK_ITEMS_MAX));
  const rows = await query.orderBy("events.occurred_at", "desc").orderBy("events.id", "desc").limit(limit + 1).execute();
  const shown = rows.slice(0, limit);
  const refs = [...new Set(shown.flatMap((row) => (row.resource_ref ? [row.resource_ref] : [])))];
  const names = refs.length ? await options.labels(refs).catch(() => new Map<string, { title: string; href: string | null }>()) : new Map<string, { title: string; href: string | null }>();
  const items = shown.map((row): HeldBackItem => {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const kind = KIND_BY_EVENT[row.type as HeldBackEventType] ?? "job";
    const name = row.resource_ref ? names.get(row.resource_ref) : undefined;
    return {
      id: row.id,
      occurredAt: row.occurred_at,
      kind,
      jobType: kind === "import" ? "import.grab" : kind === "job" ? reasonText(payload.type) : null,
      effectClass: kind === "job" ? str(payload.effectClass) : kind === "acquire" ? "ACQUISITION" : "FILESYSTEM_WRITE",
      reason: reasonText(payload.reason),
      mode: reasonText(payload.mode),
      resourceRef: row.resource_ref,
      title: name?.title ?? null,
      href: name?.href ?? null,
    };
  });
  return { since: options.since, items, truncated: rows.length > limit };
}
