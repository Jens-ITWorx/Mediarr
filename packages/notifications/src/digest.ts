import type { Db, NotificationIncidentsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { SEVERITY_RANK, type NotificationSeverity } from "./taxonomy.js";

export interface DigestLine {
  eventClass: string;
  severity: NotificationSeverity;
  title: string;
  occurrences: number;
  resourceRef: string | null;
}

export interface Digest {
  targetId: string;
  since: string;
  until: string;
  lines: DigestLine[];
  overflow: number;
  overflowSummary: string | null;
  highestSeverity: NotificationSeverity;
  totalIncidents: number;
  totalOccurrences: number;
  links: { label: string; path: string }[];
  incidentIds: string[];
}

const DEFAULT_MAX_LINES = 15;

type DigestOutboxPayload = {
  targetId?: unknown;
  message?: { event?: unknown } | unknown;
  digestIncidentIds?: unknown;
};

function parsePayload(raw: string): DigestOutboxPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as DigestOutboxPayload) : null;
  } catch {
    return null;
  }
}

function idsFromPayload(payload: DigestOutboxPayload | null): string[] {
  if (!payload || !Array.isArray(payload.digestIncidentIds)) return [];
  return payload.digestIncidentIds.filter((id): id is string => typeof id === "string");
}

export class DigestBuilder {
  constructor(private readonly db: Db) {}

  async build(
    targetId: string,
    opts: { maxLines?: number; now?: Date } = {}
  ): Promise<Digest | null> {
    await this.#reconcileDelivered(targetId);
    if (await this.#hasOutstandingDigest(targetId)) return null;

    const maxLines = Math.max(1, opts.maxLines ?? DEFAULT_MAX_LINES);
    const now = opts.now ?? new Date();
    const rows = await this.db
      .selectFrom("notification_incidents")
      .selectAll()
      .where("target_id", "=", targetId)
      .where("digest_pending", "=", 1)
      .where("delivered_at", "is", null)
      .orderBy("last_seen_at", "desc")
      .execute();
    return composeDigest(targetId, rows, { maxLines, now });
  }

  /**
   * The runtime historically called this immediately after enqueue. Instead of lying by setting
   * delivered_at at enqueue-time, attach the exact incident set to the pending digest Outbox row.
   * The next sweep reconciles those ids only when that row is durably `delivered`. Direct callers
   * with no matching Outbox row retain explicit acknowledgement behavior for compatibility.
   */
  async markDelivered(incidentIds: string[]): Promise<void> {
    if (incidentIds.length === 0) return;
    const incident = await this.db
      .selectFrom("notification_incidents")
      .select(["target_id"])
      .where("id", "=", incidentIds[0]!)
      .executeTakeFirst();
    if (incident) {
      const candidates = await this.db
        .selectFrom("outbox")
        .select(["id", "payload", "status"])
        .where("kind", "=", "notification")
        .where("status", "in", ["pending", "delivering"])
        .orderBy("created_at", "desc")
        .limit(20)
        .execute();
      for (const row of candidates) {
        const payload = parsePayload(row.payload);
        const message = payload?.message;
        const isDigest =
          payload?.targetId === incident.target_id &&
          message != null &&
          typeof message === "object" &&
          (message as { event?: unknown }).event === "DIGEST";
        if (!isDigest || !payload) continue;
        await this.db
          .updateTable("outbox")
          .set({ payload: JSON.stringify({ ...payload, digestIncidentIds: incidentIds }) })
          .where("id", "=", row.id)
          .where("status", "in", ["pending", "delivering"])
          .execute();
        return;
      }
    }
    await this.#markNow(incidentIds);
  }

  async #markNow(incidentIds: string[]): Promise<void> {
    if (incidentIds.length === 0) return;
    await this.db
      .updateTable("notification_incidents")
      .set({ delivered_at: nowIso(), digest_pending: 0 })
      .where("id", "in", incidentIds)
      .execute();
  }

