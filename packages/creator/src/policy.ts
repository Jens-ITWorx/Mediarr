import type { ContentKind } from "./extractor.js";

/**
 * Creator source policy + deterministic EFFECTIVE-policy resolution. A media item may belong to a
 * channel AND several playlists; each source carries its own policy. The effective action for the
 * item is the MOST PERMISSIVE acquire intent across its memberships (never last-source-wins), and
 * the resolution records WHICH source decided and why — so the Effective Policy Inspector can say
 * "acquired because playlist Homelab → auto-acquire (channel default: review only)".
 */

export type FutureMode = "discover" | "review" | "auto" | "auto-filtered" | "paused";
export type InitialHistoryKind = "future-only" | "review" | "newest" | "since" | "all" | "filtered";
export type KindRule = "auto" | "review" | "ignore";
export type MediaAction = "auto-acquire" | "review" | "discover" | "ignore";

export interface CreatorFilter {
  requireKnownMetadata?: boolean;
  typeExcludes?: string[];
  titleIncludes?: string[];
  titleExcludes?: string[];
  descriptionIncludes?: string[];
  descriptionExcludes?: string[];
  minDurationSeconds?: number;
  maxDurationSeconds?: number;
  sinceDate?: string;
  contentKinds?: ContentKind[]; // if set, only these kinds pass
  language?: string;
  excludeLive?: boolean;
}

export interface CreatorSourcePolicy {
  futureMode: FutureMode;
  initialHistory: { kind: InitialHistoryKind; count?: number; sinceDate?: string };
  /** per content-kind override (videos: auto, shorts: ignore, livestreams: review) */
  contentKinds?: Partial<Record<ContentKind, KindRule>>;
  filter?: CreatorFilter;
  representationProfileId?: string | null;
  policyVersion?: string;
  /** "on": re-acquire an item when a better format than the file holds appears (TODO 16) */
  upgrades?: "off" | "on";
  /**
   * Retention (TODO 334): keep only the newest N downloaded items and/or items published within
   * the last N days; older ones are recycled (journaled, tombstoned so they are not re-acquired).
   * Absent or both null: keep everything.
   */
  retention?: { keepLatest: number | null; maxAgeDays: number | null };
  /**
   * Livestreams (TODO 347): "final-vod" (default) waits for the finished VOD; "record" records a
   * stream that is live now from its start, so a stream later removed is still kept.
   */
  liveArchival?: "final-vod" | "record";
  /**
   * OM120: extras kept next to each download. Absent means the long-standing default: no
   * subtitles and no separate description file. Chapters always travel in the info JSON.
   */
  extras?: CreatorSourceExtras;
}

export interface CreatorSourceExtras {
  subtitles: boolean;
  description: boolean;
}

/** OM120: the download asset request for a source's extras choice. */
export function creatorDownloadAssets(extras: CreatorSourceExtras | null | undefined): {
  infoJson: true;
  thumbnail: true;
  nfo: true;
  chapters: true;
  subtitles: string[];
  description: boolean;
} {
  return {
    infoJson: true,
    thumbnail: true,
    nfo: true,
    // Chapters are part of the info JSON the download always writes.
    chapters: true,
    // Every published subtitle track, never the live-chat replay.
    subtitles: extras?.subtitles ? ["all", "-live_chat"] : [],
    description: extras?.description === true,
  };
}

/** Reads a stored extras value defensively; anything else is the default. */
export function readCreatorSourceExtras(value: unknown): CreatorSourceExtras | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  return { subtitles: raw.subtitles === true, description: raw.description === true };
}

export interface MediaLike {
  title: string;
  description?: string | null;
  durationSeconds: number | null;
  publishedAt: string | null;
  contentKind: ContentKind;
  language?: string | null;
  liveStatus?: string | null;
}

const ACTION_RANK: Record<MediaAction, number> = {
  ignore: 0,
  discover: 1,
  review: 2,
  "auto-acquire": 3,
};

