import { t, type MessageKey } from "../i18n/messages.js";

/** SN111: one group of the read-only held-back count (GET /events/held-back). */
export interface HeldBackGroup {
  kind: "job" | "acquire" | "import";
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
  truncated: boolean;
}

type JobLabel = MessageKey | { label: MessageKey; historyLabel: MessageKey };
const EXACT: Record<string, JobLabel> = {
  "domain.import-recover": "domainImportRecovery.jobLabel",
  "verifying-original-domain-import": "domainImportRecovery.phase",
  "media-collections.publish": "serverCollections.publish",
  "media-collections.sweep": "serverCollections.sweep",
  "telegram.configure-webhook": "telegramAdmin.setup",
  "trakt.watchlist-sweep": "traktWatchlist.sync",
  "trakt.watchlist-tick": "traktWatchlist.sync",
  "trakt.watchlist-import": "traktWatchlist.incoming",
  "trakt.watchlist-publish": "traktWatchlist.outgoing",
  "home-assistant.publish": "mqttSettings.publish",
  "music.playlist-publish": "musicPlaylists.publish",
  "music.playlist-sweep": "musicPlaylists.managed",
  "music.playlists-sweep": "musicPlaylists.managed",
  "music.playlist-observe": "musicPlaylists.review",
  "comics.creators-index": "comicCreators.index",
  "music.play-counts-refresh": "heldBack.type.musicCountRefresh",
  "audiobooks.audio-analyze": "heldBack.type.audiobookAudioInspect",
  "acquire.search": "heldBack.type.search",
  "series.search": "heldBack.type.search",
  "series.search-recover": "heldBack.type.search",
  "hunt.tick": "heldBack.type.wanted",
  "monitor.tick": "heldBack.type.wanted",
  "monitor.backfill": "heldBack.type.wanted",
  "rss.sync": "heldBack.type.rss",
  "downloads.poll": "heldBack.type.downloads",
  "downloads.observe": "heldBack.type.downloads",
  "import.grab": "heldBack.type.import",
  "import.sweep-interrupted": "heldBack.type.import",
  "lists.sync": "heldBack.type.lists",
  "backup.create": "heldBack.type.backup",
  "recycle.purge": "heldBack.type.cleanup",
  "retention.prune": "heldBack.type.cleanup",
  "representation.retention.prune": "heldBack.type.cleanup",
  "torrent.retire": "heldBack.type.cleanup",
  "library.scan-existing": "heldBack.type.scan",
  "library.scan-sweep": "heldBack.type.scan",
  "workbench.scan": "heldBack.type.scan",
  "cleanup.observe-weekly": "heldBack.type.cleanupAdvice",
  "periodicals.archive-retention": "heldBack.type.periodicalArchive",
  "download-clients.vpn-observe": "heldBack.type.clientNetworkObserve",
  "download-clients.speed-mode": "heldBack.type.clientSpeedMode",
  "library.scan": { label: "heldBack.type.scan", historyLabel: "historyType.libraryScan" },
  "comics.library-scan": "heldBack.type.scan",
  "comics.adopt": "heldBack.type.scan",
  "library.integrity": "heldBack.type.scan",
  "series.sync-episodes": {
    label: "historyType.syncEpisodes",
    historyLabel: "historyType.syncEpisodes",
  },
  "series.refresh-sweep": {
    label: "historyType.refreshSweep",
    historyLabel: "historyType.refreshSweep",
  },
  "library.enrich": { label: "heldBack.type.metadata", historyLabel: "historyType.enrich" },
  "library.renamed": { label: "heldBack.type.rename", historyLabel: "historyType.renamed" },
  "audiobooks.m4b": "ux.label.m4bConversion",
};

const PREFIX: [string, MessageKey][] = [
  ["library.rename", "heldBack.type.rename"],
  ["library.enrich", "heldBack.type.metadata"],
  ["books.enrich", "heldBack.type.metadata"],
  ["subtitles.", "heldBack.type.subtitles"],
  ["music.", "heldBack.type.music"],
  ["podcasts.", "heldBack.type.podcasts"],
  ["periodicals.", "heldBack.type.podcasts"],
  ["ownership.", "heldBack.type.ownership"],
];

