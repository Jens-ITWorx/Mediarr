import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { HttpRequester } from "@mediarr/networking";
import { infohashFromMagnet, infohashFromTorrentFile } from "./infohash.js";
import {
  clientBaseUrl,
  completeTorrentInventory,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type ClientJob,
  type ClientJobFile,
  type ConnectionTestResult,
  type DownloadClientAdapter,
} from "./types.js";
import {
  XmlRpcBase64,
  decodeMethodResponse,
  encodeMethodCall,
  type XmlRpcValue,
} from "./xmlrpc.js";

/**
 * rTorrent over XML-RPC (master TODO 92), e.g. the /RPC2 endpoint ruTorrent or an nginx SCGI bridge
 * exposes. Labels use the ruTorrent convention (d.custom1). Removal never deletes data: rTorrent's
 * d.erase only drops the torrent; files stay for Mediarr's journaled storage controls.
 */
const FIELDS = [
  "d.hash=",
  "d.name=",
  "d.size_bytes=",
  "d.completed_bytes=",
  "d.up.total=",
  "d.ratio=",
  "d.custom1=",
  "d.directory=",
  "d.base_path=",
  "d.state=",
  "d.is_active=",
  "d.complete=",
  "d.message=",
  "d.down.rate=",
  "d.up.rate=",
  "d.hashing=",
] as const;

