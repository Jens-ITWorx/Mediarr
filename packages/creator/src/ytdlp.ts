import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  classifyExtractorError,
  ExtractorError,
  type ContentKind,
  type DiscoveredMedia,
  type DownloadRequest,
  type DownloadResult,
  type ExtractorCapabilities,
  type ExtractorProvider,
  type ItemMetadata,
  type SourceArtwork,
} from "./extractor.js";

/**
 * yt-dlp ExtractorProvider. Runs yt-dlp via a SAFE process spawn — arguments are always an ARRAY,
 * never a concatenated shell string, so hostile titles/URLs cannot inject shell commands. The
 * staging output template uses the provider ID (`%(id)s`), never the untrusted title, so a
 * malicious title cannot traverse paths at extraction time; Mediarr names the final file itself
 * (sanitized) during the journaled import. The runner is injectable for tests.
 */
export type YtDlpRunner = (
  args: string[],
  opts?: { timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

export const spawnRunner =
  (command: string): YtDlpRunner =>
  (args, opts) =>
    new Promise((resolve, reject) => {
      // SAFE: argv array, shell:false — no string interpolation, no shell injection surface.
      const processGroup = process.platform !== "win32";
      const child = spawn(command, args, {
        shell: false, stdio: ["ignore", "pipe", "pipe"], detached: processGroup, windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = opts?.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            stderr += `\nyt-dlp timed out after ${opts.timeoutMs} ms`;
            // yt-dlp starts ffmpeg/JS subprocesses. Kill its owned POSIX group,
            // not just the parent that leaves descendants holding the pipes.
            try {
              if (processGroup && child.pid) process.kill(-child.pid, "SIGKILL");
              else child.kill("SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
            // The parent may already have exited while a descendant still owns
            // its pipes. Do not require a second exit/close event to settle.
            child.stdout.destroy();
            child.stderr.destroy();
            resolve({ stdout, stderr, code: null });
          }, opts.timeoutMs)
        : null;
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        if (!timedOut) return; // normal completion drains stdout/stderr before close
        if (timer) clearTimeout(timer);
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ stdout, stderr, code });
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        resolve({ stdout, stderr, code });
      });
    });

/** One resolved yt-dlp invocation: the executable plus the arguments that precede every call. */
export interface YtDlpCommand {
  command: string;
  args: readonly string[];
}

/**
 * A runner that resolves the binary before EVERY call (master TODO 317), so a verified update in
 * appdata takes effect without a restart and a tampered or missing one falls back immediately.
 */
export const resolvingRunner =
  (
    resolve: () => Promise<YtDlpCommand>,
    spawnFor: (command: string) => YtDlpRunner = spawnRunner
  ): YtDlpRunner =>
  async (args, opts) => {
    const resolved = await resolve();
    return spawnFor(resolved.command)([...resolved.args, ...args], opts);
  };

export interface YtDlpAuthArgs {
  cookiesFile?: string;
  poTokenProvider?: string;
}

export class YtDlpExtractor implements ExtractorProvider {
  readonly key = "youtube";
  constructor(
    private readonly run: YtDlpRunner = spawnRunner(process.env.MEDIARR_YTDLP_PATH ?? "yt-dlp"),
    private readonly defaultTimeoutMs = 120_000
  ) {}

  async capabilities(): Promise<ExtractorCapabilities> {
    try {
      const { stdout, code } = await this.run(["--version"], { timeoutMs: 15_000 });
      if (code !== 0)
        return {
          reachable: false,
          version: null,
          supportsFlatPlaylist: false,
          supportsFormatSelection: false,
          supportsSubtitles: false,
          supportsSponsorBlock: false,
          detail: "yt-dlp --version failed",
        };
      return {
        reachable: true,
        version: stdout.trim() || null,
        supportsFlatPlaylist: true,
        supportsFormatSelection: true,
        supportsSubtitles: true,
        supportsSponsorBlock: true,
      };
    } catch (err) {
      return {
        reachable: false,
        version: null,
        supportsFlatPlaylist: false,
        supportsFormatSelection: false,
        supportsSubtitles: false,
        supportsSponsorBlock: false,
        detail: (err as Error).message,
      };
    }
  }