const BY_EFFECT: Record<string, MessageKey> = {
  ACQUISITION: "heldBack.effect.acquisition",
  FILESYSTEM_WRITE: "heldBack.effect.fileWrite",
  FILESYSTEM_DESTRUCTIVE: "heldBack.effect.fileRemove",
  EXTERNAL_MUTATION: "heldBack.effect.external",
  CONFIG_MUTATION: "heldBack.effect.database",
  DB_MUTATE: "heldBack.effect.database",
  SCHEDULE: "heldBack.effect.schedule",
};

/** One job vocabulary for operational surfaces. Unknown identifiers stay intact as evidence. */
function jobTypeLabelKey(
  type: string,
  context: "current" | "history" = "current"
): MessageKey | null {
  const exact = Object.hasOwn(EXACT, type) ? EXACT[type] : undefined;
  if (exact && typeof exact !== "string")
    return context === "history" ? exact.historyLabel : exact.label;
  return exact ?? PREFIX.find(([start]) => type.startsWith(start))?.[1] ?? null;
}

export function jobTypeLabel(type: string, context: "current" | "history" = "current"): string {
  const key = jobTypeLabelKey(type, context);
  return key ? t(key) : type;
}

/** Only the original routine history families collapse; readable names do not imply routine work. */
export function isRoutineHistoryJob(type: string): boolean {
  const entry = Object.hasOwn(EXACT, type) ? EXACT[type] : undefined;
  return entry !== undefined && typeof entry !== "string";
}

/**
 * The readable name of a held-back group: a known job type first, then its family, then what kind
 * of effect it would have had. Never the raw job type alone.
 */
export function heldBackLabelKey(
  group: Pick<HeldBackGroup, "kind" | "jobType" | "effectClass">
): MessageKey {
  if (group.kind === "acquire") return "heldBack.kind.acquire";
  if (group.kind === "import") return "heldBack.type.import";
  const type = group.jobType ?? "";
  const known = jobTypeLabelKey(type);
  if (known) return known;
  return (group.effectClass && BY_EFFECT[group.effectClass]) || "heldBack.type.other";
}

/** Only a well-formed answer counts; anything else stays unknown (never shown as "nothing held"). */
export function isHeldBackSummary(value: unknown): value is HeldBackSummary {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.since === "string" &&
    Number.isFinite(Date.parse(v.since)) &&
    typeof v.total === "number" &&
    Number.isInteger(v.total) &&
    v.total >= 0 &&
    Array.isArray(v.groups) &&
    v.groups.every(
      (g) =>
        !!g &&
        typeof g === "object" &&
        typeof (g as HeldBackGroup).count === "number" &&
        ["job", "acquire", "import"].includes((g as HeldBackGroup).kind)
    )
  );
}

/** SN118: one held-back action (GET /events/held-back/items). */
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

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/** A defensive read of the list; null = the answer is not usable (shown as unknown, never as empty). */
export function readHeldBackItems(
  value: unknown
): { since: string; items: HeldBackItem[]; truncated: boolean } | null {
  const v = value as { since?: unknown; items?: unknown; truncated?: unknown } | null;
  if (!v || typeof v.since !== "string" || !Array.isArray(v.items)) return null;
  const items = v.items.flatMap((raw): HeldBackItem[] => {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r.id !== "string" || typeof r.occurredAt !== "string") return [];
    if (r.kind !== "job" && r.kind !== "acquire" && r.kind !== "import") return [];
    const href = text(r.href);
    return [
      {
        id: r.id,
        occurredAt: r.occurredAt,
        kind: r.kind,
        jobType: text(r.jobType),
        effectClass: text(r.effectClass),
        reason: text(r.reason),
        mode: text(r.mode),
        resourceRef: text(r.resourceRef),
        title: text(r.title),
        href: href && href.startsWith("/") && !href.startsWith("//") ? href : null,
      },
    ];
  });
  return { since: v.since, items, truncated: v.truncated === true };
}
