import { safeAttentionOpenHref } from "@mediarr/contracts";
/**
 * Pure helpers behind the Start page signals (SN002, SN015, SN020): which incident comes first,
 * which download is stuck after finishing, and where each headline number leads.
 */

export interface AttentionLike {
  severity: "critical" | "warning" | "info";
  first_seen_at?: string | null;
  last_seen_at: string;
}

const SEVERITY_RANK: Record<AttentionLike["severity"], number> = { critical: 0, warning: 1, info: 2 };

/** When an incident was first seen; older rows without the field fall back to their last sighting. */
export function attentionSince(incident: AttentionLike): string {
  return incident.first_seen_at || incident.last_seen_at;
}

/** SN020: most severe first, and within one severity the oldest open problem first. */
export function sortAttention<T extends AttentionLike>(incidents: readonly T[]): T[] {
  return [...incidents].sort((a, b) => {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    return Date.parse(attentionSince(a)) - Date.parse(attentionSince(b));
  });
}

export interface DownloadLike {
  id: string;
  status: string;
  failureReason: string | null;
}

/**
 * SN015: a transfer the client finished but Mediarr could not import. It needs a person, so it is
 * listed apart from the transfers still moving.
 */
export function isStuckImport(download: DownloadLike): boolean {
  return (
    download.status === "reconciliation_required" ||
    (download.status === "completed" && Boolean(download.failureReason))
  );
}

/** Splits the active list into stuck imports (first) and transfers still in progress. */
export function splitStuckImports<T extends DownloadLike>(downloads: readonly T[]): { stuck: T[]; moving: T[] } {
  const stuck: T[] = [];
  const moving: T[] = [];
  for (const download of downloads) (isStuckImport(download) ? stuck : moving).push(download);
  return { stuck, moving };
}

/** The first sentence of a failure reason, so a stuck row stays one line. */
export function firstSentence(text: string): string {
  const line = text.split("\n")[0]!.trim();
  const end = line.search(/[.!?](\s|$)/);
  return end >= 0 ? line.slice(0, end + 1) : line;
}

export interface FailingChannel {
  id: string;
  name: string | null;
  since: string;
  href: string;
}

/**
 * SN022: a notification channel that keeps failing is listed on Start by itself, because its own
 * silence is the one problem it cannot notify you about.
 */
export function failingNotificationChannels(
  incidents: readonly (AttentionLike & { id: string; kind?: string; title: string; actions?: readonly string[] })[]
): FailingChannel[] {
  return incidents
    .filter((incident) => incident.kind === "notification_delivery_failing")
    .map((incident) => {
      const open = incident.actions?.flatMap(action => { const href = action.startsWith("open:") ? safeAttentionOpenHref(action.slice(5)) : null; return href ? [href] : []; })[0];
      return {
        id: incident.id,
        name: /"([^"]{1,120})"/.exec(incident.title)?.[1] ?? null,
        since: attentionSince(incident),
        href: open ?? "/integrations",
      };
    });
}

export interface SystemSearch {
  checks?: "failing";
}

/** SN002: the System health number opens only the failing checks when there are any. */
export function healthLinkSearch(failing: number): SystemSearch {
  return failing > 0 ? { checks: "failing" } : {};
}

export function parseSystemSearch(raw: Record<string, unknown>): SystemSearch {
  return raw.checks === "failing" ? { checks: "failing" } : {};
}

const ACTIVITY_KEYS = ["tab", "q", "domain", "entity", "phase", "state", "client", "representation", "open"] as const;
export type ActivitySearch = Partial<Record<(typeof ACTIVITY_KEYS)[number], string>>;

/** The Activity Center keeps its own URL; links into it (OP004/OP030) may set these keys. */
export function parseActivitySearch(raw: Record<string, unknown>): ActivitySearch {
  const out: ActivitySearch = {};
  for (const key of ACTIVITY_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 300) out[key] = value;
  }
  return out;
}

/**
 * VI019: what the idle transfers card says about the next automatic search round. A round in the
 * future is named by its clock time; an overdue one is "about to run"; without a schedule (an older
 * server, or searching switched off) the card keeps its generic sentence.
 */
export function nextSearchRound(nextSearchAt: string | null | undefined, now: number = Date.now()): { kind: "at"; at: string } | { kind: "soon" } | null {
  if (!nextSearchAt) return null;
  const at = Date.parse(nextSearchAt);
  if (!Number.isFinite(at)) return null;
  return at > now ? { kind: "at", at: nextSearchAt } : { kind: "soon" };
}

export type AddedDay = "today" | "yesterday" | "thisWeek" | "earlier";

/** VI017: which day group a recently added title belongs to, in the viewer's local calendar. */
export function addedDayBucket(addedAt: string | null | undefined, now: Date = new Date()): AddedDay | null {
  if (!addedAt) return null;
  const at = new Date(addedAt);
  if (!Number.isFinite(at.getTime())) return null;
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return "thisWeek";
  return "earlier";
}

/** VI017: the label shows above the first title of each day group, in list order. */
export function addedDayLabels<T>(rows: readonly T[], addedAt: (row: T) => string | null | undefined, now: Date = new Date()): (AddedDay | null)[] {
  let previous: AddedDay | null = null;
  return rows.map((row) => {
    const bucket = addedDayBucket(addedAt(row), now);
    if (bucket === null || bucket === previous) return null;
    previous = bucket;
    return bucket === "earlier" ? null : bucket;
  });
}
