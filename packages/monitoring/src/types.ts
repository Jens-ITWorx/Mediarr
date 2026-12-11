import type { MonitoringMode } from "@mediarr/database";

/**
 * MonitorProvider contract (M26). A provider knows how to DISCOVER items for a recurring source
 * (RSS feed, YouTube channel, artist release feed, comic series schedule, ...). It is stateless
 * about scheduling — the MonitorEngine owns the durable cursor, modes, policy and acquisition.
 * This is what a Podcast/YouTube/artist adapter implements; everything else is reused.
 */

/** A stable, provider-native item. `externalId` MUST be durable (GUID/enclosure/video id). */
export interface DiscoveredItem {
  externalId: string;
  title: string;
  /** ISO 8601 publish/air date when known — used for since-date filters and ordering */
  publishedAt?: string | null;
  /** arbitrary provider payload (duration, type, enclosure url, season, etc.) — filtered on */
  metadata?: Record<string, unknown>;
}

/** Durable checkpoint the engine persists between polls. Providers may read/return it. */
export interface MonitorCursor {
  /** Provider paging offset for an independent historical walk. */
  offset?: number;
  /** the newest external id we have already processed */
  lastExternalId?: string | null;
  /** the newest published date we have already processed */
  lastPublishedAt?: string | null;
}

export interface DiscoverRequest {
  /** Providers may hydrate only metadata required to evaluate explicit filters. */
  requiredMetadata?: ("publishedAt" | "durationSeconds" | "formatDetails")[];
  locator: string;
  cursor: MonitorCursor | null;
  /** "future" = items newer than the cursor; "backfill" = older items (history walk) */
  direction: "future" | "backfill";
  /** soft cap on items to return this call */
  limit: number;
  /** the source's own policy (provider-specific constraints such as a generic site family) */
  policy?: Record<string, unknown>;
}

export interface DiscoverResult {
  items: DiscoveredItem[];
  /** the advanced cursor after these items (engine persists it) */
  cursor: MonitorCursor;
  /** provider-reported rate-limit hint: earliest next poll (ISO) */
  nextPollAfter?: string | null;
}

export interface MonitorProvider {
  readonly key: string;
  /** source kinds this provider serves (series|podcast|youtube-channel|...) */
  readonly kinds: string[];
  discover(request: DiscoverRequest): Promise<DiscoverResult>;
}

/**
 * Filters applied uniformly across domains (title/type/duration/date/etc.). A provider surfaces
 * fields in `DiscoveredItem.metadata`; the engine matches generically so every domain shares one
 * filter implementation instead of bespoke logic.
 */
export interface MonitorFilter {
  /** Explicit filters must not treat unknown metadata as a successful match. Opt-in for compatibility. */
  requireKnownMetadata?: boolean;
  /** case-insensitive substrings a title must NOT contain (e.g. "Podcast", "Shorts") */
  titleExcludes?: string[];
  /** case-insensitive substrings a title MUST contain (any of) */
  titleIncludes?: string[];
  /** minimum duration in seconds (metadata.durationSeconds) */
  minDurationSeconds?: number;
  /** maximum duration in seconds */
  maxDurationSeconds?: number;
  /** metadata.type values to exclude (e.g. "livestream", "short", "premiere") */
  typeExcludes?: string[];
  /** only items published on/after this ISO date */
  sinceDate?: string;
  /**
   * Format-level filters (creator media, master TODO 315). They need probed item details
   * (metadata.tags, maxHeight, hdr, videoCodecs, language); unknown details never pass.
   */
  tagsInclude?: string[];
  tagsExclude?: string[];
  /** at least one video format of this height or higher must be offered */
  minHeight?: number;
  /** an HDR format must be offered */
  requireHdr?: boolean;
  /** codec families accepted (any offered format), e.g. "av01", "vp9", "avc1" */
  videoCodecs?: string[];
  /** ISO language code the item must declare */
  language?: string;
}

/** Whether a filter uses format-level details that only a per-item probe provides. */
export function needsFormatDetails(filter: MonitorFilter): boolean {
  return Boolean(
    filter.tagsInclude?.length ||
    filter.tagsExclude?.length ||
    filter.minHeight != null ||
    filter.requireHdr ||
    filter.videoCodecs?.length ||
    filter.language
  );
}

/** Backfill is a SEPARATE concept from future monitoring (owner requirement). */
export type BackfillMode = (
  | { kind: "none" }
  | { kind: "newest"; count: number }
  | { kind: "since"; date: string }
  | { kind: "all" }
) & { mode?: MonitoringMode; filter?: MonitorFilter };

export interface BackfillState {
  request: BackfillMode;
  /** cursor for the history walk (independent of the future cursor) */
  cursor: MonitorCursor | null;
  processed: number;
  done: boolean;
}

/** How the engine ACTS on a discovered item, derived from the source's monitoring mode. */
export type ItemAction = "record" | "review" | "acquire" | "skip";

