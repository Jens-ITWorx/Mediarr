import { createHash } from "node:crypto";
import path from "node:path";
import { ExtractorError, type ExtractorProvider, type ItemMetadata } from "@mediarr/creator";
import {
  assertSafeUrl,
  BlockedTargetError,
  HttpRequestError,
  type HttpRequester,
} from "@mediarr/networking";

/**
 * Direct media URLs (master TODO 97 / 307): a plain https link to one video or audio file is
 * acquired through the SafeHttpClient (SSRF guard, bounded size, Range/If-Range resume) instead of
 * an extractor. It plugs into the normal creator pipeline, so Media Truth, journaled import, naming
 * and the NFO apply unchanged. No LAN exemptions: the URL comes from the user, not from a trusted
 * download client.
 */
export const DIRECT_PROVIDER = "direct";
const VIDEO = new Set([".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".ts"]);
const AUDIO = new Set([".mp3", ".m4a", ".m4b", ".aac", ".flac", ".ogg", ".oga", ".opus", ".wav"]);
const SERVED = /^(video|audio)\/|^application\/(octet-stream|ogg|x-matroska|mp4)$/i;
const MAX_BYTES = 16 * 1024 * 1024 * 1024;

/** A URL whose path names a media file Mediarr can fetch directly, or null. */
export function resolveDirectMediaUrl(
  raw: string
): { url: string; kind: "video" | "audio"; id: string; title: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  const extension = path.posix.extname(url.pathname).toLowerCase();
  const kind = VIDEO.has(extension) ? "video" : AUDIO.has(extension) ? "audio" : null;
  if (!kind) return null;
  url.hash = "";
  const normalized = url.toString();
  let name = path.posix.basename(url.pathname, extension);
  try {
    name = decodeURIComponent(name);
  } catch {
    // malformed percent-encoding: keep the raw name
  }
  const base = name.replace(/[_.]+/g, " ").trim();
  return {
    url: normalized,
    kind,
    id: createHash("sha256").update(normalized).digest("hex").slice(0, 24),
    title: base || url.hostname,
  };
}

/** Literal private/loopback targets are refused before anything is recorded (DNS is re-checked on connect). */
export function isPublicMediaTarget(url: string): boolean {
  try {
    const parsed = new URL(url);
    assertSafeUrl(parsed, { allowPrivateHosts: [] });
    const host = parsed.hostname.toLowerCase();
    return host !== "localhost" && !host.endsWith(".localhost") && host.includes(".");
  } catch {
    return false;
  }
}

export class DirectMediaExtractor implements ExtractorProvider {
  readonly key = DIRECT_PROVIDER;
  constructor(private readonly http: HttpRequester) {}

  async capabilities() {
    return {
      reachable: true,
      version: null,
      supportsFlatPlaylist: false,
      supportsFormatSelection: false,
      supportsSubtitles: false,
      supportsSponsorBlock: false,
      detail: "direct HTTP download",
    };
  }

  async listSource(): Promise<never[]> {
    return [];
  }

  async probe(rawUrl: string): Promise<ItemMetadata> {
    const resolved = resolveDirectMediaUrl(rawUrl);
    if (!resolved) throw new ExtractorError("extractor-unsupported", "not a direct media URL");
    return {
      providerMediaId: resolved.id,
      title: resolved.title,
      description: null,
      publishedAt: null,
      durationSeconds: null,
      contentKind: resolved.kind === "audio" ? "audio" : "video",
      liveStatus: null,
      channelId: null,
      channelName: null,
      channelHandle: null,
      playlistIds: [],
      tags: [],
      language: null,
      formats: [],
      subtitles: [],
      autoSubtitles: [],
      chapters: [],
      thumbnailUrl: null,
    };
  }

  async download(request: { url: string; stagingDir: string }) {
    const resolved = resolveDirectMediaUrl(request.url);
    if (!resolved) throw new ExtractorError("extractor-unsupported", "not a direct media URL");
    if (!this.http.downloadToFile)
      throw new ExtractorError("extractor-unsupported", "streaming downloads unavailable");
    const extension = path.posix.extname(new URL(resolved.url).pathname).toLowerCase();
    const mediaFile = path.join(request.stagingDir, `direct-${resolved.id}${extension}`);
    let response;
    try {
      response = await this.http.downloadToFile(resolved.url, mediaFile, {
        method: "GET",
        maxResponseBytes: MAX_BYTES,
        timeoutMs: 6 * 60 * 60 * 1000,
        resumeAttempts: 5,
      });
    } catch (err) {
      // A policy-blocked target (private address, rebinding) never becomes reachable by retrying.
      if (err instanceof BlockedTargetError)
        throw new ExtractorError(
          "extractor-unsupported",
          "direct download blocked by network policy",
          err.message
        );
      const status = err instanceof HttpRequestError ? err.statusCode : undefined;
      const kind =
        status === 404 || status === 410
          ? "deleted"
          : status === 401 || status === 403
            ? "auth-required"
            : status === 429
              ? "rate-limited"
              : status !== undefined && status >= 400 && status < 500
                ? "unknown"
                : "download-interrupted";
      throw new ExtractorError(
        kind,
        `direct download failed${status ? ` (HTTP ${status})` : ""}`,
        (err as Error).message
      );
    }
    const served = response.headers["content-type"];
    const type = typeof served === "string" ? served.split(";")[0]!.trim() : "";
    if (type && !SERVED.test(type))
      throw new ExtractorError(
        "media-validation-failed",
        `server returned ${type}, not media (error page or login wall?)`
      );
    return { mediaFile, sidecars: [], selectedFormatId: null, extractorVersion: null };
  }
}
