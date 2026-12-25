import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { HttpRequester } from "@mediarr/networking";
import { DownloadDispatchRejected } from "./errors.js";
import { infohashFromTorrentFile } from "./infohash.js";
import {
  clientBaseUrl,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientCapabilities,
  type ClientConfig,
  type ClientJob,
  type ClientJobFile,
  type ConnectionTestResult,
  type DownloadClientAdapter,
} from "./types.js";

/** aria2 JSON-RPC: https://aria2.github.io/manual/en/html/aria2c.html#rpc-interface */
export class Aria2Adapter implements DownloadClientAdapter {
  readonly kind = "aria2";
  readonly capabilities: ClientCapabilities;

  constructor(private readonly http: HttpRequester) {
    this.capabilities = {
      protocol: "torrent",
      supportedFilePriorities: [],
      filePriorityNormalization: {},
      supportsPause: true,
      supportsRemove: true,
      supportsRemoveWithData: false,
      supportsCategories: false,
      supportsSetCategory: false,
      supportsTags: false,
      supportsSetPriority: true,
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
    };
  }

  async #rpc<T>(config: ClientConfig, method: string, params: unknown[] = []): Promise<T> {
    const id = randomUUID();
    const base = clientBaseUrl(config).replace(/\/$/, "");
    const url = base.endsWith("/jsonrpc") ? base : `${base}/jsonrpc`;
    const response = await this.http.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: `aria2.${method}`,
        params: [...(config.apiKey ? [`token:${config.apiKey}`] : []), ...params],
      }),
    });
    const body = response.json() as { id?: unknown; result?: T; error?: { code?: unknown } } | null;
    if (!body || body.id !== id) throw new Error("aria2 returned an invalid RPC response");
    if (body.error) {
      // Upstream messages can echo token/URI parameters. Never persist them in job/health errors.
      const message = `aria2 ${method} rejected (RPC code ${typeof body.error.code === "number" ? body.error.code : "unknown"})`;
      if (method === "addUri" || method === "addTorrent")
        throw new DownloadDispatchRejected(message);
      throw new Error(message);
    }
    if (!("result" in body)) throw new Error("aria2 returned no RPC result");
    return body.result as T;
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const result = await this.#rpc<{ version?: string; enabledFeatures?: string[] }>(
        config,
        "getVersion"
      );
      if (typeof result?.version !== "string" || !result.version)
        throw new Error("aria2 returned no version");
      if (!result.enabledFeatures?.includes("BitTorrent"))
        return { ok: false, message: "This aria2 build has no BitTorrent support" };
      return { ok: true, version: result.version };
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
    if (!input.fileContent && !input.url) throw new Error("aria2 requires a URL or torrent file");
    if (input.url) {
      const uri = new URL(input.url);
      if (
        !["https:", "http:", "magnet:"].includes(uri.protocol) ||
        uri.username ||
        uri.password ||
        /[\r\n]/.test(input.url)
      )
        throw new Error("Unsupported aria2 download URL");
    }
    let content = input.fileContent;
    if (!content && input.url && !input.url.startsWith("magnet:")) {
      // Fetch metadata through Mediarr's guarded transport. Delegating arbitrary HTTP redirects to
      // a LAN download daemon would bypass SSRF policy and obscure the metadata/payload GID handoff.
      const response = await this.http.request(input.url, {
        method: "GET",
        maxResponseBytes: 8 * 1024 * 1024,
      });
      content = response.body;
    }
    if (content && !infohashFromTorrentFile(content))
      throw new Error("aria2 requires valid torrent metadata");
    const options: Record<string, string> = {
      pause: input.paused ? "true" : "false",
      "allow-overwrite": "false",
      "auto-file-renaming": "false",
      "follow-metalink": "false",
      "follow-torrent": "false",
      "rpc-save-upload-metadata": "true",
    };
    // aria2 only takes seed limits when a torrent is added, and stops at whichever is met first
    // (its default seed-ratio is 1.0). A pure goal maps exactly; ratio AND time seeds without a
    // ratio stop (0.0) and without a time stop, so Mediarr's cleanup gate decides.
    const goal = input.seedGoal;
    if (goal && (goal.minRatio != null || goal.minSeedTimeSeconds != null)) {
      const both = goal.minRatio != null && goal.minSeedTimeSeconds != null;
      if (!both && goal.minRatio != null && goal.minRatio > 0) options["seed-ratio"] = String(goal.minRatio);
      else options["seed-ratio"] = "0.0";
      if (!both && goal.minSeedTimeSeconds != null && goal.minSeedTimeSeconds > 0)
        options["seed-time"] = String(Math.ceil(goal.minSeedTimeSeconds / 60));
    }
    const dir = config.settings.downloadDir;
    if (typeof dir === "string" && dir.trim()) options.dir = dir.trim();
    // Do not send categories as arbitrary aria2 options: aria2 has no category or tag contract.
    const gid = content
      ? await this.#rpc<string>(config, "addTorrent", [
          Buffer.from(content).toString("base64"),
          [],
          options,
        ])
      : await this.#rpc<string>(config, "addUri", [[input.url!], options]);
    assertGid(gid);
    return { externalId: gid.toLowerCase() };
  }

  async #status(config: ClientConfig, gid: string): Promise<AriaJob> {
    assertGid(gid);
    const status = await this.#rpc<AriaJob>(config, "tellStatus", [gid]);
    assertJob(status);
    if (status.gid.toLowerCase() !== gid.toLowerCase())
      throw new Error("aria2 returned a different download identity");
    return status;
  }

  /** Magnet/.torrent metadata creates a child GID; the original job identity remains the handle. */
  async #resolve(
    config: ClientConfig,
    root: AriaJob,
    known = new Map<string, AriaJob>()
  ): Promise<AriaJob> {
    let current = root;
    const seen = new Set<string>();
    for (let depth = 0; depth < 8; depth++) {
      if (seen.has(current.gid)) throw new Error("aria2 returned a cyclic download chain");
      seen.add(current.gid);
      if (!current.followedBy?.length) return current;
      if (current.followedBy.length !== 1)
        throw new Error(
          "aria2 download expanded into multiple payloads; manual reconciliation required"
        );
      const gid = current.followedBy[0]!;
      current = known.get(gid) ?? (await this.#status(config, gid));
    }
    throw new Error("aria2 download chain exceeded its safety bound");
  }

  async #pages(config: ClientConfig, method: "tellWaiting" | "tellStopped"): Promise<AriaJob[]> {
    const rows: AriaJob[] = [];
    for (let offset = 0; offset < 10_000; offset += 1_000) {
      const page = await this.#rpc<AriaJob[]>(config, method, [offset, 1_000]);
      if (!Array.isArray(page)) throw new Error("aria2 returned an invalid queue");
      page.forEach(assertJob);
      rows.push(...page);
      if (page.length < 1_000) return rows;
    }
    // A truncated snapshot must not make the poller declare omitted downloads missing.
    throw new Error(
      "aria2 queue exceeds 10000 entries; cannot safely reconcile an incomplete snapshot"
    );
  }

  async getJobs(config: ClientConfig): Promise<ClientJob[]> {
    const [active, waiting, stopped] = await Promise.all([
      this.#rpc<AriaJob[]>(config, "tellActive"),
      this.#pages(config, "tellWaiting"),
      this.#pages(config, "tellStopped"),
    ]);
    if (!Array.isArray(active) || active.length > 10_000)
      throw new Error("aria2 returned an invalid active queue");
    active.forEach(assertJob);
    // Prefer active state over a racing stopped/queued snapshot for the same identity.
    const known = new Map([...stopped, ...waiting, ...active].map((job) => [job.gid, job]));
    const children = new Set([...known.values()].flatMap((job) => job.followedBy ?? []));
    const result: ClientJob[] = [];
    for (const root of known.values()) {
      if (children.has(root.gid)) continue;
      const current = await this.#resolve(config, root, known);
      const torrent = Boolean(current.bittorrent || current.infoHash);
      if (!torrent) continue;
      result.push(normalize(current, root.gid, torrent));
    }
    return result;
  }

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    const current = await this.#resolve(config, await this.#status(config, externalId));
    return (current.files ?? []).map((file) => ({
      index: Number(file.index),
      path: file.path,
      sizeBytes: numeric(file.length) ?? 0,
      progress: progress(file.completedLength, file.length),
      priority: file.selected === "false" ? "skip" : "normal",
    }));
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    const current = await this.#resolve(config, await this.#status(config, externalId));
    await this.#rpc(config, "pause", [current.gid]);
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    const current = await this.#resolve(config, await this.#status(config, externalId));
    await this.#rpc(config, "unpause", [current.gid]);
  }

  async setPriority(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priority: "top" | "normal"
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setPriority");
    const current = await this.#resolve(config, await this.#status(config, externalId));
    await this.#rpc(config, "changePosition", [
      current.gid,
      0,
      priority === "top" ? "POS_SET" : "POS_END",
    ]);
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    if (options.deleteData)
      throw new Error("aria2 cannot delete payload data; use Mediarr's journaled storage controls");
    const root = await this.#status(config, externalId);
    const current = await this.#resolve(config, root);
    const terminal = ["complete", "error", "removed"].includes(current.status);
    await this.#rpc(config, terminal ? "removeDownloadResult" : "remove", [current.gid]);
    // Keep the metadata parent while the child is merely removed: it still explains the outcome.
    if (terminal && root.gid !== current.gid)
      await this.#rpc(config, "removeDownloadResult", [root.gid]);
  }
}

