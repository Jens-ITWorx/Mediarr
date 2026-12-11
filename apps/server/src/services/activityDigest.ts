import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { hideAdultRef, hidePrivateCorrelation, hidePrivateIncident } from "./adultScope.js";
import { HELD_BACK_EVENT_TYPES } from "./heldBackActions.js";

/**
 * SN007 / OP024: what the automation did since a moment ("last night", "since your last visit"),
 * read from the durable event log and the attention inbox only. It changes nothing.
 */
export type DigestBucket = "grabbed" | "imported" | "failed" | "held_back" | "needs_review";

export const DIGEST_BUCKETS: readonly DigestBucket[] = [
  "grabbed",
  "imported",
  "failed",
  "held_back",
  "needs_review",
];

const HELD_BACK = new Set<string>([...HELD_BACK_EVENT_TYPES, "mutation.suppressed"]);

/** Pure: which digest bucket an event type belongs to; null for routine noise. */
export function digestBucket(type: string): DigestBucket | null {
  if (HELD_BACK.has(type)) return "held_back";
  if (type === "grab.sent" || type === "rss.grabbed") return "grabbed";
  if (type === "import.completed" || /\.imported$/.test(type) || type === "books.import.fulfilled")
    return "imported";
  if (/(^|\.)(failed|outcome_failed)$/.test(type) || type === "secrets.key_mismatch") return "failed";
  if (/(review_required|reconciliation_required|move_conflict|\.blocked$|\.rejected$)/.test(type))
    return "needs_review";
  return null;
}

export interface DigestGroup {
  bucket: DigestBucket;
  count: number;
  latestAt: string;
  /** The most frequent event types in this bucket, at most five. */
  types: { type: string; count: number }[];
}

export interface ActivityDigest {
  since: string;
  until: string;
  groups: DigestGroup[];
  attention: { opened: number; open: number; critical: number };
  /** More distinct event types existed than were read; counts are then lower bounds. */
  truncated: boolean;
}

const MAX_TYPES = 500;

export async function activityDigest(
  db: Db,
  options: { since: string; hidePrivate: boolean; now?: Date }
): Promise<ActivityDigest> {
  const until = (options.now ?? new Date()).toISOString();
  let base = db.selectFrom("events").where("events.occurred_at", ">=", options.since);
  if (options.hidePrivate) {
    // Same scope as GET /events: no adult-ref rows, no private correlations.
    base = base
      .where(hideAdultRef("events.resource_ref"))
      .where(hidePrivateCorrelation("events.correlation_id"));
  }
  // The window is read first through the time index and grouped afterwards. Grouped directly,
  // SQLite walked the whole log by type to save a sort (382,000 events for 138 in the window, 2.7 s
  // on live). The large LIMIT keeps the window a separate step on SQLite and changes no result.
  const window = base.select(["events.type as type", "events.occurred_at as occurred_at"]).limit(1_000_000_000);
  const rows = await db
    .selectFrom(window.as("w"))
    .select([
      "w.type as type",
      sql<number>`count(*)`.as("n"),
      sql<string>`max(w.occurred_at)`.as("latest_at"),
    ])
    .groupBy("w.type")
    .orderBy("w.type")
    .limit(MAX_TYPES + 1)
    .execute();
  const truncated = rows.length > MAX_TYPES;

  const groups = new Map<DigestBucket, DigestGroup>();
  for (const row of rows.slice(0, MAX_TYPES)) {
    const bucket = digestBucket(row.type);
    if (!bucket) continue;
    const count = Number(row.n);
    const group = groups.get(bucket) ?? { bucket, count: 0, latestAt: row.latest_at, types: [] };
    group.count += count;
    if (row.latest_at > group.latestAt) group.latestAt = row.latest_at;
    group.types.push({ type: row.type, count });
    groups.set(bucket, group);
  }
  for (const group of groups.values())
    group.types = group.types.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)).slice(0, 5);

  const [opened, open] = await Promise.all([
    db
      .selectFrom("attention_incidents")
      .select(sql<number>`count(*)`.as("n"))
      .where("first_seen_at", ">=", options.since)
      .$if(options.hidePrivate, (query) => query.where(hidePrivateIncident("attention_incidents.privacy_scope")))
      .executeTakeFirst(),
    db
      .selectFrom("attention_incidents")
      .select([
        sql<number>`count(*)`.as("n"),
        sql<number>`sum(case when severity = 'critical' then 1 else 0 end)`.as("critical"),
      ])
      .where("state", "=", "open")
      .$if(options.hidePrivate, (query) => query.where(hidePrivateIncident("attention_incidents.privacy_scope")))
      .executeTakeFirst(),
  ]);

  return {
    since: options.since,
    until,
    groups: DIGEST_BUCKETS.flatMap((bucket) => {
      const group = groups.get(bucket);
      return group ? [group] : [];
    }),
    attention: {
      opened: Number(opened?.n ?? 0),
      open: Number(open?.n ?? 0),
      critical: Number(open?.critical ?? 0),
    },
    truncated,
  };
}
