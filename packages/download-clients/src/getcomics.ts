import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { DownloadDispatchRejected } from "./errors.js";
import type {
  AddDownloadInput,
  AddDownloadResult,
  ClientCapabilities,
  ClientConfig,
  ClientJob,
  ConnectionTestResult,
  DownloadClientAdapter,
  NormalizedJobState,
} from "./types.js";

/**
 * Built-in GetComics downloader (Mylar's "DDL(GetComics)"). A GetComics release is a post page, not
 * a file: this adapter opens the post, picks a mirror and downloads the comic into its own folder
 * under `downloadDir` (one folder per post). Like Real-Debrid, files are written as `.part`, renamed,
 * and only then is a completion marker written, so the importer never sees a partial file.
 *
 * Mirrors, in the configured order (default MediaFire → PixelDrain → the site's own server):
 * - MediaFire: the file page names a direct download link.
 * - PixelDrain: the public file API, unless the file asks for a captcha (popular files do).
 * - main server: a direct file link, often behind a browser check.
 * Mediarr never solves a browser check or captcha (owner decision 2026-10-28): such a mirror is
 * skipped with its reason and the next one is tried. MEGA and TeraBox are not supported.
 *
 * State lives on disk, so it survives restarts: `<downloadDir>/<job>/.mediarr-request.json` is
 * written by add(), `.mediarr-complete` after the file is verified. The download writes files, so it
 * runs only while `authorizeFetch` allows it (observe mode and deny-all keep it closed).
 */

export type GetComicsMirror = "mediafire" | "pixeldrain" | "main";
export const GETCOMICS_MIRRORS: readonly GetComicsMirror[] = ["mediafire", "pixeldrain", "main"];
const DEFAULT_SITES = ["getcomics.org", "getcomics.info"];
const REQUEST_FILE = ".mediarr-request.json";
const MARKER = ".mediarr-complete";
const MAX_FETCH_FAILURES = 3;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_JOBS = 5000;
/** What the comics import accepts: zip and rar archives (it checks their signature too). */
const COMIC_EXTENSIONS = new Set([".cbz", ".cbr", ".zip", ".rar"]);
const JOB_ID = /^[0-9a-f]{32}$/;

export interface GetComicsLink {
  /** what the button says: "DOWNLOAD NOW", "PIXELDRAIN", "MEDIAFIRE", "MEGA", … */
  label: string;
  mirror: GetComicsMirror | "unsupported";
  url: string;
}

export interface GetComicsVariant {
  /** e.g. "Saga #66 (HD-Digital)"; null when the post names no variant */
  name: string | null;
  sizeBytes: number | null;
  links: GetComicsLink[];
}

interface JobRequest {
  version: 1;
  url: string;
  title: string;
  createdAt: string;
}

interface CompletionMarker {
  version: 1;
  url: string;
  file: string;
  bytes: number;
  mirror: GetComicsMirror;
}

interface FetchState {
  running: boolean;
  failures: number;
  error: string | null;
  partial: string | null;
  sizeBytes: number | null;
}

function mirrorFor(label: string): GetComicsMirror | "unsupported" {
  const text = label.toLowerCase();
  if (text.includes("mediafire")) return "mediafire";
  if (text.includes("pixeldrain") || text.includes("pixel drain")) return "pixeldrain";
  if (/download now|main server|^download$/.test(text.trim())) return "main";
  return "unsupported";
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d{1,7});/g, (whole, code: string) => {
      const value = Number(code);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (whole, code: string) => {
      const value = parseInt(code, 16);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
    })
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;| /g, " ");
}

