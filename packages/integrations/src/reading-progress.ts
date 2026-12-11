import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

export type ReaderKind = "kavita" | "komga";
export interface ReaderSettings {
  url: string;
  apiKey: string;
  /** Explicit account whose progress may be shown. Never try every user on the server. */
  userId: string;
  pathMappings?: { mediarrPath: string; serverPath: string }[];
}
export interface ReaderAccount {
  id: string;
  name: string | null;
}
export interface ReaderItem {
  id: string;
  files: { path: string; sizeBytes: number; modifiedAt: string | null }[];
  state: "read" | "reading" | "unread" | "unknown";
  pagesRead: number | null;
  pagesTotal: number | null;
  observedModifiedAt: string | null;
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 512): string | null =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value)
    ? value
    : null;
const natural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const date = (value: unknown): string | null =>
  typeof value === "string" &&
  value.length <= 64 &&
  Number.isFinite(Date.parse(value)) &&
  Date.parse(value) > 0
    ? new Date(value).toISOString()
    : null;
export function validReaderId(kind: ReaderKind, value: string): boolean {
  return kind === "kavita"
    ? /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647
    : /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function parseReaderAccount(kind: ReaderKind, value: unknown): ReaderAccount | null {
  if (!object(value)) return null;
  const id = kind === "kavita" && natural(value.id) ? String(value.id) : text(value.id, 128);
  return id && validReaderId(kind, id)
    ? { id, name: text(kind === "kavita" ? value.username : value.email) }
    : null;
}
export function parseReaderItem(kind: ReaderKind, id: string, value: unknown): ReaderItem | null {
  if (!validReaderId(kind, id) || !object(value) || String(value.id) !== id) return null;
  const files: ReaderItem["files"] = [];
  let pagesRead: number | null = null,
    pagesTotal: number | null = null,
    state: ReaderItem["state"] = "unknown",
    observedModifiedAt: string | null = null;
  if (kind === "komga") {
    if (value.deleted !== false || !text(value.url, 8192) || !natural(value.sizeBytes)) return null;
    let path: string;
    const rawPath = String(value.url);
    if (rawPath.startsWith("/") || /^[a-z]:[\\/]/i.test(rawPath) || rawPath.startsWith("\\\\"))
      path = rawPath;
    else
      try {
        const url = new URL(rawPath);
        if (
          url.protocol !== "file:" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          (url.hostname && url.hostname !== "localhost")
        )
          return null;
        path = decodeURIComponent(url.pathname);
        if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
      } catch {
        return null;
      }
    if (!text(path, 8192)) return null;
    files.push({ path, sizeBytes: value.sizeBytes, modifiedAt: date(value.fileLastModified) });
    pagesTotal =
      object(value.media) && natural(value.media.pagesCount) && value.media.pagesCount > 0
        ? value.media.pagesCount
        : null;
    if (
      object(value.readProgress) &&
      typeof value.readProgress.completed === "boolean" &&
      natural(value.readProgress.page)
    ) {
      observedModifiedAt = date(value.readProgress.lastModified);
      if (value.readProgress.completed) {
        state = "read";
        pagesRead =
          pagesTotal !== null && value.readProgress.page <= pagesTotal
            ? value.readProgress.page
            : null;
      } else if (pagesTotal !== null && value.readProgress.page <= pagesTotal) {
        pagesRead = value.readProgress.page;
        state = pagesRead > 0 ? "reading" : "unread";
      }
    }
    // Missing readProgress is not a returned zero/unread fact.
  } else {
    if (!Array.isArray(value.files) || !value.files.length || value.files.length > 100) return null;
    for (const file of value.files) {
      if (!object(file) || !text(file.filePath, 8192) || !natural(file.bytes)) return null;
      files.push({ path: String(file.filePath), sizeBytes: file.bytes, modifiedAt: null });
    }
    pagesTotal = natural(value.pages) && value.pages > 0 ? value.pages : null;
    if (pagesTotal !== null && natural(value.pagesRead) && value.pagesRead <= pagesTotal) {
      pagesRead = value.pagesRead;
      state = pagesRead === pagesTotal ? "read" : pagesRead > 0 ? "reading" : "unread";
    }
    observedModifiedAt = date(value.lastReadingProgressUtc);
    // totalReads is historical; it cannot replace the current authenticated user's page count.
  }
  return { id, files, state, pagesRead, pagesTotal, observedModifiedAt };
}

/** API-key reads only. No remote login/session creation, chapter extraction, scan or mark-read. */
export class ReadingProgressClient {
  constructor(
    readonly kind: ReaderKind,
    private readonly http: HttpRequester,
    private readonly settings: ReaderSettings
  ) {}
  private async get(path: string, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const response = await this.http.request(this.settings.url.replace(/\/+$/, "") + path, {
      headers: { "X-API-Key": this.settings.apiKey, accept: "application/json" },
      timeoutMs: 15000,
      maxResponseBytes: 524288,
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    return response.json();
  }
  async account(signal?: AbortSignal): Promise<ReaderAccount | null> {
    return parseReaderAccount(
      this.kind,
      await this.get(this.kind === "komga" ? "/api/v2/users/me" : "/api/Account", signal)
    );
  }
  async item(id: string, signal?: AbortSignal): Promise<ReaderItem | null> {
    if (!validReaderId(this.kind, id)) return null;
    return parseReaderItem(
      this.kind,
      id,
      await this.get(
        this.kind === "komga"
          ? `/api/v1/books/${encodeURIComponent(id)}`
          : `/api/Series/chapter?chapterId=${id}`,
        signal
      )
    );
  }
  async read(
    id: string,
    signal?: AbortSignal
  ): Promise<{ account: ReaderAccount; item: ReaderItem } | null> {
    if (!validReaderId(this.kind, this.settings.userId)) return null;
    const account = await this.account(signal);
    if (!account || account.id !== this.settings.userId) return null;
    const item = await this.item(id, signal);
    if (!item) return null;
    const after = await this.account(signal);
    if (after?.id !== account.id) return null;
    return { account, item };
  }
  async test(): Promise<IntegrationHealth> {
    try {
      const account = await this.account();
      if (!account) return healthFrom(false, "Account identity unavailable");
      if (!this.settings.userId || account.id !== this.settings.userId)
        return healthFrom(false, `Configure this API key's account ID: ${account.id}`);
      return healthFrom(true, "Configured reading account verified");
    } catch (error) {
      return healthFrom(
        false,
        error instanceof HttpRequestError && [401, 403].includes(error.statusCode ?? 0)
          ? "API key rejected"
          : "Reader server unavailable"
      );
    }
  }
}
