import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { DownloadDispatchRejected } from "./errors.js";
import { infohashFromMagnet, infohashFromTorrentFile } from "./infohash.js";
import type {
  AddDownloadInput,
  AddDownloadResult,
  ClientCapabilities,
  ClientConfig,
  ClientJob,
  ClientJobFile,
  ConnectionTestResult,
  DownloadClientAdapter,
  NormalizedJobState,
} from "./types.js";

/**
 * Real-Debrid (master TODO 99). The debrid service fetches a torrent on its own servers; Mediarr
 * then downloads the finished files over HTTPS into the client's local `downloadDir`, one folder
 * per torrent hash. Only after every file is complete (written as `.part`, renamed, then a
 * completion marker) does the job report `completed`, so the importer never sees partial payloads.
 *
 * REST API 1.0 (https://api.real-debrid.com/):
 *   GET  /user                       connection test
 *   POST /torrents/addMagnet          magnet=…            -> { id }
 *   PUT  /torrents/addTorrent         raw .torrent body   -> { id }
 *   POST /torrents/selectFiles/{id}   files=all
 *   GET  /torrents?limit=&page=       list
 *   GET  /torrents/info/{id}          files + links
 *   POST /unrestrict/link             link=…              -> { download, filename, filesize }
 *   DELETE /torrents/delete/{id}
 *
 * The local fetch writes files, so it runs only while `authorizeFetch` allows it (observe mode and
 * deny-all keep it closed); the job then holds at "downloading" with an explicit message.
 */

const API = "https://api.real-debrid.com/rest/1.0";
const MARKER = ".mediarr-complete";
const MAX_FETCH_FAILURES = 3;
const MAX_FILES = 10_000;
const MAX_MARKER_BYTES = 4 * 1024 * 1024;

interface LocalFile {
  path: string;
  bytes: number;
}

interface CompletionManifest {
  version: 2;
  hash: string;
  files: LocalFile[];
}

interface RdTorrent {
  id?: string;
  filename?: string;
  hash?: string;
  bytes?: number;
  progress?: number;
  status?: string;
  speed?: number;
  links?: string[];
  files?: { id?: number; path?: string; bytes?: number; selected?: number }[];
}

interface FetchState {
  running: boolean;
  failures: number;
  error: string | null;
}

/** RD status → normalized state while the files still live only on the debrid side. */
const REMOTE_STATE: Record<string, NormalizedJobState> = {
  magnet_conversion: "queued",
  waiting_files_selection: "queued",
  queued: "queued",
  downloading: "downloading",
  compressing: "downloading",
  uploading: "downloading",
  downloaded: "downloading",
  magnet_error: "failed",
  error: "failed",
  virus: "failed",
  dead: "failed",
};

/** A file name from the debrid side, reduced to one safe path segment. */
export function safeDebridFileName(name: string): string {
  const base = path.posix
    .basename(name.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_");
  const trimmed = base.trim().replace(/^\.+/, "").replace(/[ .]+$/, "").normalize("NFC");
  if (!trimmed) throw new Error("debrid file has no usable name");
  const safe = trimmed.slice(0, 240);
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) ? `_${safe}` : safe;
}

function relativeFilePath(raw: string): string {
  const slash = raw.replace(/\\/g, "/");
  if (slash.startsWith("//") || /^[a-z]:/i.test(slash)) throw new Error("debrid file path is not torrent-relative");
  const parts = slash.replace(/^\//, "").split("/");
  if (parts.length > 32 || parts.some((part) => !part || part === "." || part === ".."))
    throw new Error("debrid file path contains an unsafe segment");
  const result = parts.map(safeDebridFileName).join("/");
  if (result.length > 4096) throw new Error("debrid file path exceeds the safe bound");
  return result;
}

function validateFileSet(files: LocalFile[]): void {
  if (!files.length || files.length > MAX_FILES) throw new Error("debrid file set is empty or exceeds its bound");
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || relativeFilePath(file.path) !== file.path)
      throw new Error("debrid file metadata is incomplete");
    totalBytes += file.bytes;
    if (!Number.isSafeInteger(totalBytes)) throw new Error("debrid file sizes exceed the supported bound");
    const key = file.path.normalize("NFC").toLowerCase();
    if (paths.has(key)) throw new Error("debrid files collide after path sanitization");
    paths.add(key);
  }
  for (const key of paths) {
    const parts = key.split("/");
    for (let depth = 1; depth < parts.length; depth++)
      if (paths.has(parts.slice(0, depth).join("/"))) throw new Error("debrid file conflicts with a directory");
  }
}