function sizeBytes(text: string): number | null {
  const match = /([0-9]+(?:[.,][0-9]+)?)\s*(KB|MB|GB)\b/i.exec(text);
  if (!match) return null;
  const power = { KB: 1, MB: 2, GB: 3 }[match[2]!.toUpperCase() as "KB" | "MB" | "GB"];
  const bytes = Math.round(Number(match[1]!.replace(",", ".")) * 1024 ** power);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

/**
 * Parses the download section of a GetComics post: each variant paragraph ("<strong>Saga #66
 * (HD-Digital)</strong> … Size : 38 MB") is followed by its buttons. Buttons before any variant
 * paragraph form one unnamed variant. Only https links are kept; "Read Online" is not a download.
 */
export function parseGetComicsPost(html: string, postUrl: string): GetComicsVariant[] {
  const start = html.search(/<section[^>]*class="[^"]*\bpost-contents\b/i);
  const body = start >= 0 ? html.slice(start) : html;
  const end = body.search(/<\/section>/i);
  const contents = end >= 0 ? body.slice(0, end) : body;
  const tokens: Array<{ at: number; variant?: { name: string; size: number | null }; link?: GetComicsLink }> = [];
  for (const match of contents.matchAll(/<p[^>]*>\s*<strong>([^<]{1,200})<\/strong>\s*<br\s*\/?>([\s\S]{0,600}?)<\/p>/gi)) {
    const detail = match[2]!;
    if (!/Size\s*:/i.test(detail)) continue;
    tokens.push({
      at: match.index,
      variant: { name: decodeEntities(match[1]!).trim(), size: sizeBytes(detail.replace(/<[^>]*>/g, " ")) },
    });
  }
  for (const match of contents.matchAll(/<a\b([^>]*)>([\s\S]{0,200}?)<\/a>/gi)) {
    const attributes = match[1]!;
    if (!/class="[^"]*\baio-/i.test(attributes)) continue;
    const href = /href="([^"]+)"/i.exec(attributes)?.[1];
    if (!href) continue;
    const label = decodeEntities(
      /title="([^"]*)"/i.exec(attributes)?.[1] ?? match[2]!.replace(/<[^>]*>/g, "")
    ).trim();
    if (/read online/i.test(label)) continue;
    let url: URL;
    try {
      url = new URL(decodeEntities(href), postUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.username || url.password) continue;
    tokens.push({ at: match.index, link: { label, mirror: mirrorFor(label), url: url.toString() } });
  }
  tokens.sort((a, b) => a.at - b.at);
  const variants: GetComicsVariant[] = [];
  let current: GetComicsVariant | null = null;
  for (const token of tokens) {
    if (token.variant) {
      current = { name: token.variant.name, sizeBytes: token.variant.size, links: [] };
      variants.push(current);
    } else if (token.link) {
      if (!current) {
        current = { name: null, sizeBytes: null, links: [] };
        variants.push(current);
      }
      current.links.push(token.link);
    }
  }
  return variants.filter((variant) => variant.links.length > 0);
}

/** The id of a post: stable across retries so a repeated add() lands on the same job. */
export function getComicsJobId(postUrl: string): string {
  return createHash("sha256").update(postUrl).digest("hex").slice(0, 32);
}

export function safeComicFileName(name: string): string {
  const base = path.posix
    .basename(name.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_");
  const trimmed = base.trim().replace(/^\.+/, "").replace(/[ .]+$/, "").normalize("NFC");
  if (!trimmed) throw new Error("comic file has no usable name");
  const extension = path.extname(trimmed).toLowerCase();
  if (!COMIC_EXTENSIONS.has(extension)) throw new Error(`comic file type ${extension || "(none)"} is not accepted`);
  const stem = trimmed.slice(0, trimmed.length - extension.length).slice(0, 220);
  const safe = `${stem}${extension}`;
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) ? `_${safe}` : safe;
}

function fileNameFromUrl(raw: string): string | null {
  try {
    const last = new URL(raw).pathname.split("/").filter(Boolean).at(-1);
    return last ? decodeURIComponent(last.replace(/\+/g, " ")) : null;
  } catch {
    return null;
  }
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name.toLowerCase()];
  return typeof value === "string" ? value : Array.isArray(value) ? (value[0] ?? null) : null;
}