/** Whether a media passes a source's filter. Returns the concrete failing reason when it does not. */
export function passesCreatorFilter(
  media: MediaLike,
  filter: CreatorFilter | undefined
): { ok: boolean; reason?: string } {
  if (!filter) return { ok: true };
  if (
    filter.requireKnownMetadata &&
    (filter.minDurationSeconds != null || filter.maxDurationSeconds != null) &&
    media.durationSeconds == null
  )
    return { ok: false, reason: "duration unavailable for filter" };
  if (filter.requireKnownMetadata && filter.sinceDate && !media.publishedAt)
    return { ok: false, reason: "publish date unavailable for filter" };
  if (filter.typeExcludes?.includes(media.contentKind))
    return { ok: false, reason: `type ${media.contentKind} excluded` };
  const title = media.title.toLowerCase();
  const desc = (media.description ?? "").toLowerCase();
  if (filter.contentKinds && !filter.contentKinds.includes(media.contentKind))
    return { ok: false, reason: `content kind ${media.contentKind} not in filter` };
  if (filter.excludeLive && (media.liveStatus === "is_live" || media.liveStatus === "is_upcoming"))
    return { ok: false, reason: "live/upcoming excluded" };
  if (filter.titleExcludes?.some((x) => title.includes(x.toLowerCase())))
    return { ok: false, reason: "title excluded" };
  if (
    filter.titleIncludes?.length &&
    !filter.titleIncludes.some((x) => title.includes(x.toLowerCase()))
  )
    return { ok: false, reason: "title not included" };
  if (filter.descriptionExcludes?.some((x) => desc.includes(x.toLowerCase())))
    return { ok: false, reason: "description excluded" };
  if (
    filter.descriptionIncludes?.length &&
    !filter.descriptionIncludes.some((x) => desc.includes(x.toLowerCase()))
  )
    return { ok: false, reason: "description not included" };
  if (
    filter.minDurationSeconds != null &&
    media.durationSeconds != null &&
    media.durationSeconds < filter.minDurationSeconds
  )
    return { ok: false, reason: `shorter than ${filter.minDurationSeconds}s` };
  if (
    filter.maxDurationSeconds != null &&
    media.durationSeconds != null &&
    media.durationSeconds > filter.maxDurationSeconds
  )
    return { ok: false, reason: `longer than ${filter.maxDurationSeconds}s` };
  if (filter.sinceDate && media.publishedAt && media.publishedAt < filter.sinceDate)
    return { ok: false, reason: "before since-date" };
  if (filter.language && media.language && media.language !== filter.language)
    return { ok: false, reason: `language ${media.language} != ${filter.language}` };
  return { ok: true };
}

/** The action a SINGLE source's policy assigns to a media item (future-mode + kind rule + filter). */
export function actionForSource(
  policy: CreatorSourcePolicy,
  media: MediaLike
): { action: MediaAction; reason: string } {
  if (policy.futureMode === "paused") return { action: "ignore", reason: "source paused" };
  const kindRule = policy.contentKinds?.[media.contentKind];
  if (kindRule === "ignore")
    return { action: "ignore", reason: `${media.contentKind} set to ignore` };

  const filterPass = passesCreatorFilter(media, policy.filter);
  const base: MediaAction =
    policy.futureMode === "discover"
      ? "discover"
      : policy.futureMode === "review"
        ? "review"
        : "auto-acquire";

  // per-kind override can downgrade auto → review
  let action = base;
  if (kindRule === "review" && ACTION_RANK[action] > ACTION_RANK.review) action = "review";

  if (
    (policy.futureMode === "auto-filtered" || (policy.futureMode === "auto" && policy.filter)) &&
    action === "auto-acquire" &&
    !filterPass.ok
  ) {
    // filtered-out under auto-filtered → still discovered, not acquired (persisted, not re-hunted)
    return { action: "discover", reason: `filtered out: ${filterPass.reason}` };
  }
  return {
    action,
    reason: filterPass.ok
      ? `future mode ${policy.futureMode}`
      : `future mode ${policy.futureMode} (filter noted: ${filterPass.reason})`,
  };
}

export interface SourceMembershipPolicy {
  sourceId: string;
  sourceKind: string; // channel|playlist|manual
  label?: string;
  policy: CreatorSourcePolicy;
}

export interface EffectivePolicy {
  action: MediaAction;
  decidedBySourceId: string | null;
  explanation: {
    sourceId: string;
    sourceKind: string;
    label?: string;
    action: MediaAction;
    reason: string;
  }[];
}

/**
 * Deterministic effective policy across ALL of a media item's source memberships: the strongest
 * acquire intent wins (auto-acquire > review > discover > ignore). Ties break by source kind
 * (playlist over channel — an explicit playlist choice is more specific), then by sourceId for
 * total determinism. Never last-source-wins.
 */
export function resolveEffectivePolicy(
  media: MediaLike,
  memberships: SourceMembershipPolicy[]
): EffectivePolicy {
  const explanation = memberships.map((m) => {
    const { action, reason } = actionForSource(m.policy, media);
    return {
      sourceId: m.sourceId,
      sourceKind: m.sourceKind,
      ...(m.label ? { label: m.label } : {}),
      action,
      reason,
    };
  });
  if (explanation.length === 0) return { action: "ignore", decidedBySourceId: null, explanation };
  const kindRank = (k: string): number =>
    k === "manual" ? 3 : k === "playlist" ? 2 : k === "channel" ? 1 : 0;
  const winner = explanation.slice().sort((a, b) => {
    const ar = ACTION_RANK[a.action] - ACTION_RANK[b.action];
    if (ar !== 0) return ar > 0 ? -1 : 1;
    const kr = kindRank(a.sourceKind) - kindRank(b.sourceKind);
    if (kr !== 0) return kr > 0 ? -1 : 1;
    return a.sourceId < b.sourceId ? -1 : 1;
  })[0]!;
  return { action: winner.action, decidedBySourceId: winner.sourceId, explanation };
}