export function actionForMode(mode: MonitoringMode): ItemAction {
  switch (mode) {
    case "discover_only":
      return "record";
    case "review":
      return "review";
    case "future_only":
    case "auto_future":
    case "future_filtered":
      return "acquire";
    case "paused":
      return "skip";
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

/** Generic filter match — the same logic for every domain. */
export function passesFilter(
  item: DiscoveredItem,
  filter: MonitorFilter
): { ok: boolean; reason?: string } {
  const title = item.title.toLowerCase();
  const meta = item.metadata ?? {};
  if (
    filter.requireKnownMetadata &&
    (filter.minDurationSeconds != null || filter.maxDurationSeconds != null) &&
    (meta.durationSeconds == null || !Number.isFinite(Number(meta.durationSeconds)))
  )
    return { ok: false, reason: "duration unavailable for filter" };
  if (filter.requireKnownMetadata && filter.sinceDate && !item.publishedAt)
    return { ok: false, reason: "publish date unavailable for filter" };
  if (filter.titleExcludes?.some((x) => title.includes(x.toLowerCase())))
    return { ok: false, reason: "title excluded" };
  if (
    filter.titleIncludes &&
    filter.titleIncludes.length > 0 &&
    !filter.titleIncludes.some((x) => title.includes(x.toLowerCase()))
  )
    return { ok: false, reason: "title not included" };
  const duration = Number(meta.durationSeconds);
  if (
    filter.minDurationSeconds != null &&
    Number.isFinite(duration) &&
    duration < filter.minDurationSeconds
  )
    return { ok: false, reason: `shorter than ${filter.minDurationSeconds}s` };
  if (
    filter.maxDurationSeconds != null &&
    Number.isFinite(duration) &&
    duration > filter.maxDurationSeconds
  )
    return { ok: false, reason: `longer than ${filter.maxDurationSeconds}s` };
  const type = typeof meta.type === "string" ? meta.type : null;
  if (type && filter.typeExcludes?.includes(type))
    return { ok: false, reason: `type ${type} excluded` };
  if (filter.sinceDate && item.publishedAt && item.publishedAt < filter.sinceDate)
    return { ok: false, reason: "before since-date" };
  const live = meta.liveStatus === "is_upcoming" || meta.liveStatus === "is_live";
  // Upcoming/live streams have no final formats yet; the final-VOD lifecycle takes them.
  if (needsFormatDetails(filter) && !live) {
    const tags = Array.isArray(meta.tags)
      ? (meta.tags as unknown[])
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.toLowerCase())
      : null;
    if ((filter.tagsInclude?.length || filter.tagsExclude?.length) && tags === null)
      return { ok: false, reason: "tags unavailable for filter" };
    if (filter.tagsExclude?.some((tag) => tags!.includes(tag.toLowerCase())))
      return { ok: false, reason: "tag excluded" };
    if (
      filter.tagsInclude?.length &&
      !filter.tagsInclude.some((tag) => tags!.includes(tag.toLowerCase()))
    )
      return { ok: false, reason: "no included tag" };
    const height = Number(meta.maxHeight);
    if (filter.minHeight != null && !(Number.isFinite(height) && height >= filter.minHeight))
      return {
        ok: false,
        reason: Number.isFinite(height)
          ? `best format ${height}p below ${filter.minHeight}p`
          : "formats unavailable for filter",
      };
    if (filter.requireHdr && meta.hdr !== true)
      return {
        ok: false,
        reason: meta.hdr === false ? "no HDR format" : "formats unavailable for filter",
      };
    if (filter.videoCodecs?.length) {
      const codecs = Array.isArray(meta.videoCodecs)
        ? (meta.videoCodecs as unknown[]).filter(
            (codec): codec is string => typeof codec === "string"
          )
        : null;
      if (!codecs) return { ok: false, reason: "formats unavailable for filter" };
      const family: Record<string, string[]> = {
        vp9: ["vp9", "vp09"],
        vp09: ["vp9", "vp09"],
        avc1: ["avc1", "h264"],
        av01: ["av01"],
        hev1: ["hev1", "hvc1", "hevc"],
        hvc1: ["hev1", "hvc1", "hevc"],
      };
      const prefixes = filter.videoCodecs.flatMap((wanted) => family[wanted.toLowerCase()] ?? [wanted.toLowerCase()]);
      if (!codecs.some((codec) => prefixes.some((prefix) => codec.toLowerCase().startsWith(prefix))))
        return { ok: false, reason: `no ${filter.videoCodecs.join("/")} format` };
    }
    if (filter.language) {
      const language = typeof meta.language === "string" ? meta.language.toLowerCase() : null;
      if (!language) return { ok: false, reason: "language unavailable for filter" };
      if (language.split("-")[0] !== filter.language.toLowerCase().split("-")[0])
        return { ok: false, reason: `language ${language} is not ${filter.language}` };
    }
  }
  return { ok: true };
}