  async #reconcileDelivered(targetId: string): Promise<void> {
    const rows = await this.db
      .selectFrom("outbox")
      .select(["payload"])
      .where("kind", "=", "notification")
      .where("status", "=", "delivered")
      .orderBy("created_at", "desc")
      .limit(100)
      .execute();
    for (const row of rows) {
      const payload = parsePayload(row.payload);
      if (payload?.targetId !== targetId) continue;
      const ids = idsFromPayload(payload);
      if (ids.length > 0) await this.#markNow(ids);
    }
  }

  async #hasOutstandingDigest(targetId: string): Promise<boolean> {
    const rows = await this.db
      .selectFrom("outbox")
      .select(["payload", "status"])
      .where("kind", "=", "notification")
      // A dead-lettered digest is no longer in flight. Its undelivered incidents remain pending
      // and must be eligible for a later digest, while active sends still coalesce.
      .where("status", "in", ["pending", "delivering"])
      .orderBy("created_at", "desc")
      .limit(100)
      .execute();
    return rows.some((row) => {
      const payload = parsePayload(row.payload);
      const message = payload?.message;
      return (
        payload?.targetId === targetId &&
        message != null &&
        typeof message === "object" &&
        (message as { event?: unknown }).event === "DIGEST"
      );
    });
  }

  async pendingTargets(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("notification_incidents")
      .select(["target_id"])
      .where("digest_pending", "=", 1)
      .where("delivered_at", "is", null)
      .execute();
    return [...new Set(rows.map((r) => r.target_id))];
  }
}

/** The incident columns a digest is composed from. */
export type DigestIncidentRow = Pick<
  NotificationIncidentsTable,
  "id" | "event_class" | "severity" | "title" | "occurrences" | "resource_ref" | "first_seen_at"
>;

/**
 * Compose a digest from incident rows (pure). The sweep uses it for the real digest; SN090 uses it
 * for the "this is what yesterday's digest looked like" preview, from the same real incidents.
 */
export function composeDigest(
  targetId: string,
  rows: readonly DigestIncidentRow[],
  opts: { maxLines?: number; now?: Date } = {}
): Digest | null {
  if (rows.length === 0) return null;
  const maxLines = Math.max(1, opts.maxLines ?? DEFAULT_MAX_LINES);
  const now = opts.now ?? new Date();
  const sorted = [...rows].sort(
    (a, b) =>
      (SEVERITY_RANK[b.severity as NotificationSeverity] ?? 0) -
        (SEVERITY_RANK[a.severity as NotificationSeverity] ?? 0) ||
      Number(b.occurrences) - Number(a.occurrences)
  );
  const shown = sorted.slice(0, maxLines);
  const hidden = sorted.slice(maxLines);
  const totalOccurrences = rows.reduce((sum, r) => sum + Number(r.occurrences), 0);
  const highestSeverity =
    (sorted[0]?.severity as NotificationSeverity | undefined) ?? "info";
  const overflowByClass = new Map<string, number>();
  for (const r of hidden) {
    overflowByClass.set(r.event_class, (overflowByClass.get(r.event_class) ?? 0) + 1);
  }
  const since = rows.reduce(
    (min, r) => (r.first_seen_at < min ? r.first_seen_at : min),
    rows[0]!.first_seen_at
  );

  return {
    targetId,
    since,
    until: now.toISOString(),
    lines: shown.map((r) => ({
      eventClass: r.event_class,
      severity: r.severity as NotificationSeverity,
      title: r.title,
      occurrences: Number(r.occurrences),
      resourceRef: r.resource_ref,
    })),
    overflow: hidden.length,
    overflowSummary:
      hidden.length === 0
        ? null
        : `and ${hidden.length} more: ${[...overflowByClass.entries()]
            .map(([cls, n]) => `${n}× ${cls}`)
            .join(", ")}`,
    highestSeverity,
    totalIncidents: rows.length,
    totalOccurrences,
    links: [
      { label: "Activity", path: "/activity" },
      { label: "Attention", path: "/operations" },
    ],
    incidentIds: rows.map((r) => r.id),
  };
}

export function renderDigest(digest: Digest): { title: string; body: string } {
  const title =
    digest.highestSeverity === "critical"
      ? `Mediarr: ${digest.totalIncidents} item(s), including something critical`
      : `Mediarr: ${digest.totalIncidents} item(s) since ${digest.since.slice(0, 16).replace("T", " ")}`;

  const lines = digest.lines.map(
    (l) =>
      `• [${l.severity}] ${l.title}${l.occurrences > 1 ? ` (${l.occurrences}×)` : ""}${
        l.resourceRef ? ` — ${l.resourceRef}` : ""
      }`
  );
  if (digest.overflowSummary) lines.push(`• ${digest.overflowSummary}`);
  lines.push("", `Activity: ${digest.links[0]!.path} · Attention: ${digest.links[1]!.path}`);

  return { title, body: lines.join("\n") };
}