export class RtorrentAdapter implements DownloadClientAdapter {
  readonly kind = "rtorrent";
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    supportsRemoveWithData: false,
    supportsCategories: true,
    supportsSetCategory: true,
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
    supportsSeedingState: true,
    supportsAddPaused: true,
    reportsTransferRates: true,
    reportsInFlightJobs: true,
  } as const;
  constructor(private readonly http: HttpRequester) {}

  async #call(
    config: ClientConfig,
    method: string,
    params: (XmlRpcValue | XmlRpcBase64)[] = []
  ): Promise<XmlRpcValue> {
    const rpcPath =
      typeof config.settings.rpcPath === "string" && config.settings.rpcPath.trim()
        ? config.settings.rpcPath.trim()
        : "/RPC2";
    if (!rpcPath.startsWith("/") || rpcPath.includes(".."))
      throw new Error("Invalid rTorrent RPC path");
    const headers: Record<string, string> = { "content-type": "text/xml" };
    if (config.username || config.password)
      headers.authorization = `Basic ${Buffer.from(`${config.username ?? ""}:${config.password ?? ""}`).toString("base64")}`;
    const response = await this.http.request(`${clientBaseUrl(config)}${rpcPath}`, {
      method: "POST",
      headers,
      body: encodeMethodCall(method, params),
      maxResponseBytes: 32 * 1024 * 1024,
    });
    if (response.statusCode < 200 || response.statusCode >= 300)
      throw new Error(`rTorrent XML-RPC answered HTTP ${response.statusCode}`);
    return decodeMethodResponse(response.text());
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const version = await this.#call(config, "system.client_version");
      return {
        ok: true,
        message: `rTorrent ${String(version)} reachable over XML-RPC`,
        version: String(version),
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
    const label = input.category ?? config.category ?? null;
    if (label && !/^[\w .-]{1,64}$/.test(label)) throw new Error("Invalid rTorrent label");
    const directory =
      typeof config.settings.downloadDir === "string" ? config.settings.downloadDir.trim() : "";
    if (directory && (/[\r\n"\\]/.test(directory) || !directory.startsWith("/")))
      throw new Error("Invalid rTorrent download directory");
    const commands = [
      ...(label ? [`d.custom1.set="${label}"`] : []),
      ...(directory ? [`d.directory.set="${directory}"`] : []),
      ...(input.correlationId && /^[\w-]{1,64}$/.test(input.correlationId)
        ? [`d.custom2.set="${input.correlationId}"`]
        : []),
    ];
    const start = input.paused !== true;
    if (input.fileContent) {
      const externalId = infohashFromTorrentFile(input.fileContent);
      await this.#call(config, start ? "load.raw_start" : "load.raw", [
        "",
        new XmlRpcBase64(input.fileContent),
        ...commands,
      ]);
      return { externalId };
    }
    if (!input.url) throw new Error("rTorrent add requires torrent metadata or a magnet URL");
    if (!input.url.startsWith("magnet:") || /[\r\n"]/.test(input.url))
      throw new Error("rTorrent accepts torrent files or magnet links only");
    const externalId = infohashFromMagnet(input.url);
    if (!externalId) throw new Error("rTorrent requires a v1 magnet infohash");
    await this.#call(config, start ? "load.start" : "load.normal", ["", input.url, ...commands]);
    return { externalId };
  }

  /** The authenticated RPC d.multicall2 main view is unfiltered; malformed rows are fatal. */
  async getJobsSnapshot(config: ClientConfig) {
    return completeTorrentInventory(await this.getJobs(config));
  }

  async getJobs(config: ClientConfig, filter?: { category?: string }): Promise<ClientJob[]> {
    const rows = await this.#call(config, "d.multicall2", ["", "main", ...FIELDS]);
    if (!Array.isArray(rows)) throw new Error("rTorrent returned an invalid torrent list");
    if (rows.length > 10_000)
      throw new Error("rTorrent inventory exceeds the safe reconciliation bound");
    return rows.flatMap((row): ClientJob[] => {
      if (!Array.isArray(row) || row.length < FIELDS.length)
        throw new Error("rTorrent returned an incomplete torrent row");
      const [
        hash,
        name,
        size,
        done,
        up,
        ratio,
        label,
        directory,
        basePath,
        state,
        active,
        complete,
        message,
        downRate,
        upRate,
        hashing,
      ] = row as (string | number)[];
      if (typeof hash !== "string" || !/^[A-Fa-f0-9]{40}$/.test(hash) || typeof name !== "string")
        throw new Error("rTorrent returned an invalid torrent row");
      if (filter?.category && label !== filter.category) return [];
      const sizeBytes = Number(size) || null;
      const isComplete = Number(complete) === 1 && Number(hashing) === 0;
      const started = Number(state) === 1;
      const note = typeof message === "string" ? message : "";
      // d.message routinely carries transient tracker errors on a healthy torrent; only a stopped,
      // incomplete torrent with a non-tracker message (e.g. a storage/hash error) has failed.
      const failed = note.length > 0 && !isComplete && !started && !/^\s*tracker\b/i.test(note);
      return [
        {
          externalId: hash.toLowerCase(),
          name: String(name),
          state: failed
            ? "failed"
            : isComplete
              ? "completed"
              : !started || Number(active) !== 1
                ? "paused"
                : "downloading",
          progress: sizeBytes ? Math.max(0, Math.min(1, Number(done) / sizeBytes)) : 0,
          downloadedBytes: Number(done),
          sizeBytes,
          uploadedBytes: Number(up),
          ratio: Number(ratio) / 1000,
          seedingTimeSeconds: null,
          etaSeconds: null,
          downloadSpeedBytesPerSecond: Number(downRate),
          uploadSpeedBytesPerSecond: Number(upRate),
          category: label ? String(label) : null,
          savePath: directory ? String(directory) : null,
          contentPath: basePath ? String(basePath) : null,
          seeding: isComplete && started && Number(active) === 1,
          errorMessage: note ? note.slice(0, 300) : null,
        },
      ];
    });
  }

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    assertHash(externalId);
    const rows = await this.#call(config, "f.multicall", [
      externalId.toUpperCase(),
      "",
      "f.path=",
      "f.size_bytes=",
      "f.completed_chunks=",
      "f.size_chunks=",
      "f.priority=",
    ]);
    if (!Array.isArray(rows)) throw new Error("rTorrent returned an invalid file list");
    return rows.flatMap((row, index): ClientJobFile[] => {
      if (!Array.isArray(row)) return [];
      const [filePath, size, chunksDone, chunks, priority] = row as (string | number)[];
      return [
        {
          index,
          path: String(filePath),
          sizeBytes: Number(size),
          progress: Number(chunks) ? Math.min(1, Number(chunksDone) / Number(chunks)) : 0,
          priority: Number(priority) === 0 ? "skip" : Number(priority) === 2 ? "high" : "normal",
        },
      ];
    });
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    assertHash(externalId);
    await this.#call(config, "d.stop", [externalId.toUpperCase()]);
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    assertHash(externalId);
    await this.#call(config, "d.start", [externalId.toUpperCase()]);
  }

  async setCategory(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    category: string | null
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setCategory");
    assertHash(externalId);
    if (category && !/^[\w .-]{1,64}$/.test(category)) throw new Error("Invalid rTorrent label");
    await this.#call(config, "d.custom1.set", [externalId.toUpperCase(), category ?? ""]);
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
      throw new Error(
        "rTorrent data deletion is disabled; use Mediarr's journaled storage controls"
      );
    await this.#call(config, "d.erase", [externalId.toUpperCase()]);
  }
}

function assertHash(hash: string): void {
  if (typeof hash !== "string" || !/^[a-f0-9]{40}$/i.test(hash))
    throw new Error("Invalid rTorrent torrent hash");
}
