import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

/**
 * Calibre handoff after a book import. Calibre has no "rescan this folder": it only knows books
 * added through its own import. Readarr therefore handed each imported ebook to the Calibre
 * Content Server's write API, and Mediarr does the same. Endpoints (as used by the content
 * server's own "Add books" action):
 * - GET  {url}/ajax/library-info                    → { library_map: {id: name}, default_library }
 * - POST {url}/cdb/add-book/{job}/{y|n}/{filename}/{library_id}
 *        raw file bytes as the body; the answer carries `book_id` for a new book, or `duplicates`
 *        (and no `book_id`) when add_duplicates is `n` and Calibre already has the book.
 * Authentication is HTTP Basic only (`calibre-server --auth-mode=basic`, or a server that allows
 * local writes without a user): Calibre's default over plain HTTP is Digest, which this adapter
 * does not speak. The user needs write access to the chosen library.
 */
export interface CalibreSettings {
  url: string;
  username?: string;
  password?: string;
  /** Calibre library id; blank means the server's default library */
  libraryId?: string;
}
export interface CalibreLibrary {
  id: string;
  name: string;
  default: boolean;
}
export interface CalibreAddResult {
  fileName: string;
  status: "added" | "duplicate";
  bookId: number | null;
  title: string | null;
}

/** Ebook and comic formats Calibre imports as books; audio, images and sidecars are never sent. */
export const CALIBRE_BOOK_FORMATS = [
  "epub", "kepub", "azw", "azw3", "azw4", "mobi", "prc", "pdb", "pdf", "fb2", "fbz", "djvu", "djv",
  "docx", "odt", "rtf", "txt", "txtz", "htmlz", "lit", "lrf", "chm", "snb", "tcr", "pml", "rb",
  "cbz", "cbr", "cb7", "cbc",
] as const;
const BOOK_FILE = new RegExp(`\\.(${CALIBRE_BOOK_FORMATS.join("|")})$`, "i");
export function isCalibreBook(file: string): boolean {
  return BOOK_FILE.test(file);
}

export const CALIBRE_DEFAULT_MAX_MIB = 512;
export const CALIBRE_MAX_MIB_LIMIT = 2048;
/** The configured size cap in bytes (default 512 MiB, at most 2 GiB). */
export function calibreSizeCap(value: unknown): number {
  const mib = typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= CALIBRE_MAX_MIB_LIMIT
    ? value
    : CALIBRE_DEFAULT_MAX_MIB;
  return mib * 1024 * 1024;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 1024): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : null;

export function parseCalibreLibraries(value: unknown): CalibreLibrary[] {
  if (!object(value) || !object(value.library_map)) throw new Error("Calibre returned an invalid library list");
  const fallback = text(value.default_library, 512);
  const entries = Object.entries(value.library_map).slice(0, 1000);
  const out: CalibreLibrary[] = [];
  for (const [id, name] of entries) {
    const label = text(name, 512);
    if (!text(id, 512) || !label) continue;
    out.push({ id, name: label, default: id === fallback });
  }
  return out;
}

export function parseCalibreAdd(fileName: string, value: unknown): CalibreAddResult {
  if (!object(value)) throw new Error("Calibre returned an unexpected answer to the book upload");
  const title = text(value.title, 1024);
  const bookId = value.book_id;
  if (typeof bookId === "number" && Number.isSafeInteger(bookId) && bookId > 0)
    return { fileName, status: "added", bookId, title };
  if (Array.isArray(value.duplicates)) return { fileName, status: "duplicate", bookId: null, title };
  throw new Error("Calibre did not confirm the book upload");
}

export class CalibreHandoffClient {
  constructor(
    private readonly http: HttpRequester,
    private readonly settings: CalibreSettings
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const username = this.settings.username ?? "";
    if (!username) return { accept: "application/json", ...extra };
    if (username.includes(":")) throw new Error("A Calibre user name cannot contain a colon");
    const token = Buffer.from(`${username}:${this.settings.password ?? ""}`, "utf8").toString("base64");
    return { accept: "application/json", authorization: `Basic ${token}`, ...extra };
  }
  private url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  async libraries(signal?: AbortSignal): Promise<CalibreLibrary[]> {
    const response = await this.http.request(this.url("/ajax/library-info"), {
      headers: this.headers(),
      timeoutMs: 15000,
      maxResponseBytes: 262_144,
      ...(signal ? { signal } : {}),
    });
    return parseCalibreLibraries(response.json());
  }

  /** The configured library, or the server's default; an unknown id is refused, never guessed. */
  async library(signal?: AbortSignal): Promise<CalibreLibrary> {
    const libraries = await this.libraries(signal);
    const wanted = (this.settings.libraryId ?? "").trim();
    const match = wanted ? libraries.find((library) => library.id === wanted) : libraries.find((library) => library.default);
    if (!match)
      throw new Error(wanted ? `Calibre has no library with id "${wanted}"` : "Calibre reports no default library; choose one");
    return match;
  }

  /** Upload one ebook; an existing copy in Calibre is reported as a duplicate, not added twice. */
  async addBook(
    library: CalibreLibrary,
    fileName: string,
    bytes: Buffer,
    jobId: number,
    signal?: AbortSignal
  ): Promise<CalibreAddResult> {
    if (!isCalibreBook(fileName)) throw new Error("Calibre only receives ebook and comic files");
    const path = `/cdb/add-book/${jobId}/n/${encodeURIComponent(fileName)}/${encodeURIComponent(library.id)}`;
    const response = await this.http.request(this.url(path), {
      method: "POST",
      redirect: "manual",
      headers: this.headers({ "content-type": "application/octet-stream" }),
      body: bytes,
      // a minute plus a second per MiB, at most half an hour
      timeoutMs: Math.min(60_000 + Math.ceil(bytes.length / 1_048_576) * 1000, 1_800_000),
      maxResponseBytes: 262_144,
      ...(signal ? { signal } : {}),
    });
    if (response.statusCode < 200 || response.statusCode >= 300)
      throw new Error(`Calibre answered the book upload with HTTP ${response.statusCode}`);
    return parseCalibreAdd(fileName, response.json());
  }

  async test(): Promise<IntegrationHealth> {
    try {
      const library = await this.library();
      return healthFrom(true, `Books go to the Calibre library "${library.name}"`);
    } catch (error) {
      if (error instanceof HttpRequestError && [401, 403].includes(error.statusCode ?? 0)) {
        const challenge = String(error.headers?.["www-authenticate"] ?? "");
        return healthFrom(false, /digest/i.test(challenge)
          ? "Calibre asks for digest authentication; start the server with --auth-mode=basic"
          : "Calibre rejected the user name or password");
      }
      return healthFrom(false, error instanceof Error && /^Calibre (has no|reports no)/.test(error.message)
        ? error.message
        : "Calibre server unavailable");
    }
  }
}
