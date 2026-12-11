import { createHash } from "node:crypto";
import path from "node:path";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { HttpRequester, SafeRequestOptions, SafeResponse } from "@mediarr/networking";
import { infohashFromMagnet, infohashFromTorrentFile } from "./infohash.js";
import {
  clientBaseUrl,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type ClientJob,
  type ClientJobFile,
  type ConnectionTestResult,
  type DownloadClientAdapter,
} from "./types.js";

/** Clean-room adapter for Flood's published /api contract, including its rTorrent gateway.
 * Contract references: jesec/flood shared/schema/api/torrents.ts, shared/types/Torrent.ts.
 * No direct XML-RPC access or filesystem deletion is exposed by this adapter.
 */
export class FloodAdapter implements DownloadClientAdapter {
  readonly kind = "flood";
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    supportsRemoveWithData: false,
    supportsCategories: true,
    supportsSetCategory: false,
    supportsTags: true,
    supportsSetPriority: false,
    supportsFilePriorities: false,
    reportsFiles: true,
    supportsMoveCompleted: false,
    supportsSeedPolicy: false,
    supportsSeedPolicyRemoval: false,
    reportsTrackers: false,
    supportsReannounce: true,
    supportsTransferLimits: false,
    supportsAlternativeSpeedLimits: false,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
    reportsTransferRates: true,
    reportsInFlightJobs: true,
  } as const;
  readonly #sessions = new Map<string, { key: string; cookie: string }>();
  constructor(private readonly http: HttpRequester) {}

  async #login(config: ClientConfig, force = false): Promise<string> {
    const key = createHash("sha256")
      .update(JSON.stringify([clientBaseUrl(config), config.username, config.password]))
      .digest("hex");
    const cached = this.#sessions.get(config.id);
    if (!force && cached?.key === key) return cached.cookie;
    const response = await this.http.request(`${clientBaseUrl(config)}/api/auth/authenticate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: config.username ?? "", password: config.password ?? "" }),
    });
    const result = response.json() as { success?: boolean } | null;
    const header = response.headers["set-cookie"];
    const cookies = (Array.isArray(header) ? header : header ? [header] : [])
      .map((cookie) => cookie.split(";")[0]!)
      .filter(Boolean)
      .join("; ");
    if (result?.success !== true || !cookies) throw new Error("Flood authentication failed");
    this.#sessions.set(config.id, { key, cookie: cookies });
    return cookies;
  }

  async #call(
    config: ClientConfig,
    endpoint: string,
    method: SafeRequestOptions["method"] = "GET",
    body?: unknown
  ): Promise<SafeResponse> {
    const send = async (cookie: string) =>
      this.http.request(`${clientBaseUrl(config)}/api${endpoint}`, {
        method,
        headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    try {
      return await send(await this.#login(config));
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 401) throw error;
      return send(await this.#login(config, true));
    }
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      await this.#list(config);
      return { ok: true, message: "Flood authentication and torrent inventory are reachable" };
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
    let content = input.fileContent;
    let expected: string | null = content ? infohashFromTorrentFile(content) : null;
    if (!content) {
      if (!input.url) throw new Error("Flood requires torrent metadata or a magnet URL");
      const url = new URL(input.url);
      if (
        !["http:", "https:", "magnet:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        /[\r\n]/.test(input.url)
      )
        throw new Error("Unsupported Flood download URL");
      if (url.protocol === "magnet:") expected = infohashFromMagnet(input.url);
      else {
        content = (
          await this.http.request(input.url, { method: "GET", maxResponseBytes: 8 * 1024 * 1024 })
        ).body;
        expected = infohashFromTorrentFile(content);
      }
    }
    if (!expected) throw new Error("Flood requires valid torrent metadata or a v1 magnet infohash");
    const tags = [
      ...new Set(
        [input.category ?? config.category, input.correlationId].filter((tag): tag is string =>
          Boolean(tag)
        )
      ),
    ];
    if (tags.some((tag) => tag.length > 128 || /[\r\n\0]/.test(tag)))
      throw new Error("Invalid Flood tag");
    const destination =
      typeof config.settings.downloadDir === "string" ? config.settings.downloadDir.trim() : "";
    const common = {
      tags,
      start: input.paused !== true,
      isCompleted: false,
      ...(destination ? { destination } : {}),
    };
    const response = await this.#call(
      config,
      content ? "/torrents/add-files" : "/torrents/add-urls",
      "POST",
      content
        ? { ...common, files: [Buffer.from(content).toString("base64")] }
        : { ...common, urls: [input.url!] }
    );
    const hashes = response.json();
    if (
      !Array.isArray(hashes) ||
      hashes.some((hash) => typeof hash !== "string" || !/^[a-f0-9]{40}$/i.test(hash))
    )
      throw new Error("Flood returned an invalid dispatch response; reconcile before retrying");
    if (hashes.length && !hashes.some((hash: string) => hash.toLowerCase() === expected))
      throw new Error("Flood returned a different torrent identity; reconcile before retrying");
    // Flood may answer 202 and [] while its backend adds asynchronously. Local infohash remains exact.
    return { externalId: expected };
  }

  async #list(config: ClientConfig): Promise<FloodTorrent[]> {
    const result = (await this.#call(config, "/torrents")).json() as {
      torrents?: Record<string, FloodTorrent>;
    } | null;
    if (!result?.torrents || typeof result.torrents !== "object" || Array.isArray(result.torrents))
      throw new Error("Flood returned an invalid torrent inventory");
    const rows = Object.values(result.torrents);
    if (rows.length > 10_000)
      throw new Error("Flood inventory exceeds the safe reconciliation bound");
    for (const row of rows) {
      assertHash(row.hash);
      if (!Array.isArray(row.status) || !Array.isArray(row.tags))
        throw new Error("Flood returned invalid torrent state");
    }
    return rows;
  }

  async getJobs(config: ClientConfig, filter?: { category?: string }): Promise<ClientJob[]> {
    return (await this.#list(config))
      .filter((job) => !filter?.category || job.tags.includes(filter.category))
      .map((job): ClientJob => {
        const flags = new Set(job.status);
        const complete = flags.has("complete") && !flags.has("checking") && !flags.has("moving");
        const style = job.directory.includes("\\") ? path.win32 : path.posix;
        const validName =
          Boolean(job.name) && job.name !== "." && job.name !== ".." && !/[\\/\0]/.test(job.name);
        const contentPath =
          validName && style.isAbsolute(job.directory)
            ? style.basename(job.directory) === job.name
              ? job.directory
              : style.join(job.directory, job.name)
            : null;
        return {
          externalId: job.hash.toLowerCase(),
          name: job.name,
          // Flood's generic error flag includes tracker warnings while transfers still run.
          state: flags.has("error") && flags.has("stopped") && !complete
            ? "failed"
            : complete
              ? "completed"
              : flags.has("stopped")
                ? "paused"
                : "downloading",
          progress: Math.max(0, Math.min(1, job.percentComplete / 100)),
          downloadedBytes: job.bytesDone ?? null,
          sizeBytes: job.sizeBytes ?? null,
          uploadedBytes: job.upTotal ?? null,
          ratio: job.ratio ?? null,
          seedingTimeSeconds: null,
          etaSeconds: job.eta != null && job.eta >= 0 ? job.eta : null,
          downloadSpeedBytesPerSecond: job.downRate ?? null,
          uploadSpeedBytesPerSecond: job.upRate ?? null,
          category:
            filter?.category ??
            (config.category && job.tags.includes(config.category) ? config.category : null),
          tags: [...job.tags],
          savePath: job.directory || null,
          contentPath,
          seeding: complete && flags.has("seeding") && !flags.has("stopped"),
          errorMessage: flags.has("error")
            ? "Flood reports a torrent error; inspect the client for details"
            : null,
          ...(flags.has("error") && !flags.has("stopped") ? { trackerState: "Flood reports a tracker warning; inspect the client for details" } : {}),
        };
      });
  }

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    assertHash(externalId);
    const rows = (await this.#call(config, `/torrents/${externalId}/contents`)).json();
    if (!Array.isArray(rows)) throw new Error("Flood returned an invalid file list");
    return (rows as FloodFile[]).map((file) => ({
      index: file.index,
      path: file.path,
      sizeBytes: file.sizeBytes,
      progress: Math.max(0, Math.min(1, file.percentComplete / 100)),
      priority: file.priority === 0 ? "skip" : file.priority === 2 ? "high" : "normal",
    }));
  }
  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    assertHash(externalId);
    await this.#call(config, "/torrents/stop", "POST", { hashes: [externalId] });
  }
  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    assertHash(externalId);
    await this.#call(config, "/torrents/start", "POST", { hashes: [externalId] });
  }
  async reannounce(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.reannounce");
    assertHash(externalId);
    await this.#call(config, "/torrents/reannounce", "POST", { hashes: [externalId] });
  }
  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    assertHash(externalId);
    if (options.deleteData)
      throw new Error("Flood data deletion is disabled; use Mediarr's journaled storage controls");
    await this.#call(config, "/torrents/delete", "POST", {
      hashes: [externalId],
      deleteData: false,
    });
  }
}
function assertHash(hash: string): void {
  if (typeof hash !== "string" || !/^[a-f0-9]{40}$/i.test(hash))
    throw new Error("Invalid Flood torrent hash");
}
interface FloodTorrent {
  hash: string;
  name: string;
  directory: string;
  status: string[];
  tags: string[];
  percentComplete: number;
  bytesDone?: number;
  sizeBytes?: number;
  upTotal?: number;
  ratio?: number;
  eta?: number;
  downRate?: number;
  upRate?: number;
}
interface FloodFile {
  index: number;
  path: string;
  sizeBytes: number;
  percentComplete: number;
  priority: number;
}
