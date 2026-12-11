/** FE049 / ST078 — media server live sessions and root-folder coverage as the API returns them. */
export interface LiveSession {
  user: string | null;
  player: string | null;
  title: string | null;
  grandparentTitle: string | null;
  state: "playing" | "paused" | "buffering" | null;
  decision: "direct-play" | "direct-stream" | "transcode" | null;
  resolution: string | null;
  bitrateKbps: number | null;
  reasons: string[];
  video: { from: string | null; to: string | null; transcoded: boolean } | null;
  audio: { from: string | null; to: string | null; transcoded: boolean } | null;
  subtitlesBurnedIn: boolean;
  titleHidden: boolean;
}

export interface RootCoverageRow {
  path: string;
  domain: string | null;
  label: string | null;
  state: "covered" | "partial" | "unlinked";
  libraries: { id: string; name: string; kind: string | null; kindMismatch: boolean }[];
}

export interface RootCoverageReport {
  kind: string;
  mappings: number;
  roots: RootCoverageRow[];
  otherLibraries: { id: string; name: string; kind: string | null }[];
  noOverlap: boolean;
  /** FE081: proposed path mappings for unlinked roots (absent on older servers) */
  suggestions?: { serverPath: string; mediarrPath: string; roots: string[]; sharedTail: string }[];
}

/** FE081: the proposals worth showing — only well-formed ones, at most five. */
export function mappingSuggestions(report: Pick<RootCoverageReport, "suggestions">) {
  return (report.suggestions ?? [])
    .filter((entry) => typeof entry.serverPath === "string" && typeof entry.mediarrPath === "string" && Array.isArray(entry.roots) && entry.roots.length > 0)
    .slice(0, 5);
}

/** One explanation line: an i18n key plus its values. */
export interface Explanation {
  key: string;
  vars?: Record<string, string>;
}

/** Jellyfin/Emby reason codes Mediarr explains in words; any other code is shown as-is. */
export const KNOWN_TRANSCODE_REASONS = [
  "ContainerNotSupported",
  "VideoCodecNotSupported",
  "AudioCodecNotSupported",
  "SubtitleCodecNotSupported",
  "AudioChannelsNotSupported",
  "VideoResolutionNotSupported",
  "VideoBitDepthNotSupported",
  "VideoRangeTypeNotSupported",
  "VideoProfileNotSupported",
  "VideoLevelNotSupported",
  "ContainerBitrateExceedsLimit",
  "VideoBitrateNotSupported",
  "AudioBitrateNotSupported",
] as const;

/**
 * Why this session transcodes, only from what the server reported: its own reason codes
 * (Jellyfin/Emby) and otherwise which streams it converts (Plex). Empty for direct play, and
 * a single "not reported" line when the server transcodes without saying why.
 */
export function transcodeExplanation(session: LiveSession): Explanation[] {
  if (session.decision !== "transcode" && session.decision !== "direct-stream") return [];
  const lines: Explanation[] = [];
  const known = new Set<string>(KNOWN_TRANSCODE_REASONS);
  for (const reason of session.reasons)
    lines.push(known.has(reason) ? { key: `mediaServerLive.reason.${reason}` } : { key: "mediaServerLive.reason.other", vars: { code: reason } });
  if (session.reasons.length === 0) {
    if (session.video?.transcoded)
      lines.push({ key: "mediaServerLive.convert.video", vars: { from: session.video.from ?? "?", to: session.video.to ?? "?" } });
    if (session.audio?.transcoded)
      lines.push({ key: "mediaServerLive.convert.audio", vars: { from: session.audio.from ?? "?", to: session.audio.to ?? "?" } });
    if (session.subtitlesBurnedIn) lines.push({ key: "mediaServerLive.convert.subtitles" });
    if (session.decision === "direct-stream" && lines.length === 0) lines.push({ key: "mediaServerLive.convert.container" });
  }
  if (lines.length === 0) lines.push({ key: "mediaServerLive.reason.notReported" });
  return lines;
}

/** Counts for the coverage summary line. */
export function coverageSummary(report: Pick<RootCoverageReport, "roots">): { covered: number; partial: number; unlinked: number; mismatched: number } {
  return {
    covered: report.roots.filter((root) => root.state === "covered").length,
    partial: report.roots.filter((root) => root.state === "partial").length,
    unlinked: report.roots.filter((root) => root.state === "unlinked").length,
    mismatched: report.roots.filter((root) => root.libraries.some((library) => library.kindMismatch)).length,
  };
}

/** "Series · Episode" or just the title; null when the title is withheld or unknown. */
export function sessionTitle(session: Pick<LiveSession, "title" | "grandparentTitle" | "titleHidden">): string | null {
  if (session.titleHidden || !session.title) return null;
  return session.grandparentTitle ? `${session.grandparentTitle} · ${session.title}` : session.title;
}