  async listSource(
    sourceUrl: string,
    opts: { limit?: number; offset?: number; auth?: { cookiesFile?: string } } = {}
  ): Promise<DiscoveredMedia[]> {
    const args = ["--flat-playlist", "--dump-single-json", "--no-warnings"];
    if (opts.offset) args.push("--playlist-start", String(opts.offset + 1));
    if (opts.limit) args.push("--playlist-end", String((opts.offset ?? 0) + opts.limit));
    if (opts.auth?.cookiesFile) args.push("--cookies", opts.auth.cookiesFile);
    args.push(videoListingUrl(sourceUrl));
    const { stdout, stderr, code } = await this.run(args, { timeoutMs: this.defaultTimeoutMs });
    if (code !== 0)
      throw new ExtractorError(
        classifyExtractorError(stderr, code),
        "yt-dlp listSource failed",
        stderr.slice(0, 500)
      );
    const parsed = safeJson(stdout) as {
      entries?: YtEntry[];
      id?: string;
      channel_id?: string;
    } | null;
    const pending = [...(parsed?.entries ?? [])].reverse();
    const items: DiscoveredMedia[] = [];
    let invalidLeaves = 0;
    while (pending.length) {
      const entry = pending.pop();
      if (!entry) continue;
      if (Array.isArray(entry.entries)) {
        pending.push(...entry.entries.slice().reverse());
        continue;
      }
      const leaf = mediaListingLeaf(entry, sourceUrl);
      if (leaf) items.push(toDiscovered(leaf, sourceUrl));
      else invalidLeaves++;
    }
    if (!items.length && invalidLeaves)
      throw new ExtractorError("extractor-regression", "yt-dlp listing contained collection or invalid media identities");
    return opts.limit ? items.slice(0, opts.limit) : items;
  }

  /** Channel/playlist artwork from the top-level listing metadata, without listing any entries. */
  async sourceArtwork(sourceUrl: string): Promise<SourceArtwork> {
    const { stdout, stderr, code } = await this.run(
      [
        "--flat-playlist",
        "--playlist-items",
        "0",
        "--dump-single-json",
        "--no-warnings",
        sourceUrl,
      ],
      { timeoutMs: this.defaultTimeoutMs }
    );
    if (code !== 0)
      throw new ExtractorError(
        classifyExtractorError(stderr, code),
        "yt-dlp artwork read failed",
        stderr.slice(0, 500)
      );
    const parsed = safeJson(stdout) as {
      thumbnails?: { id?: string; url?: string; width?: number; height?: number }[];
    } | null;
    return pickSourceArtwork(parsed?.thumbnails ?? []);
  }

  async probe(url: string, opts: { auth?: { cookiesFile?: string } } = {}): Promise<ItemMetadata> {
    const args = ["--dump-single-json", "--no-download", "--no-warnings"];
    if (opts.auth?.cookiesFile) args.push("--cookies", opts.auth.cookiesFile);
    args.push(url);
    const { stdout, stderr, code } = await this.run(args, { timeoutMs: this.defaultTimeoutMs });
    if (code !== 0)
      throw new ExtractorError(
        classifyExtractorError(stderr, code),
        "yt-dlp probe failed",
        stderr.slice(0, 500)
      );
    const j = safeJson(stdout) as YtItem | null;
    if (!j) throw new ExtractorError("extractor-regression", "yt-dlp probe returned no JSON");
    return toMetadata(j, url);
  }