interface AriaFile {
  index: string;
  path: string;
  length: string;
  completedLength: string;
  selected?: string;
}
interface AriaJob {
  gid: string;
  status: string;
  totalLength?: string;
  completedLength?: string;
  uploadLength?: string;
  downloadSpeed?: string;
  uploadSpeed?: string;
  dir?: string;
  errorCode?: string;
  followedBy?: string[];
  following?: string;
  infoHash?: string;
  verifyIntegrityPending?: string;
  verifiedLength?: string;
  bittorrent?: { info?: { name?: string } };
  files?: AriaFile[];
}
function assertGid(gid: unknown): asserts gid is string {
  if (typeof gid !== "string" || !/^[a-f0-9]{16}$/i.test(gid))
    throw new Error("aria2 returned an invalid GID");
}
function assertJob(job: AriaJob): void {
  if (!job || typeof job !== "object") throw new Error("aria2 returned an invalid download");
  assertGid(job.gid);
  if (!["active", "waiting", "paused", "error", "complete", "removed"].includes(job.status))
    throw new Error("aria2 returned an unknown download state");
  if (
    job.followedBy &&
    (!Array.isArray(job.followedBy) ||
      job.followedBy.some((gid) => typeof gid !== "string" || !/^[a-f0-9]{16}$/i.test(gid)))
  )
    throw new Error("aria2 returned invalid child identities");
}
function numeric(value: string | undefined): number | null {
  if (value == null || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}
function progress(done: string | undefined, total: string | undefined): number {
  const size = numeric(total);
  const completed = numeric(done);
  return size && completed != null ? Math.min(1, completed / size) : 0;
}
function normalize(job: AriaJob, externalId: string, torrent: boolean): ClientJob {
  const size = numeric(job.totalLength);
  const done = numeric(job.completedLength);
  const speed = numeric(job.downloadSpeed);
  const uploaded = numeric(job.uploadLength);
  const verifying = job.verifyIntegrityPending === "true" || job.verifiedLength != null;
  const complete =
    !verifying &&
    (job.status === "complete" ||
      (job.status === "active" && torrent && size != null && size > 0 && done === size));
  const files = job.files ?? [];
  const firstPath = files[0]?.path;
  const style = firstPath?.includes("\\") ? path.win32 : path.posix;
  const name = job.bittorrent?.info?.name || (firstPath ? style.basename(firstPath) : externalId);
  // A shared download directory is never a deterministic payload root. Derive a unique common
  // subdirectory from the client's actual file list or leave it unknown for manual reconciliation.
  let contentPath: string | null = files.length === 1 ? (firstPath ?? null) : null;
  if (files.length > 1 && job.dir) {
    const relative = files.map((file) => style.relative(job.dir!, file.path).split(style.sep));
    const folder = relative[0]?.[0];
    if (
      folder &&
      folder !== ".." &&
      relative.every((parts) => parts.length > 1 && parts[0] === folder)
    )
      contentPath = style.join(job.dir, folder);
  }
  return {
    externalId: externalId.toLowerCase(),
    name,
    state:
      job.status === "error" || job.status === "removed"
        ? "failed"
        : complete
          ? "completed"
          : job.status === "paused"
            ? "paused"
            : job.status === "waiting"
              ? "queued"
              : "downloading",
    progress: progress(job.completedLength, job.totalLength),
    downloadedBytes: done,
    sizeBytes: size,
    uploadedBytes: torrent ? uploaded : null,
    ratio: torrent && size && uploaded != null ? uploaded / size : null,
    seedingTimeSeconds: null,
    etaSeconds:
      size != null && done != null && speed ? Math.max(0, Math.ceil((size - done) / speed)) : null,
    downloadSpeedBytesPerSecond: speed,
    uploadSpeedBytesPerSecond: numeric(job.uploadSpeed),
    category: null,
    savePath: job.dir ?? null,
    contentPath,
    seeding: torrent && complete && job.status === "active",
    errorMessage:
      job.status === "error"
        ? `aria2 download error ${job.errorCode ?? "unknown"}`
        : job.status === "removed"
          ? "Removed from aria2"
          : null,
  };
}