export class RealDebridAdapter implements DownloadClientAdapter {
  readonly kind = "realdebrid";
  readonly capabilities: ClientCapabilities = {
    protocol: "torrent",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: false,
    supportsRemove: true,
    supportsRemoveWithData: false,
    supportsCategories: false,
    supportsSetCategory: false,
    supportsTags: false,
    supportsSetPriority: false,
    supportsFilePriorities: false,
    reportsFiles: true,
    supportsMoveCompleted: false,
    supportsSeedPolicy: false,
    supportsSeedPolicyRemoval: false,
    reportsTrackers: false,
    supportsReannounce: false,
    supportsTransferLimits: false,
    supportsAlternativeSpeedLimits: false,
    reportsOutputPath: true,
    supportsSeedingState: false,
    supportsAddPaused: false,
    reportsTransferRates: true,
    reportsInFlightJobs: true,
  };
  readonly #fetches = new Map<string, FetchState>();

  constructor(
    private readonly http: Pick<SafeHttpClient, "request" | "downloadToFile">,
    private readonly authorizeFetch: () => Promise<boolean> = async () => false,
    private readonly apiBase = API
  ) {}

  #headers(config: ClientConfig, extra: Record<string, string> = {}) {
    if (!config.apiKey) throw new Error("Real-Debrid needs an API token");
    return { authorization: `Bearer ${config.apiKey}`, accept: "application/json", ...extra };
  }

  async #call<T>(
    config: ClientConfig,
    method: "GET" | "POST" | "PUT" | "DELETE",
    route: string,
    body?: string | Uint8Array,
    contentType?: string
  ): Promise<T | null> {
    try {
      const response = await this.http.request(`${this.apiBase}${route}`, {
        method,
        headers: this.#headers(config, contentType ? { "content-type": contentType } : {}),
        ...(body !== undefined
          ? { body: typeof body === "string" ? body : Buffer.from(body) }
          : {}),
        maxResponseBytes: 4 * 1024 * 1024,
      });
      return response.statusCode === 204 || response.body.length === 0
        ? null
        : (response.json() as T);
    } catch (error) {
      // never echo the upstream body: it can carry the token or download links
      if (error instanceof HttpRequestError)
        throw new Error(
          error.statusCode === 401
            ? "Real-Debrid rejected the API token"
            : error.statusCode === 403
              ? "Real-Debrid refused the request (account locked or not premium)"
              : error.statusCode === 429
                ? "Real-Debrid rate limit reached"
                : `Real-Debrid answered HTTP ${error.statusCode}`
        );
      throw error;
    }
  }

  #downloadDir(config: ClientConfig): string {
    const dir = config.settings.downloadDir;
    if (typeof dir !== "string" || !path.isAbsolute(dir.trim()))
      throw new Error("Real-Debrid needs an absolute local download directory");
    return path.resolve(dir.trim());
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const user = await this.#call<{ username?: string; type?: string; expiration?: string }>(
        config,
        "GET",
        "/user"
      );
      // FE072: /user already carries the premium end date; keep it only when it parses as a date
      const expires =
        typeof user?.expiration === "string" && Number.isFinite(Date.parse(user.expiration))
          ? new Date(user.expiration).toISOString()
          : undefined;
      if (user?.type !== "premium")
        return {
          ok: false,
          message: "Real-Debrid account is not premium; torrents cannot be fetched",
          ...(expires ? { accountExpiresAt: expires } : {}),
        };
      this.#downloadDir(config);
      return {
        ok: true,
        message: `Signed in as ${user.username ?? "unknown"}`,
        ...(expires ? { accountExpiresAt: expires } : {}),
      };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  async add(
    cap: EffectCapability,
    config: ClientConfig,
    input: AddDownloadInput
  ): Promise<AddDownloadResult> {
    assertCapability(cap, "ACQUISITION", "download.add");
    this.#downloadDir(config);
    let content = input.fileContent;
    let hash: string | null = null;
    if (!content && input.url?.startsWith("magnet:")) hash = infohashFromMagnet(input.url);
    else if (!content && input.url) {
      const url = new URL(input.url);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
        throw new DownloadDispatchRejected("Unsupported Real-Debrid download URL");
      content = (await this.http.request(input.url, { maxResponseBytes: 8 * 1024 * 1024 })).body;
    }
    if (content) hash = infohashFromTorrentFile(content);
    if (!hash)
      throw new DownloadDispatchRejected("Real-Debrid requires a magnet or valid torrent metadata");
    let added: { id?: string } | null;
    try {
      added = content
        ? await this.#call(
            config,
            "PUT",
            "/torrents/addTorrent",
            content,
            "application/x-bittorrent"
          )
        : await this.#call(
            config,
            "POST",
            "/torrents/addMagnet",
            new URLSearchParams({ magnet: input.url! }).toString(),
            "application/x-www-form-urlencoded"
          );
    } catch (error) {
      throw new DownloadDispatchRejected((error as Error).message);
    }
    if (!added?.id) throw new DownloadDispatchRejected("Real-Debrid returned no torrent id");
    await this.#call(
      config,
      "POST",
      `/torrents/selectFiles/${encodeURIComponent(added.id)}`,
      new URLSearchParams({ files: "all" }).toString(),
      "application/x-www-form-urlencoded"
    );
    return { externalId: hash.toLowerCase() };
  }

  async #list(config: ClientConfig): Promise<RdTorrent[]> {
    const out: RdTorrent[] = [];
    for (let page = 1; page <= 20; page++) {
      const rows =
        (await this.#call<RdTorrent[]>(config, "GET", `/torrents?limit=100&page=${page}`)) ?? [];
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  async #directory(root: string, directory: string, create: boolean): Promise<void> {
    if (create) await mkdir(root, { recursive: true });
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("debrid download root is not a regular directory");
    const rootReal = await realpath(root);
    const relative = path.relative(root, directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
      throw new Error("debrid file escapes its configured download root");
    let current = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      if (create) await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      const entry = await lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("debrid target contains a symlink or non-directory");
      const resolved = path.relative(rootReal, await realpath(current));
      if (path.isAbsolute(resolved) || resolved === ".." || resolved.startsWith(`..${path.sep}`))
        throw new Error("debrid target escapes its configured download root");
    }
  }

  async #marker(dir: string): Promise<{ manifest: CompletionManifest | null; legacy: string | null }> {
    const file = path.join(dir, MARKER);
    const before = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!before) return { manifest: null, legacy: null };
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_MARKER_BYTES)
      throw new Error("debrid completion marker is unsafe");
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size > MAX_MARKER_BYTES)
        throw new Error("debrid completion marker changed");
      text = await handle.readFile("utf8");
    } finally { await handle.close(); }
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text) && Number.isFinite(Date.parse(text)))
      return { manifest: null, legacy: text };
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error("debrid completion marker needs review"); }
    if (!parsed || typeof parsed !== "object") throw new Error("debrid completion marker needs review");
    const manifest = parsed as CompletionManifest;
    if (manifest.version !== 2 || !/^[0-9a-f]{40}$/.test(manifest.hash) || !Array.isArray(manifest.files))
      throw new Error("debrid completion marker needs review");
    if (manifest.files.some((file) => !file || typeof file.path !== "string"))
      throw new Error("debrid completion marker has incomplete files");
    validateFileSet(manifest.files);
    return { manifest, legacy: null };
  }

  async #localBytes(root: string, dir: string, hash: string): Promise<{ bytes: number; complete: boolean }> {
    try {
      await this.#directory(root, dir, false);
      const marker = await this.#marker(dir);
      if (!marker.manifest || marker.manifest.hash !== hash) return { bytes: 0, complete: false };
      let bytes = 0;
      for (const file of marker.manifest.files) {
        const target = path.join(dir, ...file.path.split("/"));
        await this.#directory(root, path.dirname(target), false);
        const actual = await lstat(target);
        if (!actual.isFile() || actual.isSymbolicLink() || actual.size !== file.bytes)
          return { bytes, complete: false };
        bytes += actual.size;
      }
      return { bytes, complete: true };
    } catch { return { bytes: 0, complete: false }; }
  }

  /** Download every link of a finished torrent into its own folder, resumably; marker last. */
  async #fetch(config: ClientConfig, torrent: RdTorrent, dir: string): Promise<void> {
    const info = await this.#call<RdTorrent>(
      config,
      "GET",
      `/torrents/info/${encodeURIComponent(torrent.id!)}`
    );
    const links = info?.links ?? [];
    const selected = (info?.files ?? []).filter((file) => file.selected === 1);
    if (!links.length || links.length !== selected.length || new Set(links).size !== links.length)
      throw new Error("Real-Debrid file links cannot be associated with selected files");
    const files: LocalFile[] = selected.map((file) => {
      if (typeof file.path !== "string" || typeof file.bytes !== "number")
        throw new Error("Real-Debrid selected file metadata is incomplete");
      return { path: relativeFilePath(file.path), bytes: file.bytes };
    });
    validateFileSet(files);
    const complete: CompletionManifest = { version: 2, hash: torrent.hash!.toLowerCase(), files };
    const encoded = JSON.stringify(complete);
    if (Buffer.byteLength(encoded) > MAX_MARKER_BYTES) throw new Error("debrid completion evidence exceeds its bound");
    const root = this.#downloadDir(config);
    await this.#directory(root, dir, true);
    const marker = await this.#marker(dir);
    if (marker.manifest && marker.manifest.hash !== torrent.hash?.toLowerCase())
      throw new Error("debrid completion marker belongs to a different torrent");
    if (marker.legacy) {
      // Old versions flattened directories. Never mix a new layout with unaccounted legacy bytes.
      // Upgrade the timestamp only when every expected nested file is already independently proven.
      for (const file of files) {
        const target = path.join(dir, ...file.path.split("/"));
        await this.#directory(root, path.dirname(target), false);
        const actual = await lstat(target);
        if (!actual.isFile() || actual.isSymbolicLink() || actual.size !== file.bytes)
          throw new Error("Legacy debrid layout requires review before completion can be upgraded");
      }
    }
    for (const [index, file] of files.entries()) {
      const unrestricted = await this.#call<{ download?: string; filename?: string; filesize?: number }>(
        config,
        "POST",
        "/unrestrict/link",
        new URLSearchParams({ link: links[index]! }).toString(),
        "application/x-www-form-urlencoded"
      );
      if (!unrestricted?.download || !unrestricted.filename)
        throw new Error("Real-Debrid did not unrestrict a file link");
      if (safeDebridFileName(unrestricted.filename).toLowerCase() !== file.path.split("/").at(-1)!.toLowerCase()
        || (unrestricted.filesize !== undefined && unrestricted.filesize !== file.bytes))
        throw new Error("Real-Debrid link metadata does not match its selected file");
      const target = path.join(dir, ...file.path.split("/"));
      await this.#directory(root, path.dirname(target), true);
      const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
      if (existing) {
        if (!existing.isFile() || existing.isSymbolicLink() || existing.size !== file.bytes)
          throw new Error("Existing debrid target does not match the expected file; review required");
        continue;
      }
      const partial = path.join(path.dirname(target), `.mediarr-${randomUUID()}.part`);
      try {
        await this.http.downloadToFile(unrestricted.download, partial, {
          resumeAttempts: 3, timeoutMs: 6 * 60 * 60 * 1000, maxResponseBytes: file.bytes,
        });
        await this.#directory(root, path.dirname(target), false);
        const actual = await lstat(partial);
        if (!actual.isFile() || actual.isSymbolicLink() || actual.size !== file.bytes)
          throw new Error("Real-Debrid downloaded file has an unexpected size");
        try { await link(partial, target); }
        catch (error: unknown) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!["EXDEV", "ENOTSUP", "EPERM", "EOPNOTSUPP"].includes(code ?? "")) throw error;
          await copyFile(partial, target, constants.COPYFILE_EXCL);
        }
      } finally { await rm(partial, { force: true }); }
    }
    // Recheck every selected leaf before publishing completion, including resumed files.
    for (const file of files) {
      const target = path.join(dir, ...file.path.split("/"));
      await this.#directory(root, path.dirname(target), false);
      const actual = await lstat(target);
      if (!actual.isFile() || actual.isSymbolicLink() || actual.size !== file.bytes)
        throw new Error("Real-Debrid payload changed before completion");
    }
    const finalMarker = path.join(dir, MARKER);
    if (!marker.manifest && !marker.legacy)
      await writeFile(finalMarker, encoded, { flag: "wx" });
    else {
      const current = await this.#marker(dir);
      if (current.legacy !== marker.legacy || JSON.stringify(current.manifest) !== JSON.stringify(marker.manifest))
        throw new Error("debrid completion marker changed during verification");
      const temporary = path.join(dir, `.mediarr-${randomUUID()}.part`);
      try {
        await writeFile(temporary, encoded, { flag: "wx" });
        await this.#directory(root, dir, false);
        await rename(temporary, finalMarker);
      } finally { await rm(temporary, { force: true }); }
    }
  }

  async getJobs(config: ClientConfig, filter?: { category?: string; externalIds?: readonly string[] }): Promise<ClientJob[]> {
    const root = this.#downloadDir(config);
    const jobs: ClientJob[] = [];
    for (const torrent of await this.#list(config)) {
      const hash = torrent.hash?.toLowerCase();
      if (!hash || !/^[0-9a-f]{40}$/.test(hash) || !torrent.id) continue;
      const dir = path.join(root, hash);
      const remote = REMOTE_STATE[torrent.status ?? ""] ?? "queued";
      const size = typeof torrent.bytes === "number" ? torrent.bytes : null;
      let state = remote;
      let progress = Math.max(0, Math.min(1, Number(torrent.progress ?? 0) / 100));
      let errorMessage: string | null =
        remote === "failed" ? `Real-Debrid: ${torrent.status}` : null;
      let downloaded: number | null = null;
      if (torrent.status === "waiting_files_selection") {
        // Only the poller's server-owned grab IDs can authorize resuming selection. An unscoped
        // observed-client listing must never select files on somebody else's torrent.
        if (filter?.externalIds?.some((id) => id.toLowerCase() === hash) && await this.authorizeFetch()) {
          // Magnet conversion may not have finished when add() first attempted selection.
          // Repeating the same all-files selection is safe; transport failure stays unknown.
          await this.#call(config, "POST", `/torrents/selectFiles/${encodeURIComponent(torrent.id)}`,
            new URLSearchParams({ files: "all" }).toString(), "application/x-www-form-urlencoded");
        } else errorMessage = "File selection waits for an authorized download intent";
      }
      if (torrent.status === "downloaded") {
        const local = await this.#localBytes(root, dir, hash);
        const fetch = this.#fetches.get(hash) ?? { running: false, failures: 0, error: null };
        downloaded = local.bytes;
        if (local.complete) {
          state = "completed";
          progress = 1;
        } else if (fetch.failures >= MAX_FETCH_FAILURES) {
          state = "failed";
          errorMessage = fetch.error ?? "Fetching from Real-Debrid failed";
        } else {
          progress = size ? Math.min(0.99, local.bytes / size) : 0;
          if (!fetch.running) {
            if (await this.authorizeFetch()) {
              fetch.running = true;
              this.#fetches.set(hash, fetch);
              void this.#fetch(config, torrent, dir)
                .then(() => {
                  this.#fetches.delete(hash);
                })
                .catch((error: unknown) => {
                  fetch.running = false;
                  fetch.failures += 1;
                  fetch.error = error instanceof Error ? error.message : String(error);
                });
            } else
              errorMessage =
                "Ready on Real-Debrid; the local fetch waits until downloads are allowed";
          }
          if (fetch.error && !errorMessage) errorMessage = `Retrying fetch: ${fetch.error}`;
        }
      }
      jobs.push({
        externalId: hash,
        name: torrent.filename ?? hash,
        state,
        progress,
        downloadedBytes: downloaded,
        sizeBytes: size,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        downloadSpeedBytesPerSecond: typeof torrent.speed === "number" ? torrent.speed : null,
        category: null,
        savePath: root,
        contentPath: state === "completed" ? dir : null,
        seeding: false,
        errorMessage,
      });
    }
    return jobs;
  }

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    if (!/^[0-9a-f]{40}$/.test(externalId)) return [];
    const torrent = (await this.#list(config)).find(
      (row) => row.hash?.toLowerCase() === externalId
    );
    if (!torrent?.id) return [];
    const info = await this.#call<RdTorrent>(
      config,
      "GET",
      `/torrents/info/${encodeURIComponent(torrent.id)}`
    );
    const selected = (info?.files ?? []).filter((file) => file.selected === 1);
    if (!selected.length) return [];
    const paths = selected.map((file) => {
      if (typeof file.path !== "string" || typeof file.bytes !== "number")
        throw new Error("Real-Debrid selected file metadata is incomplete");
      return { path: relativeFilePath(file.path), bytes: file.bytes };
    });
    validateFileSet(paths);
    const root = this.#downloadDir(config);
    const local = await this.#localBytes(root, path.join(root, externalId), externalId);
    return selected.map((file, index) => ({
        index: typeof file.id === "number" ? file.id : index,
        path: paths[index]!.path,
        sizeBytes: paths[index]!.bytes,
        progress: local.complete ? 1 : 0,
        priority: "normal" as const,
      }));
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    // local files are Mediarr's to recycle through its own journal, never deleted here
    if (options.deleteData) throw new Error("Real-Debrid removal never deletes local data");
    const torrent = (await this.#list(config)).find(
      (row) => row.hash?.toLowerCase() === externalId
    );
    if (!torrent?.id) return;
    await this.#call(config, "DELETE", `/torrents/delete/${encodeURIComponent(torrent.id)}`);
    this.#fetches.delete(externalId);
  }
}
