import { randomUUID } from "node:crypto";
import { MUSIC_AUDIO_EXTENSIONS } from "@mediarr/contracts";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import type { PeerCandidate, PeerFile, PeerSearchSource, SlskdCapabilities } from "./types.js";

/**
 * slskd REST client. slskd is a SEPARATE external service that owns the Soulseek protocol/network/
 * transfer engine; Mediarr owns orchestration/identity/scoring/policy/history/import. This client
 * only speaks HTTP to slskd. Credentials come from Mediarr's secure runtime credential model
 * (resolved lazily), never hardcoded; the API key is sent as `X-API-Key` and never logged
 * (SafeHttpClient redacts it). Capability discovery reports what slskd actually supports rather
 * than assuming.
 */

const AUDIO_EXT = new Set(MUSIC_AUDIO_EXTENSIONS);

export interface SlskdConfig {
  baseUrl: string;
  /** resolved from the credential store (env fallback); may be null when unconfigured */
  getApiKey: () => Promise<string | null>;
  timeoutMs?: number;
  searchLimit?: number;
}

export class SlskdError extends Error {
  constructor(
    message: string,
    readonly kind: "unreachable" | "unauthorized" | "protocol" | "not-configured"
  ) {
    super(message);
    this.name = "SlskdError";
  }
}

export class SlskdClient implements PeerSearchSource {
  readonly key = "slskd";
  constructor(
    private readonly http: HttpRequester,
    private readonly config: SlskdConfig
  ) {}

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    pathAndQuery: string,
    body?: unknown,
    beforeRequest?: () => Promise<void>
  ): Promise<T> {
    const apiKey = await this.config.getApiKey();
    if (!apiKey) throw new SlskdError("slskd is not configured (no API key)", "not-configured");
    const url = `${this.config.baseUrl.replace(/\/$/, "")}${pathAndQuery}`;
    // Mutation admission follows capability and credential I/O, immediately before HTTP dispatch.
    await beforeRequest?.();
    try {
      const res = await this.http.request(url, {
        method,
        headers: {
          "x-api-key": apiKey,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        ...(this.config.timeoutMs ? { timeoutMs: this.config.timeoutMs } : {}),
      });
      const text = res.text();
      return (text ? JSON.parse(text) : {}) as T;
    } catch (err) {
      if (err instanceof HttpRequestError) {
        if (err.statusCode === 401 || err.statusCode === 403)
          throw new SlskdError("slskd rejected the API key", "unauthorized");
        throw new SlskdError(
          `slskd HTTP ${err.statusCode ?? "error"}`,
          err.statusCode ? "protocol" : "unreachable"
        );
      }
      throw new SlskdError(`slskd unreachable: ${(err as Error).message}`, "unreachable");
    }
  }

  /** Connectivity + capability discovery. Never throws — returns a reachable:false capability set. */
  async capabilities(beforeRequest?: () => Promise<void>): Promise<SlskdCapabilities> {
    try {
      const app = await this.request<{ version?: unknown }>(
        "GET",
        "/api/v0/application",
        undefined,
        beforeRequest
      );
      const version = applicationVersion(app.version);
      const supportsBatches = supportsBatchDownloads(version);
      return {
        reachable: true,
        version,
        supportsSearch: true,
        supportsDownloads: supportsBatches,
        supportsTransferProgress: supportsBatches,
        supportsCancel: supportsBatches,
      };
    } catch (err) {
      return {
        reachable: false,
        version: null,
        supportsSearch: false,
        supportsDownloads: false,
        supportsTransferProgress: false,
        supportsCancel: false,
        ...(err instanceof SlskdError ? { detail: err.message } : {}),
      } as SlskdCapabilities;
    }
  }

  /**
   * Runs a Soulseek search and returns folder-grouped peer candidates. slskd search is async: we
   * start it, then poll responses until it completes or the timeout elapses. Each candidate is a
   * peer's folder of files with the observed peer state.
   */
  async search(
    text: string,
    opts: { waitMs?: number; beforeRequest?: () => Promise<void> } = {}
  ): Promise<PeerCandidate[]> {
    const started = await this.request<{ id: string }>(
      "POST",
      "/api/v0/searches",
      {
        searchText: text,
        ...(this.config.searchLimit ? { fileLimit: this.config.searchLimit } : {}),
      },
      opts.beforeRequest
    );
    const searchId = started.id;
    // poll until the search is complete (slskd sets isComplete) or we hit the wait budget
    const deadline = Date.now() + (opts.waitMs ?? 8000);
    let responses: SlskdResponse[] = [];
    for (;;) {
      const s = await this.request<{ isComplete?: boolean; responses?: SlskdResponse[] }>(
        "GET",
        `/api/v0/searches/${searchId}?includeResponses=true`,
        undefined,
        opts.beforeRequest
      );
      responses = s.responses ?? [];
      if (s.isComplete || Date.now() > deadline) break;
      await sleep(300);
    }
    return groupCandidates(searchId, responses);
  }

  /** Enqueue one isolated batch into a Mediarr-controlled relative destination. */
  async enqueue(
    username: string,
    files: { filename: string; size: number }[],
    prepared = createSlskdBatchStart(),
    beforeEnqueue?: () => Promise<void>
  ): Promise<SlskdBatchStart> {
    const capabilities = await this.capabilities(beforeEnqueue);
    if (!capabilities.supportsDownloads) {
      throw new SlskdError(
        `isolated download batches require slskd 0.26.0 or newer (detected ${capabilities.version ?? "unknown"})`,
        "protocol"
      );
    }
    const { batchId, destination } = prepared;
    const response = await this.request<{
      batch?: SlskdBatch;
      failures?: { filename: string; message: string }[];
    }>(
      "POST",
      "/api/v0/transfers/downloads/batches",
      {
        id: batchId,
        username,
        files,
        options: { destination },
      },
      beforeEnqueue
    );
    if (response.batch?.id !== batchId) {
      throw new SlskdError("slskd did not confirm the requested download batch id", "protocol");
    }
    if ((response.failures?.length ?? 0) > 0) {
      const accepted = response.batch.transfers ?? [];
      const cleanup = await Promise.allSettled(
        accepted.map((transfer) =>
          this.cancel(response.batch!.username ?? username, transfer.id, beforeEnqueue)
        )
      );
      const cleanupFailures = cleanup.filter((result) => result.status === "rejected").length;
      throw new SlskdError(
        `slskd partially rejected the batch (${response.failures!.length} failed, ${accepted.length} accepted${cleanupFailures ? `, ${cleanupFailures} cleanup failures` : " and cancelled"})`,
        "protocol"
      );
    }
    return { batchId, destination };
  }

  async batch(batchId: string, beforeRequest?: () => Promise<void>): Promise<SlskdBatch> {
    return this.request<SlskdBatch>(
      "GET",
      `/api/v0/transfers/downloads/batches/${encodeURIComponent(batchId)}`,
      undefined,
      beforeRequest
    );
  }

  /** Transfer state for a peer's downloads (progress/completed path/errors). */
  async transfers(username: string): Promise<SlskdTransfer[]> {
    const dirs = await this.request<{ directories?: { files?: SlskdTransfer[] }[] }>(
      "GET",
      `/api/v0/transfers/downloads/${encodeURIComponent(username)}`
    );
    return (dirs.directories ?? []).flatMap((d) => d.files ?? []);
  }

  async cancel(username: string, id: string, beforeRequest?: () => Promise<void>): Promise<void> {
    await this.request(
      "DELETE",
      `/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}`,
      undefined,
      beforeRequest
    );
  }
}

