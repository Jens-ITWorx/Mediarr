import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

/**
 * Reader-server library refresh after an import. Mediarr asks the reader server to rescan exactly
 * the library whose folder contains the imported file; it never falls back to scanning every
 * library, and a path that no library covers is an error the operator sees.
 *
 * Endpoints (each behind this one adapter so a server-side change stays local):
 * - Kavita:   GET /api/Library (LibraryDto.folders), POST /api/Library/scan-folder {apiKey, folderPath}
 *             (Kavita resolves the folder to its owning library and scans only that series folder)
 * - Komga:    GET /api/v1/libraries (field `root`), POST /api/v1/libraries/{id}/scan, X-API-Key
 * - BookLore: GET /api/v1/libraries (field `paths[].path`), PUT /api/v1/libraries/{id}/refresh,
 *             Authorization: Bearer <token>
 * Calibre has no HTTP "rescan library folder" action (it only knows books added through its own
 * import), so Calibre gets the imported ebook itself instead: see calibre-handoff.ts.
 */
export type LibraryRefreshKind = "kavita" | "komga" | "booklore";
export const LIBRARY_REFRESH_KINDS: readonly LibraryRefreshKind[] = ["kavita", "komga", "booklore"];

export interface LibraryRefreshSettings {
  url: string;
  /** Kavita/Komga API key, or the BookLore bearer token */
  apiKey: string;
}
export interface ReaderLibrary {
  id: string;
  name: string;
  /** library folders as the reader server sees them */
  folders: string[];
}
export interface LibraryRefreshResult {
  libraryId: string;
  libraryName: string;
  /** what the card shows: the library name */
  target: string;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 8192): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : null;
const id = (value: unknown): string | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : text(value, 128) && /^[A-Za-z0-9_-]{1,128}$/.test(String(value))
      ? String(value)
      : null;

/** Folder comparison is separator-insensitive; Windows drive paths compare case-insensitively. */
function canonical(value: string): string {
  const slashes = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:(\/|$)/i.test(slashes) ? slashes.toLowerCase() : slashes || "/";
}
function contains(folder: string, target: string): boolean {
  const root = canonical(folder), path = canonical(target);
  return root === "/" ? path.startsWith("/") : path === root || path.startsWith(`${root}/`);
}

/** The library whose folder holds the path; the deepest folder wins when libraries nest. */
export function libraryForPath(
  libraries: readonly ReaderLibrary[],
  serverPath: string
): { library: ReaderLibrary; folder: string } | null {
  let best: { library: ReaderLibrary; folder: string } | null = null;
  for (const library of libraries)
    for (const folder of library.folders)
      if (contains(folder, serverPath) && (!best || canonical(folder).length > canonical(best.folder).length))
        best = { library, folder };
  return best;
}

export function parseReaderLibraries(kind: LibraryRefreshKind, value: unknown): ReaderLibrary[] {
  if (!Array.isArray(value) || value.length > 1000) throw new Error("Reader server returned an invalid library list");
  const out: ReaderLibrary[] = [];
  for (const entry of value) {
    if (!object(entry)) continue;
    const libraryId = id(entry.id), name = text(entry.name, 512);
    if (!libraryId || !name) continue;
    const raw =
      kind === "komga"
        ? [entry.root]
        : kind === "kavita"
          ? Array.isArray(entry.folders) ? entry.folders : []
          : Array.isArray(entry.paths) ? entry.paths.map((p) => (object(p) ? p.path : null)) : [];
    const folders = raw.map((folder) => text(folder)).filter((folder): folder is string =>
      !!folder && (folder.startsWith("/") || /^[a-z]:[\\/]/i.test(folder) || folder.startsWith("\\\\")));
    if (folders.length) out.push({ id: libraryId, name, folders });
  }
  return out;
}

/** Parent folder of a server file path, keeping the server's own separators. */
function parentFolder(serverPath: string): string {
  const index = Math.max(serverPath.lastIndexOf("/"), serverPath.lastIndexOf("\\"));
  return index <= 0 ? serverPath.slice(0, 1) || "/" : serverPath.slice(0, index);
}

export class ReaderLibraryRefreshClient {
  constructor(
    readonly kind: LibraryRefreshKind,
    private readonly http: HttpRequester,
    private readonly settings: LibraryRefreshSettings
  ) {}

  private headers(): Record<string, string> {
    return this.kind === "booklore"
      ? { authorization: `Bearer ${this.settings.apiKey}`, accept: "application/json" }
      : { "X-API-Key": this.settings.apiKey, accept: "application/json" };
  }
  private url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  async libraries(signal?: AbortSignal): Promise<ReaderLibrary[]> {
    const path = this.kind === "kavita" ? "/api/Library" : "/api/v1/libraries";
    const response = await this.http.request(this.url(path), {
      headers: this.headers(),
      timeoutMs: 15000,
      maxResponseBytes: 1_048_576,
      ...(signal ? { signal } : {}),
    });
    return parseReaderLibraries(this.kind, response.json());
  }

  /**
   * Rescan the one library holding `serverPath` (already mapped to the reader server's view).
   * Throws when no library holds it: a wrong mapping must never become a broad rescan.
   */
  async refreshPath(serverPath: string, signal?: AbortSignal): Promise<LibraryRefreshResult> {
    return (await this.refreshPaths([serverPath], signal))[0]!;
  }

  /**
   * Resolve every path to its library before sending anything, then ask once per library
   * (Kavita: once per imported folder). One unmatched path refuses the whole batch.
   */
  async refreshPaths(serverPaths: readonly string[], signal?: AbortSignal): Promise<LibraryRefreshResult[]> {
    if (serverPaths.length === 0) return [];
    const libraries = await this.libraries(signal);
    const targets = new Map<string, ReaderLibrary>();
    for (const serverPath of serverPaths) {
      const match = libraryForPath(libraries, serverPath);
      if (!match) throw new Error(`No ${this.kind} library contains the imported file; check the path mapping`);
      targets.set(this.kind === "kavita" ? parentFolder(serverPath) : match.library.id, match.library);
    }
    const results: LibraryRefreshResult[] = [];
    const common = { timeoutMs: 30000, maxResponseBytes: 65536, ...(signal ? { signal } : {}) };
    for (const [key, library] of targets) {
      signal?.throwIfAborted();
      if (this.kind === "kavita")
        await this.http.request(this.url("/api/Library/scan-folder"), {
          ...common,
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ apiKey: this.settings.apiKey, folderPath: key }),
        });
      else
        await this.http.request(
          this.url(`/api/v1/libraries/${encodeURIComponent(library.id)}/${this.kind === "komga" ? "scan" : "refresh"}`),
          { ...common, method: this.kind === "komga" ? "POST" : "PUT", headers: this.headers() }
        );
      if (!results.some((result) => result.libraryId === library.id))
        results.push({ libraryId: library.id, libraryName: library.name, target: library.name });
    }
    return results;
  }

  async test(): Promise<IntegrationHealth> {
    try {
      const libraries = await this.libraries();
      return healthFrom(true, `${libraries.length} ${libraries.length === 1 ? "library" : "libraries"} visible`);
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