  async download(request: DownloadRequest): Promise<DownloadResult> {
    // SAFE staging template: provider id only, never the untrusted title.
    const args = [
      "-f",
      request.formatSelector,
      "-o",
      "%(id)s.%(ext)s",
      "--paths",
      request.stagingDir,
      "--no-warnings",
      "--print",
      "after_move:%(id)s",
    ];
    if (request.auth?.cookiesFile) args.push("--cookies", request.auth.cookiesFile);
    // a live recording starts at the stream's beginning and may run for hours
    if (request.live) args.push("--live-from-start", "--wait-for-video", "60");
    const a = request.assets ?? {};
    if (a.thumbnail) args.push("--write-thumbnail");
    if (a.description) args.push("--write-description");
    if (a.infoJson) args.push("--write-info-json");
    if (a.chapters) args.push("--write-info-json"); // chapters live in the info json
    if (a.subtitles?.length) args.push("--write-subs", "--sub-langs", a.subtitles.join(","));
    if (a.autoSubtitles) args.push("--write-auto-subs");
    if (a.sponsorBlock) args.push("--sponsorblock-mark", "all"); // METADATA only — never destructive by default
    args.push(request.url);

    const { stdout, stderr, code } = await this.run(args, {
      timeoutMs: request.live ? 12 * 60 * 60 * 1000 : this.defaultTimeoutMs * 4,
    });
    if (code !== 0)
      throw new ExtractorError(
        classifyExtractorError(stderr, code),
        "yt-dlp download failed",
        stderr.slice(0, 500)
      );
    const providerId = stdout.trim().split("\n").pop()?.trim() || null;

    // locate the produced files in staging by the provider id (safe id, no traversal)
    const files = await readdir(request.stagingDir).catch(() => []);
    const media = files.find((f) => providerId && f.startsWith(providerId) && isMedia(f));
    if (!media)
      throw new ExtractorError("download-interrupted", "no media file produced in staging");
    const sidecars = files
      .filter((f) => providerId && f.startsWith(providerId) && f !== media && !isMedia(f))
      .map((f) => ({ kind: sidecarKind(f), path: path.join(request.stagingDir, f) }));
    const versionCap = await this.capabilities();
    return {
      mediaFile: path.join(request.stagingDir, media),
      sidecars,
      selectedFormatId: null,
      extractorVersion: versionCap.version,
    };
  }
}

// -- mapping -----------------------------------------------------------------

/** Avatar = the square-ish/"avatar" thumbnail, banner = the wide/"banner" one; https only. */
export function pickSourceArtwork(
  thumbnails: { id?: string; url?: string; width?: number; height?: number }[]
): SourceArtwork {
  const usable = thumbnails.filter(
    (t) => typeof t.url === "string" && t.url.startsWith("https://")
  );
  const byId = (pattern: RegExp) => usable.filter((t) => pattern.test(t.id ?? ""));
  const ratio = (t: { width?: number; height?: number }) =>
    t.width && t.height ? t.width / t.height : null;
  const largest = (list: typeof usable) =>
    list
      .slice()
      .sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0))[0];
  const avatar =
    largest(byId(/avatar/i)) ??
    largest(
      usable.filter((t) => {
        const r = ratio(t);
        return r !== null && r > 0.8 && r < 1.25;
      })
    );
  const banner = largest(byId(/banner/i)) ?? largest(usable.filter((t) => (ratio(t) ?? 0) >= 3));
  return { avatarUrl: avatar?.url ?? null, bannerUrl: banner?.url ?? null };
}

interface YtEntry {
  _type?: string;
  entries?: YtEntry[];
  timestamp?: number | null;
  upload_date?: string | null;
  id?: string;
  title?: string;
  url?: string;
  webpage_url?: string;
  duration?: number | null;
  live_status?: string | null;
  channel_id?: string | null;
  channel?: string | null;
  uploader?: string | null;
  thumbnails?: { url?: string }[];
}
interface YtItem extends YtEntry {
  description?: string | null;
  timestamp?: number | null;
  upload_date?: string | null;
  uploader_id?: string | null;
  channel_url?: string | null;
  tags?: string[];
  language?: string | null;
  formats?: YtFormat[];
  subtitles?: Record<string, unknown>;
  automatic_captions?: Record<string, unknown>;
  chapters?: { start_time?: number; title?: string }[];
  playlist_id?: string | null;
  thumbnail?: string | null;
}
interface YtFormat {
  format_id?: string;
  ext?: string | null;
  vcodec?: string | null;
  acodec?: string | null;
  height?: number | null;
  fps?: number | null;
  dynamic_range?: string | null;
  filesize?: number | null;
  filesize_approx?: number | null;
}

function youtubeUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" ? url : null;
  } catch {
    return null;
  }
}

/** Bare channel roots yield nested tabs; choose the video tab before applying media pagination. */
function videoListingUrl(source: string): string {
  const url = youtubeUrl(source);
  if (!url || url.searchParams.has("list")) return source;
  let pathname: string;
  try { pathname = decodeURIComponent(url.pathname); } catch { return source; }
  if (/^\/(?:channel\/[^/]+|c\/[^/]+|user\/[^/]+|@[\p{L}\p{M}\p{N}_.\u00b7-]+)\/?$/u.test(pathname)) {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/videos`;
    return url.toString();
  }
  return source;
}

/** Containers are never media; only YouTube leaves have YouTube's eleven-character ID contract. */
function mediaListingLeaf(entry: YtEntry, source: string): YtEntry | null {
  if (entry._type && !["video", "url", "url_transparent"].includes(entry._type)) return null;
  const address = entry.webpage_url ?? entry.url;
  const url = address ? youtubeUrl(address) : null;
  if (!youtubeUrl(source) && !url) return entry;
  const validId = (id: string | undefined): id is string => typeof id === "string" && /^[\w-]{11}$/.test(id);
  let urlId: string | undefined;
  if (url) {
    const parts = url.pathname.split("/").filter(Boolean);
    urlId = url.hostname === "youtu.be" ? parts[0]
      : parts[0] === "watch" ? url.searchParams.get("v") ?? undefined
      : ["shorts", "live", "embed"].includes(parts[0] ?? "") ? parts[1] : undefined;
    if (!validId(urlId) || (entry.id && entry.id !== urlId)) return null;
  } else if (address && !validId(address)) return null;
  const id = entry.id ?? urlId ?? address;
  if (!validId(id)) return null;
  return { ...entry, id, ...(!url ? { webpage_url: `https://www.youtube.com/watch?v=${id}`, url: `https://www.youtube.com/watch?v=${id}` } : {}) };
}

function toDiscovered(e: YtEntry, sourceUrl: string): DiscoveredMedia {
  const url =
    e.webpage_url ?? e.url ?? (e.id ? `https://www.youtube.com/watch?v=${e.id}` : sourceUrl);
  return {
    providerMediaId: e.id ?? url,
    title: e.title ?? "Untitled",
    url,
    publishedAt: e.timestamp
      ? new Date(e.timestamp * 1000).toISOString()
      : uploadDateIso(e.upload_date),
    durationSeconds: e.duration ?? null,
    contentKind: kindFor(url, e.live_status ?? null),
    liveStatus: (e.live_status as DiscoveredMedia["liveStatus"]) ?? null,
    channelId: e.channel_id ?? null,
    channelName: e.channel ?? e.uploader ?? null,
    thumbnailUrl: e.thumbnails?.[0]?.url ?? null,
  };
}

function toMetadata(j: YtItem, url: string): ItemMetadata {
  return {
    providerMediaId: j.id ?? url,
    title: j.title ?? "Untitled",
    description: j.description ?? null,
    publishedAt: j.timestamp
      ? new Date(j.timestamp * 1000).toISOString()
      : uploadDateIso(j.upload_date),
    durationSeconds: j.duration ?? null,
    contentKind: kindFor(j.webpage_url ?? url, j.live_status ?? null),
    liveStatus: (j.live_status as ItemMetadata["liveStatus"]) ?? null,
    channelId: j.channel_id ?? null,
    channelName: j.channel ?? j.uploader ?? null,
    channelHandle: j.uploader_id ?? null,
    playlistIds: j.playlist_id ? [j.playlist_id] : [],
    tags: j.tags ?? [],
    language: j.language ?? null,
    formats: (j.formats ?? []).map((f) => ({
      formatId: f.format_id ?? "",
      ext: f.ext ?? null,
      vcodec: f.vcodec === "none" ? null : (f.vcodec ?? null),
      acodec: f.acodec === "none" ? null : (f.acodec ?? null),
      height: f.height ?? null,
      fps: f.fps ?? null,
      hdr: f.dynamic_range && f.dynamic_range !== "SDR" ? f.dynamic_range : null,
      filesizeBytes: f.filesize ?? f.filesize_approx ?? null,
      audioOnly:
        (f.vcodec === "none" || f.vcodec == null) && f.acodec != null && f.acodec !== "none",
    })),
    subtitles: Object.keys(j.subtitles ?? {}),
    autoSubtitles: Object.keys(j.automatic_captions ?? {}),
    chapters: (j.chapters ?? []).map((c) => ({ start: c.start_time ?? 0, title: c.title ?? "" })),
    thumbnailUrl: j.thumbnail ?? j.thumbnails?.at(-1)?.url ?? null,
  };
}

/** Content kind from PROVIDER evidence (URL + live_status), never from duration alone. */
function kindFor(url: string, liveStatus: string | null): ContentKind {
  if (/\/shorts\//i.test(url)) return "short";
  if (liveStatus === "is_live") return "livestream";
  if (liveStatus === "is_upcoming") return "premiere";
  if (liveStatus === "was_live" || liveStatus === "post_live") return "vod";
  if (/\/clip\//i.test(url)) return "clip";
  return "video";
}

function uploadDateIso(d: string | null | undefined): string | null {
  if (!d || !/^\d{8}$/.test(d)) return null;
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00.000Z`;
}
function safeJson(s: string): unknown {
  try {
    return JSON.parse(
      s
        .trim()
        .split("\n")
        .find((l) => l.trim().startsWith("{")) ?? s
    );
  } catch {
    return null;
  }
}
const MEDIA_EXT = new Set([
  ".mp4",
  ".mkv",
  ".webm",
  ".m4a",
  ".opus",
  ".mp3",
  ".ogg",
  ".flac",
  ".wav",
  ".mov",
]);
function isMedia(f: string): boolean {
  return MEDIA_EXT.has(path.extname(f).toLowerCase());
}
function sidecarKind(f: string): string {
  const lower = f.toLowerCase();
  if (/\.info\.json$/.test(lower)) return "info-json";
  if (/\.(jpg|jpeg|png|webp)$/.test(lower)) return "thumbnail";
  if (/\.(vtt|srt|ass)$/.test(lower)) return "subtitle";
  if (/\.description$/.test(lower)) return "description";
  return "other";
}

/** yt-dlp versions are release dates (2026.03.17, optionally with a .N build suffix). */
export const YTDLP_STALE_AFTER_DAYS = 60;

/**
 * Age of a yt-dlp release in whole days, or null when the version is not date-shaped. Sites change
 * their pages often; a release older than YTDLP_STALE_AFTER_DAYS is the usual cause of extraction
 * failures, so the UI recommends updating it.
 */
export function ytdlpReleaseAgeDays(version: string | null, now: Date = new Date()): number | null {
  const match = version ? /^(\d{4})\.(\d{2})\.(\d{2})/.exec(version.trim()) : null;
  if (!match) return null;
  const released = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(released)) return null;
  return Math.max(0, Math.floor((now.getTime() - released) / 86_400_000));
}

/** True when the string is a date-shaped yt-dlp version (the shape ytdlpReleaseAgeDays reads). */
export function isYtDlpVersion(version: string | null | undefined): version is string {
  return typeof version === "string" && /^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(version.trim());
}