// -- slskd wire shapes (only what we read) -----------------------------------

interface SlskdFile {
  filename: string;
  size: number;
  bitRate?: number | null;
  length?: number | null;
  extension?: string | null;
}
interface SlskdResponse {
  username: string;
  hasFreeUploadSlot?: boolean;
  uploadSpeed?: number | null;
  queueLength?: number | null;
  files?: SlskdFile[];
}
export interface SlskdTransfer {
  id: string;
  filename: string;
  size: number;
  bytesTransferred?: number;
  averageSpeed?: number | null;
  state: string; // "Completed, Succeeded" | "InProgress" | "Queued" | "Completed, Errored" | ...
}

export interface SlskdBatchStart {
  batchId: string;
  destination: string;
}

export interface SlskdBatch {
  id: string;
  username?: string;
  transfers?: SlskdTransfer[];
}

export function createSlskdBatchStart(): SlskdBatchStart {
  const batchId = randomUUID();
  return { batchId, destination: `mediarr/${batchId}` };
}

/** Current upstream exposes version.current; older integrations returned a plain string.
 * The formatted full banner is not a machine version and must never be parsed as one.
 */
function applicationVersion(value: unknown): string | null {
  const current =
    typeof value === "string"
      ? value
      : value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).current
        : null;
  if (
    typeof current !== "string" ||
    !/^\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(current)
  )
    return null;
  return current;
}

function supportsBatchDownloads(version: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return false;
  const [, major, minor] = match.map(Number);
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) && (major! > 0 || minor! >= 26);
}

function extOf(filename: string): string | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(filename);
  return m ? m[1]!.toLowerCase() : null;
}
function folderOf(filename: string): string {
  const norm = filename.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(0, idx) : "";
}

/** Groups a search's raw peer responses into per-(peer, folder) candidates. */
function groupCandidates(searchId: string, responses: SlskdResponse[]): PeerCandidate[] {
  const now = new Date().toISOString();
  const byKey = new Map<string, PeerCandidate>();
  for (const r of responses) {
    for (const f of r.files ?? []) {
      const folder = folderOf(f.filename);
      const key = `${r.username}\0${folder}`;
      let cand = byKey.get(key);
      if (!cand) {
        cand = {
          id: hashId(key + searchId),
          username: r.username,
          online: true,
          hasFreeUploadSlot: Boolean(r.hasFreeUploadSlot),
          uploadSpeed: r.uploadSpeed ?? null,
          queueLength: r.queueLength ?? null,
          folder,
          files: [],
          totalSizeBytes: 0,
          audioFileCount: 0,
          observedAt: now,
        };
        byKey.set(key, cand);
      }
      const ext = f.extension ? f.extension.toLowerCase().replace(/^\./, "") : extOf(f.filename);
      const file: PeerFile = {
        filename: f.filename,
        sizeBytes: f.size,
        extension: ext,
        bitRate: f.bitRate ?? null,
        lengthSeconds: f.length ?? null,
      };
      cand.files.push(file);
      cand.totalSizeBytes += f.size;
      if (ext && AUDIO_EXT.has(ext)) cand.audioFileCount++;
    }
  }
  return [...byKey.values()];
}

function hashId(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export { AUDIO_EXT };
