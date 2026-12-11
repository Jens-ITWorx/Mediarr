import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import {
  healthFrom,
  type IntegrationHealth,
  type MediaLibraryInfo,
  type MediaServerPublisher,
  type MediaServerPublishResult,
} from "./types.js";

/**
 * Audiobookshelf publisher — ONE reusable integration with media-type capabilities (book + podcast).
 * There is no PodcastAudiobookshelfService / AudiobookAudiobookshelfService: the same publisher serves
 * both, closing the M38 podcast publishing residual. Mediarr owns acquisition, truth, organization and
 * lifecycle; Audiobookshelf owns playback/progress/library presentation, so the publisher communicates
 * ALREADY-RESOLVED Mediarr metadata + files and asks ABS to scan — it never delegates identity truth to
 * ABS's own metadata providers.
 *
 * Auth is current server-to-server API-key (Bearer), never a deprecated permanent account token.
 * A completed item must exist in its STABLE final folder before ABS is told to scan; reconciliation is
 * idempotent (re-scan updates in place — never delete/re-add, which would disturb ABS library identity
 * and reading progress).
 */

export type AbsMediaType = "book" | "podcast";

export interface AbsPathMapping {
  /** a Mediarr-visible path prefix */
  mediarrPath: string;
  /** the same location as Audiobookshelf sees it */
  absPath: string;
}

export interface AudiobookshelfSettings {
  url: string;
  apiKey: string;
  pathMappings?: AbsPathMapping[];
}

export interface AbsLibrary extends MediaLibraryInfo {
  mediaType: AbsMediaType | null;
}

export interface AbsPublishResult {
  published: boolean;
  libraryId: string | null;
  itemId: string | null;
  absPath: string;
  scanned: boolean;
  note?: string;
}

/** FE090: listening progress as Audiobookshelf reports it (only facts it sends; the rest stays null). */
export interface AbsListeningProgress {
  /** 0..1 */
  progress: number | null;
  currentTimeSeconds: number | null;
  durationSeconds: number | null;
  finished: boolean;
  /** ISO time of the last listening update */
  lastUpdate: string | null;
}

/** Documented ABS metadata search: exact returned ASIN is evidence; request text is not. */
export interface AbsAudibleMetadata {
  asin: string;
  title: string;
  subtitle: string | null;
  narrator: string | null;
  cover: string | null;
  chapters: { title: string; startSeconds: number; endSeconds: number }[] | null;
  runtimeSeconds: number | null;
}
const metadataText = (value: unknown, max = 512): string | null =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value)
    ? value
    : null;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export function parseAbsAudibleMetadata(
  asin: string,
  books: unknown,
  chapters: unknown
): AbsAudibleMetadata | null {
  if (!/^[A-Z0-9]{10}$/.test(asin) || !Array.isArray(books) || books.length > 100) return null;
  const matches = books.filter((book) => object(book) && book.asin === asin);
  if (matches.length !== 1 || !object(matches[0])) return null;
  const book = matches[0],
    title = metadataText(book.title);
  if (!title) return null;
  let timeline: AbsAudibleMetadata["chapters"] = null,
    runtimeSeconds: number | null = null;
  if (
    object(chapters) &&
    chapters.asin === asin &&
    chapters.isAccurate === true &&
    Number.isSafeInteger(chapters.runtimeLengthMs) &&
    typeof chapters.runtimeLengthMs === "number" &&
    chapters.runtimeLengthMs > 0 &&
    Array.isArray(chapters.chapters) &&
    chapters.chapters.length > 0 &&
    chapters.chapters.length <= 2000
  ) {
    const parsed: NonNullable<AbsAudibleMetadata["chapters"]> = [];
    let endMs = 0;
    for (const chapter of chapters.chapters) {
      if (
        !object(chapter) ||
        !metadataText(chapter.title) ||
        typeof chapter.startOffsetMs !== "number" ||
        !Number.isSafeInteger(chapter.startOffsetMs) ||
        chapter.startOffsetMs !== endMs ||
        typeof chapter.lengthMs !== "number" ||
        !Number.isSafeInteger(chapter.lengthMs) ||
        chapter.lengthMs <= 0
      )
        break;
      endMs = chapter.startOffsetMs + chapter.lengthMs;
      parsed.push({
        title: chapter.title as string,
        startSeconds: chapter.startOffsetMs / 1000,
        endSeconds: endMs / 1000,
      });
    }
    if (parsed.length === chapters.chapters.length && endMs === chapters.runtimeLengthMs) {
      timeline = parsed;
      runtimeSeconds = endMs / 1000;
    }
  }
  let cover: string | null = null;
  const rawCover = metadataText(book.cover, 4096);
  if (rawCover)
    try {
      const url = new URL(rawCover);
      if (url.protocol === "https:" && !url.username && !url.password && !url.hash)
        cover = url.href;
    } catch {
      /* unsupported provider fact */
    }
  return {
    asin,
    title,
    subtitle: metadataText(book.subtitle),
    narrator: metadataText(book.narrator),
    cover,
    chapters: timeline,
    runtimeSeconds,
  };
}

