import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SafeHttpClient } from "@mediarr/networking";
import {
  clientBaseUrl,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type ClientJob,
  type ClientStorageFolder,
  type ConnectionTestResult,
  type DownloadClientAdapter,
} from "./types.js";
import { storageHiLo } from "./storage.js";

/** NZBGet JSON-RPC (/jsonrpc). Auth via URL userinfo is NOT used (SafeHttpClient forbids it);
 * NZBGet accepts HTTP Basic auth headers. */
export class NzbgetAdapter implements DownloadClientAdapter {
  readonly kind = "nzbget";
  readonly capabilities = {
    protocol: "usenet",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    // NZBGet's delete also removes the partially downloaded files from its intermediate directory.
    supportsRemoveWithData: true,
    supportsCategories: true,
    supportsSetCategory: false,
    supportsSetPriority: true,
    // Usenet has no per-file selection, no trackers, no seeding and no announce - the whole notion
    // is torrent-shaped, and declaring it false is what keeps those controls off this client.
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
    supportsAddPaused: true,
    // status.DownloadRate is client-wide; listgroups has no equivalent per-job measurement.
    reportsTransferRates: false,
    reportsInFlightJobs: true,
    supportsTags: false,
  } as const;

  constructor(private readonly http: SafeHttpClient) {}

  async #rpc(config: ClientConfig, method: string, params: unknown[] = [], boundedRead = false): Promise<unknown> {
    const res = await this.http.request(`${clientBaseUrl(config)}/jsonrpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${config.username ?? "nzbget"}:${config.password ?? ""}`).toString("base64")}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      ...(boundedRead ? { timeoutMs: 5000, maxResponseBytes: 64 * 1024 } : {}),
    });
    const body = res.json() as { result?: unknown; error?: { message?: string } };
    if (body.error)
      throw new Error(`NZBGet "${config.name}": ${body.error.message ?? "rpc error"}`);
    return body.result;
  }

  async getStorage(config: ClientConfig): Promise<ClientStorageFolder[]> {
    // https://nzbget.com/documentation/api/status/ — DestDir bytes; InterDir fields since v24.3.
    const status = await this.#rpc(config, "status", [], true) as Record<string, unknown>;
    return ([ ["complete", ""], ["incomplete", "Inter"] ] as const).map(([role, suffix]) => ({
      role, freeBytes: storageHiLo(status[`Free${suffix}DiskSpaceHi`], status[`Free${suffix}DiskSpaceLo`]),
      totalBytes: storageHiLo(status[`Total${suffix}DiskSpaceHi`], status[`Total${suffix}DiskSpaceLo`]), approximate: false,
    }));
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const version = (await this.#rpc(config, "version")) as string;
      return { ok: true, version };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }

  async add(
    cap: EffectCapability,
    config: ClientConfig,
    input: AddDownloadInput
  ): Promise<AddDownloadResult> {
    assertCapability(cap, "ACQUISITION", "download.add");
    const category = input.category ?? config.category ?? "";
    // append(NZBFilename, Content(url or b64), Category, Priority, AddToTop, AddPaused, DupeKey, DupeScore, DupeMode)
    const content = input.fileContent
      ? Buffer.from(input.fileContent).toString("base64")
      : input.url;
    if (!content) throw new Error("NZBGet add requires a url or fileContent");
    const id = (await this.#rpc(config, "append", [
      input.fileName ?? input.releaseTitle ?? "release.nzb",
      content,
      category,
      0,
      false,
      input.paused ?? false,
      "",
      0,
      "SCORE",
    ])) as number;
    if (!id || id <= 0) throw new Error(`NZBGet "${config.name}": append rejected`);
    return { externalId: String(id) };
  }

  async getJobs(config: ClientConfig, filter?: { category?: string }): Promise<ClientJob[]> {
    const groups = await this.#rpc(config, "listgroups") as NzbGroup[];
    const history = await this.#rpc(config, "history", [false]) as NzbHistory[];

    const jobs: ClientJob[] = [];
    for (const g of groups ?? []) {
      if (filter?.category && g.Category !== filter.category) continue;
      const sizeBytes = g.FileSizeHi * 2 ** 32 + g.FileSizeLo;
      const remaining = g.RemainingSizeHi * 2 ** 32 + g.RemainingSizeLo;
      const progress = sizeBytes > 0 ? (sizeBytes - remaining) / sizeBytes : 0;
      jobs.push({
        externalId: String(g.NZBID),
        name: g.NZBName,
        state: g.Status.includes("PAUSED")
          ? "paused"
          : g.Status === "QUEUED"
            ? "queued"
            : "downloading",
        progress,
        ...(/^(?:PP_|LOADING_PARS|VERIFYING_|REPAIRING|UNPACKING|MOVING|RENAMING|EXECUTING_SCRIPT|POSTPROCESSING)/.test(g.Status) ? { busy: true } : {}),
        sizeBytes,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: g.Category || null,
        ...(typeof g.Category === "string" ? { nativeCategory: g.Category } : {}),
        savePath: g.DestDir || null,
        contentPath: g.DestDir || null,
        seeding: false,
        errorMessage: null,
      });
    }
    for (const h of history ?? []) {
      if (h.Kind !== "NZB") continue;
      if (filter?.category && h.Category !== filter.category) continue;
      const failed = h.Status.startsWith("FAILURE") || h.Status.startsWith("DELETED") || /^WARNING\/(?:DAMAGED|REPAIRABLE|PASSWORD)(?:$|\/)/.test(h.Status);
      const completed = h.Status === "SUCCESS" || h.Status.startsWith("SUCCESS/");
      jobs.push({
        externalId: String(h.NZBID),
        name: h.Name,
        // Out-of-space and unknown warnings need an operator, not import or content blocklisting.
        state: failed ? "failed" : completed ? "completed" : "paused",
        progress: failed ? 0 : 1,
        sizeBytes: h.FileSizeHi * 2 ** 32 + h.FileSizeLo,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: h.Category || null,
        ...(typeof h.Category === "string" ? { nativeCategory: h.Category } : {}),
        savePath: h.DestDir || null,
        contentPath: h.FinalDir || h.DestDir || null,
        seeding: false,
        errorMessage: completed ? null : h.Status,
      });
    }
    return jobs;
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    await this.#rpc(config, "editqueue", ["GroupPause", "", [Number(externalId)]]);
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    await this.#rpc(config, "editqueue", ["GroupResume", "", [Number(externalId)]]);
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    const command = options.deleteData ? "GroupDelete" : "GroupFinalDelete";
    const queueResult = (await this.#rpc(config, "editqueue", [
      command,
      "",
      [Number(externalId)],
    ])) as boolean;
    if (!queueResult) {
      await this.#rpc(config, "editqueue", ["HistoryDelete", "", [Number(externalId)]]).catch(
        () => undefined
      );
    }
  }

  async setPriority(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priority: "top" | "normal"
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setPriority");
    await this.#rpc(config, "editqueue", [
      priority === "top" ? "GroupMoveTop" : "GroupMoveBottom",
      "",
      [Number(externalId)],
    ]);
  }
}

interface NzbGroup {
  NZBID: number;
  NZBName: string;
  Status: string;
  Category: string;
  DestDir: string;
  FileSizeHi: number;
  FileSizeLo: number;
  RemainingSizeHi: number;
  RemainingSizeLo: number;
}

interface NzbHistory {
  NZBID: number;
  Kind: string;
  Name: string;
  Status: string;
  Category: string;
  DestDir: string;
  FinalDir: string;
  FileSizeHi: number;
  FileSizeLo: number;
}