/** True for a zip ("PK") or rar ("Rar!") signature: a host's error page never passes as a comic. */
async function isComicArchive(file: string): Promise<boolean> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    return (head[0] === 0x50 && head[1] === 0x4b) || head.toString("latin1") === "Rar!";
  } finally {
    await handle.close();
  }
}

/** A mirror that cannot serve this file right now; the next mirror is tried. */
class MirrorSkipped extends Error {}

interface ResolvedFile {
  url: string;
  fileName: string | null;
  sizeBytes: number | null;
}

export class GetComicsAdapter implements DownloadClientAdapter {
  readonly kind = "getcomics";
  readonly capabilities: ClientCapabilities = {
    protocol: "direct",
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
    reportsFiles: false,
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
    reportsTransferRates: false,
    reportsInFlightJobs: true,
  };
  readonly #fetches = new Map<string, FetchState>();

  constructor(
    private readonly http: Pick<SafeHttpClient, "request" | "downloadToFile">,
    private readonly authorizeFetch: () => Promise<boolean> = async () => false
  ) {}

  #downloadDir(config: ClientConfig): string {
    const dir = config.settings.downloadDir;
    if (typeof dir !== "string" || !path.isAbsolute(dir.trim()))
      throw new Error("GetComics needs an absolute local download directory");
    return path.resolve(dir.trim());
  }

  #sites(config: ClientConfig): string[] {
    const raw = config.settings.sites;
    const sites = Array.isArray(raw)
      ? raw.filter((site): site is string => typeof site === "string" && /^[a-z0-9.-]{1,253}$/i.test(site))
      : [];
    return (sites.length ? sites : DEFAULT_SITES).map((site) => site.toLowerCase());
  }

  #mirrors(config: ClientConfig): GetComicsMirror[] {
    const raw = config.settings.mirrors;
    const chosen = Array.isArray(raw)
      ? raw.filter((mirror): mirror is GetComicsMirror => GETCOMICS_MIRRORS.includes(mirror as GetComicsMirror))
      : [];
    return chosen.length ? [...new Set(chosen)] : [...GETCOMICS_MIRRORS];
  }

  /** Only post pages of the configured sites are accepted; never a file or redirect link. */
  #postUrl(config: ClientConfig, raw: string | undefined): string {
    let url: URL;
    try {
      url = new URL(raw ?? "");
    } catch {
      throw new DownloadDispatchRejected("GetComics needs the post page address of the release");
    }
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !this.#sites(config).some((site) => host === site || host === `www.${site}`) ||
      /^\/dls\//i.test(url.pathname) ||
      url.pathname === "/"
    )
      throw new DownloadDispatchRejected("Only GetComics post pages can be downloaded by this client");
    url.hash = "";
    return url.toString();
  }

  async #ensureRoot(root: string, create: boolean): Promise<string> {
    if (create) await mkdir(root, { recursive: true });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("GetComics download root is not a regular directory");
    return realpath(root);
  }

  /** The job folder, created on demand; never a symlink or anything outside the root. */
  async #jobDir(root: string, id: string, create: boolean): Promise<string> {
    if (!JOB_ID.test(id)) throw new Error("GetComics job id is malformed");
    const rootReal = await this.#ensureRoot(root, create);
    const dir = path.join(root, id);
    if (create) await mkdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("GetComics job folder is not a regular directory");
    if (path.dirname(await realpath(dir)) !== rootReal) throw new Error("GetComics job folder escapes its download root");
    return dir;
  }

  async #readJson<T>(file: string): Promise<T | null> {
    const before = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!before) return null;
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_STATE_BYTES) throw new Error("GetComics state file is unsafe");
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      return JSON.parse(await handle.readFile("utf8")) as T;
    } finally {
      await handle.close();
    }
  }

  async #request(dir: string): Promise<JobRequest | null> {
    const request = await this.#readJson<JobRequest>(path.join(dir, REQUEST_FILE)).catch(() => null);
    return request && request.version === 1 && typeof request.url === "string" && typeof request.title === "string" ? request : null;
  }

  /** A marker only counts while the file it names is still there with exactly its size. */
  async #completed(dir: string, request: JobRequest): Promise<CompletionMarker | null> {
    const marker = await this.#readJson<CompletionMarker>(path.join(dir, MARKER)).catch(() => null);
    if (!marker || marker.version !== 1 || marker.url !== request.url || typeof marker.file !== "string") return null;
    if (safeComicFileName(marker.file) !== marker.file) return null;
    const file = await lstat(path.join(dir, marker.file)).catch(() => null);
    return file && file.isFile() && !file.isSymbolicLink() && file.size === marker.bytes ? marker : null;
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const root = this.#downloadDir(config);
      await this.#ensureRoot(root, false);
      const site = this.#sites(config)[0]!;
      await this.http.request(`https://${site}/`, { timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024 });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async add(cap: EffectCapability, config: ClientConfig, input: AddDownloadInput): Promise<AddDownloadResult> {
    assertCapability(cap, "ACQUISITION", "download.add");
    const url = this.#postUrl(config, input.url);
    const id = getComicsJobId(url);
    const dir = await this.#jobDir(this.#downloadDir(config), id, true);
    const existing = await this.#request(dir);
    if (existing) {
      if (existing.url !== url) throw new Error("GetComics job folder belongs to another post");
      return { externalId: id };
    }
    const request: JobRequest = {
      version: 1,
      url,
      title: (input.releaseTitle ?? url).slice(0, 300),
      createdAt: new Date().toISOString(),
    };
    await writeFile(path.join(dir, REQUEST_FILE), JSON.stringify(request), { flag: "wx" });
    return { externalId: id };
  }

  async #resolve(mirror: GetComicsMirror, link: GetComicsLink, siteHosts: string[]): Promise<ResolvedFile> {
    // GetComics buttons point at /dls/… redirects on the site itself; follow exactly one hop.
    let target = link.url;
    const linkHost = new URL(link.url).hostname.toLowerCase();
    if (siteHosts.some((site) => linkHost === site || linkHost === `www.${site}`)) {
      const hop = await this.http.request(link.url, { redirect: "manual", timeoutMs: 30_000, maxResponseBytes: 256 * 1024 });
      const location = headerValue(hop.headers, "location");
      if (hop.statusCode < 300 || hop.statusCode >= 400 || !location)
        throw new MirrorSkipped(`${link.label} link did not lead to a file host`);
      target = new URL(location, link.url).toString();
    }
    const host = new URL(target).hostname.toLowerCase();
    if (mirror === "pixeldrain") {
      const id = /^\/(?:u|api\/file)\/([A-Za-z0-9]{4,32})/.exec(new URL(target).pathname)?.[1];
      if (!/(^|\.)pixeldrain\.com$/.test(host) || !id) throw new MirrorSkipped("PixelDrain link has an unexpected form");
      const info = (await this.http.request(`https://pixeldrain.com/api/file/${id}/info`, {
        timeoutMs: 30_000,
        maxResponseBytes: 256 * 1024,
      })).json() as { name?: unknown; size?: unknown; availability?: unknown; can_download?: unknown };
      if (typeof info.availability === "string" && info.availability !== "")
        throw new MirrorSkipped("PixelDrain asks for a captcha for this file; Mediarr does not solve captchas");
      if (info.can_download === false) throw new MirrorSkipped("PixelDrain does not allow downloading this file");
      return {
        url: `https://pixeldrain.com/api/file/${id}?download`,
        fileName: typeof info.name === "string" ? info.name : null,
        sizeBytes: typeof info.size === "number" && Number.isSafeInteger(info.size) ? info.size : null,
      };
    }
    if (mirror === "mediafire") {
      if (!/(^|\.)mediafire\.com$/.test(host)) throw new MirrorSkipped("MediaFire link has an unexpected form");
      const page = (await this.http.request(target, { timeoutMs: 30_000, maxResponseBytes: 2 * 1024 * 1024 })).text();
      const button = /<a\b[^>]*\bid="downloadButton"[^>]*>/i.exec(page)?.[0];
      const href = button ? /href="(https:\/\/download\d{1,6}\.mediafire\.com\/[^"]+)"/i.exec(button)?.[1] : undefined;
      if (!href) throw new MirrorSkipped("MediaFire did not offer a download for this file");
      const url = decodeEntities(href);
      return { url, fileName: fileNameFromUrl(url), sizeBytes: null };
    }
    // main server: the redirect target is the file itself
    return { url: target, fileName: fileNameFromUrl(target), sizeBytes: null };
  }

  /** Opens the post, tries mirrors in order, downloads one file, marker last. */
  async #fetch(config: ClientConfig, request: JobRequest, dir: string, state: FetchState): Promise<void> {
    const page = (await this.http.request(request.url, { timeoutMs: 30_000, maxResponseBytes: 4 * 1024 * 1024 })).text();
    const variants = parseGetComicsPost(page, request.url);
    if (!variants.length) throw new Error("The GetComics post has no download links");
    const sites = this.#sites(config);
    const reasons: string[] = [];
    // The first variant is the post's best edition (HD before SD); later variants are fallbacks.
    for (const variant of variants) {
      for (const mirror of this.#mirrors(config)) {
        for (const link of variant.links.filter((candidate) => candidate.mirror === mirror)) {
          try {
            const resolved = await this.#resolve(mirror, link, sites);
            const fileName = safeComicFileName(resolved.fileName ?? "");
            const expected = resolved.sizeBytes ?? null;
            if (expected !== null && expected > MAX_FILE_BYTES) throw new MirrorSkipped("file is larger than the supported bound");
            const partial = path.join(dir, `.mediarr-${randomUUID()}.part`);
            state.partial = partial;
            state.sizeBytes = expected ?? variant.sizeBytes;
            try {
              const response = await this.http.downloadToFile(resolved.url, partial, {
                resumeAttempts: 3,
                timeoutMs: 6 * 60 * 60 * 1000,
                maxResponseBytes: expected ?? MAX_FILE_BYTES,
              });
              const type = headerValue(response.headers, "content-type") ?? "";
              if (/^text\/html/i.test(type)) throw new MirrorSkipped(`${link.label} served a web page instead of the file`);
              const actual = await lstat(partial);
              if (!actual.isFile() || actual.isSymbolicLink() || actual.size === 0 || (expected !== null && actual.size !== expected))
                throw new MirrorSkipped(`${link.label} delivered a file of unexpected size`);
              if (!(await isComicArchive(partial)))
                throw new MirrorSkipped(`${link.label} delivered something that is not a comic archive`);
              await this.#jobDir(this.#downloadDir(config), path.basename(dir), false);
              const target = path.join(dir, fileName);
              const existing = await lstat(target).catch(() => null);
              if (existing) throw new Error("A file with this name already exists in the job folder; review required");
              await rename(partial, target);
              const marker: CompletionMarker = { version: 1, url: request.url, file: fileName, bytes: actual.size, mirror };
              await writeFile(path.join(dir, MARKER), JSON.stringify(marker), { flag: "wx" });
              return;
            } finally {
              state.partial = null;
              await rm(partial, { force: true });
            }
          } catch (error) {
            if (error instanceof MirrorSkipped) reasons.push(error.message);
            else if (error instanceof HttpRequestError)
              reasons.push(
                error.statusCode === 403 || error.statusCode === 503
                  ? `${link.label}: the file host asks for a browser check (HTTP ${error.statusCode}); Mediarr does not solve those`
                  : `${link.label}: ${error.message}`
              );
            else throw error;
          }
        }
      }
    }
    const unsupported = variants.flatMap((variant) => variant.links).filter((link) => link.mirror === "unsupported");
    if (unsupported.length)
      reasons.push(`not supported: ${[...new Set(unsupported.map((link) => link.label))].join(", ")}`);
    throw new Error(`No mirror could deliver the file. ${reasons.join("; ")}`.slice(0, 1000));
  }

  async getJobs(config: ClientConfig, filter?: { category?: string; externalIds?: readonly string[] }): Promise<ClientJob[]> {
    const root = this.#downloadDir(config);
    const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const wanted = filter?.externalIds ? new Set(filter.externalIds) : null;
    const jobs: ClientJob[] = [];
    for (const id of entries.filter((entry) => JOB_ID.test(entry)).slice(0, MAX_JOBS)) {
      if (wanted && !wanted.has(id)) continue;
      let dir: string;
      try {
        dir = await this.#jobDir(root, id, false);
      } catch {
        continue;
      }
      const request = await this.#request(dir);
      if (!request) continue;
      const done = await this.#completed(dir, request);
      const fetch = this.#fetches.get(id) ?? { running: false, failures: 0, error: null, partial: null, sizeBytes: null };
      let state: NormalizedJobState = "queued";
      let progress = 0;
      let downloaded: number | null = null;
      let errorMessage: string | null = null;
      if (done) {
        state = "completed";
        progress = 1;
        downloaded = done.bytes;
        this.#fetches.delete(id);
      } else if (fetch.failures >= MAX_FETCH_FAILURES && !fetch.running) {
        state = "failed";
        errorMessage = fetch.error ?? "Downloading from GetComics failed";
      } else {
        // Only the poller's server-owned grab ids may start a download; an unscoped listing
        // (activity, observation) only reports.
        const owned = filter?.externalIds?.includes(id) === true;
        if (!fetch.running && owned) {
          if (await this.authorizeFetch()) {
            fetch.running = true;
            this.#fetches.set(id, fetch);
            void this.#fetch(config, request, dir, fetch)
              .then(() => {
                fetch.running = false;
                fetch.error = null;
              })
              .catch((error: unknown) => {
                fetch.running = false;
                fetch.failures += 1;
                fetch.error = error instanceof Error ? error.message : String(error);
              });
          } else errorMessage = "Waiting until downloads are allowed";
        }
        if (fetch.running) {
          state = "downloading";
          const partial = fetch.partial ? await lstat(fetch.partial).catch(() => null) : null;
          downloaded = partial?.size ?? 0;
          progress = fetch.sizeBytes ? Math.min(0.99, downloaded / fetch.sizeBytes) : 0;
        }
        if (fetch.error && !errorMessage) errorMessage = `Retrying: ${fetch.error}`;
      }
      jobs.push({
        externalId: id,
        name: request.title,
        state,
        progress,
        downloadedBytes: downloaded,
        sizeBytes: done?.bytes ?? fetch.sizeBytes,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: null,
        savePath: root,
        contentPath: state === "completed" ? dir : null,
        seeding: false,
        errorMessage,
      });
    }
    return jobs;
  }

  async remove(cap: EffectCapability, config: ClientConfig, externalId: string, options: { deleteData: boolean }): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    // downloaded files are Mediarr's to recycle through its own journal, never deleted here
    if (options.deleteData) throw new Error("GetComics removal never deletes downloaded files");
    if (!JOB_ID.test(externalId)) return;
    if (this.#fetches.get(externalId)?.running) throw new Error("This GetComics download is still running");
    let dir: string;
    try {
      dir = await this.#jobDir(this.#downloadDir(config), externalId, false);
    } catch {
      return;
    }
    // Forget the job: without its request file it is no longer listed; payload files stay.
    const tombstone = path.join(dir, `.mediarr-removed-${randomUUID()}`);
    await rename(path.join(dir, REQUEST_FILE), tombstone).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rm(tombstone, { force: true });
    this.#fetches.delete(externalId);
  }
}
