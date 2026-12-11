/**
 * Generic ExtractorProvider — the reusable seam for creator/web-media extraction. yt-dlp is the
 * FIRST implementation, not the model: nothing here is YouTube-specific, and no
 * `if (provider === "youtube")` leaks into core services. An extractor knows how to: report its
 * runtime (version/capabilities/health), list a channel/playlist's items (lightweight discovery),
 * probe one item's metadata, and download one item to a controlled staging area with a resolved
 * format. Every failure is CLASSIFIED so the monitor engine can retry transient errors and durably
 * mark permanent ones (deleted/private) instead of hammering them forever.
 */

export type ExtractorFailureKind =
  | "temporarily-unavailable"
  | "auth-required"
  | "deleted"
  | "geo-restricted"
  | "age-restricted"
  | "rate-limited"
  | "po-token-required"
  | "extractor-unsupported"
  | "extractor-regression"
  | "download-interrupted"
  | "media-validation-failed"
  | "unknown";

/** Whether a classified failure is worth retrying (transient) or is a durable permanent state. */
export function isTransient(kind: ExtractorFailureKind): boolean {
  return (
    kind === "temporarily-unavailable" ||
    kind === "rate-limited" ||
    kind === "download-interrupted" ||
    kind === "po-token-required"
  );
}

export class ExtractorError extends Error {
  constructor(
    readonly kind: ExtractorFailureKind,
    message: string,
    readonly detail?: string
  ) {
    super(message);
    this.name = "ExtractorError";
  }
}

/** Classifies raw extractor stderr into a stable failure kind (never "yt-dlp failed" catch-all). */
export function classifyExtractorError(
  stderr: string,
  exitCode: number | null
): ExtractorFailureKind {
  const s = stderr.toLowerCase();
  if (/private video|sign in to confirm|login required|members-only|join this channel/.test(s))
    return "auth-required";
  if (
    /removed by the uploader|video unavailable.*(removed|deleted)|account.*terminated|no longer available/.test(
      s
    )
  )
    return "deleted";
  if (/not available in your country|geo|blocked in your country/.test(s)) return "geo-restricted";
  if (/age.?restricted|confirm your age|inappropriate for some users/.test(s))
    return "age-restricted";
  if (/http error 429|too many requests|rate.?limit/.test(s)) return "rate-limited";
  if (/po.?token|proof of origin|potoken/.test(s)) return "po-token-required";
  if (/unsupported url|no video formats|is not a valid url|unable to extract/.test(s))
    return "extractor-unsupported";
  if (/interrupted|connection reset|read timed out|incomplete|partial file/.test(s))
    return "download-interrupted";
  if (/temporarily unavailable|try again later|service unavailable|http error 5\d\d/.test(s))
    return "temporarily-unavailable";
  if (/extractor.*(broke|changed|regression)|unable to download webpage.*json/.test(s))
    return "extractor-regression";
  return exitCode === 0 ? "unknown" : "temporarily-unavailable";
}

export type ContentKind =
  "video" | "short" | "livestream" | "vod" | "premiere" | "audio" | "clip" | "unknown";

/** Lightweight discovery item (flat listing — no heavy per-item extraction). */
export interface DiscoveredMedia {
  providerMediaId: string; // stable provider id (e.g. YouTube video id)
  title: string;
  url: string;
  publishedAt: string | null;
  durationSeconds: number | null;
  /** provider-declared kind where available — NEVER inferred purely from duration */
  contentKind: ContentKind;
  liveStatus: "none" | "is_upcoming" | "is_live" | "was_live" | "post_live" | null;
  channelId: string | null;
  channelName: string | null;
  thumbnailUrl: string | null;
  /** probed format-level details (only when a filter needs them) */
  tags?: string[];
  maxHeight?: number | null;
  hdr?: boolean | null;
  videoCodecs?: string[];
  language?: string | null;
}

/** A candidate download format the extractor advertises (evidence — the file is the truth). */
export interface FormatCandidate {
  formatId: string;
  ext: string | null;
  vcodec: string | null;
  acodec: string | null;
  height: number | null;
  fps: number | null;
  hdr: string | null;
  filesizeBytes: number | null;
  audioOnly: boolean;
}

export interface ItemMetadata {
  providerMediaId: string;
  title: string;
  description: string | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  contentKind: ContentKind;
  liveStatus: DiscoveredMedia["liveStatus"];
  channelId: string | null;
  channelName: string | null;
  channelHandle: string | null;
  playlistIds: string[];
  tags: string[];
  language: string | null;
  formats: FormatCandidate[];
  subtitles: string[]; // available subtitle languages
  autoSubtitles: string[];
  chapters: { start: number; title: string }[];
  thumbnailUrl: string | null;
}

export interface ExtractorCapabilities {
  reachable: boolean;
  version: string | null;
  supportsFlatPlaylist: boolean;
  supportsFormatSelection: boolean;
  supportsSubtitles: boolean;
  supportsSponsorBlock: boolean;
  detail?: string;
}

/** Auth material an extraction may use (resolved from the secure credential model, never logged). */
export interface ExtractorAuth {
  /** path to a cookies file (secret-managed) */
  cookiesFile?: string;
  /** PO Token provider base URL / config reference */
  poTokenProvider?: string;
}

export interface DownloadRequest {
  url: string;
  /** record a stream that is live now from its start (TODO 347); the call lasts as long as the stream */
  live?: boolean;
  /** the resolved yt-dlp/extractor format selector produced by translating a representation policy */
  formatSelector: string;
  stagingDir: string;
  auth?: ExtractorAuth;
  assets?: {
    thumbnail?: boolean;
    description?: boolean;
    infoJson?: boolean;
    subtitles?: string[];
    autoSubtitles?: boolean;
    chapters?: boolean;
    sponsorBlock?: boolean;
    /** a media-server NFO written by Mediarr (not the extractor) next to the file */
    nfo?: boolean;
  };
}

export interface DownloadResult {
  mediaFile: string; // path in the staging area
  sidecars: { kind: string; path: string }[];
  selectedFormatId: string | null;
  extractorVersion: string | null;
}

/** The generic extractor contract every implementation (yt-dlp, future runtimes) satisfies. */
export interface ExtractorProvider {
  readonly key: string;
  capabilities(): Promise<ExtractorCapabilities>;
  /** flat, lightweight listing of a channel/playlist's items */
  listSource(
    sourceUrl: string,
    opts?: { limit?: number; offset?: number; auth?: ExtractorAuth }
  ): Promise<DiscoveredMedia[]>;
  /** deeper single-item metadata (only when policy evaluation needs it — respects budgets) */
  probe(url: string, opts?: { auth?: ExtractorAuth }): Promise<ItemMetadata>;
  download(request: DownloadRequest): Promise<DownloadResult>;
  /** channel/playlist artwork URLs (avatar and banner), when the extractor can read them */
  sourceArtwork?(sourceUrl: string): Promise<SourceArtwork>;
}

export interface SourceArtwork {
  avatarUrl: string | null;
  bannerUrl: string | null;
}