export function parseAbsProgress(body: unknown): AbsListeningProgress | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const num = (raw: unknown) => (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null);
  const progress = num(value.progress);
  const lastUpdate = num(value.lastUpdate);
  return {
    progress: progress === null ? null : Math.min(1, progress),
    currentTimeSeconds: num(value.currentTime),
    durationSeconds: num(value.duration),
    finished: value.isFinished === true,
    lastUpdate: lastUpdate === null ? null : new Date(lastUpdate).toISOString(),
  };
}

export class AudiobookshelfPublisher implements MediaServerPublisher {
  readonly kind = "audiobookshelf";
  constructor(
    private readonly http: HttpRequester,
    private readonly settings: AudiobookshelfSettings
  ) {}

  #url(p: string): string {
    return this.settings.url.replace(/\/+$/, "") + p;
  }

  #headers(): Record<string, string> {
    // server-to-server API key (Bearer) — NOT a deprecated account token
    return { authorization: `Bearer ${this.settings.apiKey}`, accept: "application/json" };
  }

  /** Only documented GET searches. Never the remote item /match mutation. */
  async audibleMetadata(asin: string, region = "us", signal?: AbortSignal): Promise<AbsAudibleMetadata | null> {
    if (
      !/^[A-Z0-9]{10}$/.test(asin) ||
      !["us", "uk", "au", "ca", "de", "fr", "in", "it", "jp", "es"].includes(region)
    )
      throw new Error("Invalid Audible metadata query");
    signal?.throwIfAborted();
    const options = { headers: this.#headers(), timeoutMs: 15000, maxResponseBytes: 512 * 1024, ...(signal ? { signal } : {}) };
    const books = await this.http.request(
      this.#url(`/api/search/books?provider=audible&title=${asin}`),
      options
    );
    signal?.throwIfAborted();
    let chapters: unknown = null;
    try {
      chapters = (
        await this.http.request(
          this.#url(`/api/search/chapters?asin=${asin}&region=${region}`),
          options
        )
      ).json();
    } catch (error) {
      if (!(error instanceof HttpRequestError) || ![400, 404].includes(error.statusCode ?? 0))
        throw error;
    }
    return parseAbsAudibleMetadata(asin, books.json(), chapters);
  }

  /** Reachability + auth, reported separately. Version is best-effort (unauthed /status). */
  async test(): Promise<IntegrationHealth> {
    let version: string | undefined;
    try {
      const status = await this.http.request(this.#url("/status"), { method: "GET" });
      const body = status.json() as { serverVersion?: string; isInit?: boolean };
      if (body.serverVersion) version = body.serverVersion;
    } catch {
      // /status is optional; fall through to the authed check
    }
    try {
      await this.http.request(this.#url("/api/libraries"), { headers: this.#headers() });
      return healthFrom(true, undefined, version);
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403)) {
        return healthFrom(false, "reachable but API key rejected", version);
      }
      return healthFrom(false, err instanceof Error ? err.message : String(err), version);
    }
  }

  async libraries(): Promise<AbsLibrary[]> {
    const res = await this.http.request(this.#url("/api/libraries"), { headers: this.#headers() });
    const body = res.json() as { libraries?: { id?: string; name?: string; mediaType?: string; folders?: { fullPath?: string }[] }[] };
    return (body.libraries ?? []).map((l) => ({
      id: String(l.id ?? ""),
      name: l.name ?? "",
      kind: l.mediaType ?? null,
      mediaType: l.mediaType === "book" || l.mediaType === "podcast" ? l.mediaType : null,
      paths: (l.folders ?? []).map((f) => f.fullPath ?? "").filter(Boolean),
    }));
  }

  async librariesOfType(mediaType: AbsMediaType): Promise<AbsLibrary[]> {
    return (await this.libraries()).filter((l) => l.mediaType === mediaType);
  }

  /** Map a Mediarr path to the Audiobookshelf-visible path (longest matching prefix). */
  mapPath(mediarrPath: string): string {
    const normalized = mediarrPath.replace(/\\/g, "/");
    const mappings = [...(this.settings.pathMappings ?? [])].sort((a, b) => b.mediarrPath.length - a.mediarrPath.length);
    for (const m of mappings) {
      const from = m.mediarrPath.replace(/\\/g, "/").replace(/\/+$/, "");
      if (normalized === from || normalized.startsWith(from + "/")) {
        return (m.absPath.replace(/\/+$/, "") + normalized.slice(from.length)).replace(/\/+/g, "/");
      }
    }
    return normalized;
  }

  /** The library whose configured folder contains a given (already ABS-mapped) path. */
  async findLibraryForPath(absPath: string, mediaType?: AbsMediaType): Promise<AbsLibrary | null> {
    const libs = mediaType ? await this.librariesOfType(mediaType) : await this.libraries();
    const norm = absPath.replace(/\\/g, "/");
    return libs.find((l) => l.paths.some((p) => norm === p || norm.startsWith(p.replace(/\/+$/, "") + "/"))) ?? null;
  }

  /** Targeted rescan of one library (ABS matches items by folder). Never delete/re-add. */
  async scanLibrary(libraryId: string): Promise<void> {
    await this.http.request(this.#url(`/api/libraries/${encodeURIComponent(libraryId)}/scan`), { method: "POST", headers: { ...this.#headers(), "content-type": "application/json" }, body: JSON.stringify({ force: false }) });
  }

  /** Reconcile: find the library item whose folder/path matches (idempotent identity check). */
  async findItemByPath(libraryId: string, absPath: string): Promise<{ id: string; path: string } | null> {
    const res = await this.http.request(this.#url(`/api/libraries/${encodeURIComponent(libraryId)}/items?limit=0`), { headers: this.#headers() });
    const body = res.json() as { results?: { id?: string; path?: string; media?: { path?: string } }[] };
    const norm = absPath.replace(/\\/g, "/").replace(/\/+$/, "");
    for (const it of body.results ?? []) {
      const p = (it.path ?? it.media?.path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
      if (p && (p === norm || norm.startsWith(p + "/") || p.startsWith(norm + "/"))) return { id: String(it.id ?? ""), path: p };
    }
    return null;
  }

  /**
   * FE090: the listening progress Audiobookshelf keeps for one library item, for the user the API
   * key belongs to. Read-only; `null` when that user never started the item.
   */
  async progress(itemId: string): Promise<AbsListeningProgress | null> {
    let res;
    try {
      res = await this.http.request(this.#url(`/api/me/progress/${encodeURIComponent(itemId)}`), { headers: this.#headers() });
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 404) return null;
      throw err;
    }
    return parseAbsProgress(res.json());
  }

  /**
   * Publish a completed, verified Mediarr location to Audiobookshelf: map the path → locate the ABS
   * library → scan → reconcile. The CALLER guarantees the final journaled placement is complete and
   * stable before this is called (ABS's watcher must not see a half-written multi-file item). Safe to
   * call repeatedly: a re-scan updates the existing item in place.
   */
  async publishPath(path: string): Promise<MediaServerPublishResult> {
    const result = await this.publish({ mediarrPath: path });
    return {
      published: result.published,
      target: result.libraryId,
      ...(result.note ? { note: result.note } : {}),
    };
  }

  async publish(input: { mediarrPath: string; mediaType?: AbsMediaType }): Promise<AbsPublishResult> {
    const absPath = this.mapPath(input.mediarrPath);
    const library = await this.findLibraryForPath(absPath, input.mediaType);
    if (!library) return { published: false, libraryId: null, itemId: null, absPath, scanned: false, note: "no Audiobookshelf library maps this path" };
    await this.scanLibrary(library.id);
    const item = await this.findItemByPath(library.id, absPath).catch(() => null);
    return { published: true, libraryId: library.id, itemId: item?.id ?? null, absPath, scanned: true, ...(item ? {} : { note: "scan queued; item not yet visible (reconciliation is idempotent)" }) };
  }
}
