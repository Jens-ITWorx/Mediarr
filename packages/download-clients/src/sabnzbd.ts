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
import { DownloadDispatchRejected } from "./errors.js";
import { storageGiB } from "./storage.js";

/**
 * SABnzbd JSON API. Donor knowledge preserved: mode=addurl → nzo_ids, queue slots, Force
 * priority as "move to top". Improvement over donor: completed jobs LEAVE the queue in SABnzbd —
 * the donor only read mode=queue and therefore never saw final storage paths; this adapter also
 * reads mode=history for completed/failed jobs and their storage locations.
 */
export class SabnzbdAdapter implements DownloadClientAdapter {
  readonly kind = "sabnzbd";
  readonly capabilities = {
    protocol: "usenet",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    // queue delete accepts del_files=1, which discards the partial download as well as the job
    supportsRemoveWithData: true,
    supportsCategories: true,
    supportsSetCategory: false,
    supportsSetPriority: true,
    // Usenet: no per-file selection, no trackers, no seeding, no announce.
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
    // The queue API's aggregate speed cannot truthfully describe each individual job.
    reportsTransferRates: false,
    reportsInFlightJobs: true,
    supportsTags: false,
  } as const;

  constructor(private readonly http: SafeHttpClient) {}

  #url(config: ClientConfig, params: Record<string, string>): string {
    const url = new URL(`${clientBaseUrl(config)}/api`);
    url.searchParams.set("output", "json");
    url.searchParams.set("apikey", config.apiKey ?? "");
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.toString();
  }

  async #ensureCategory(config: ClientConfig, category: string): Promise<void> {
    const exists = async () => {
      const body = (await this.#get(config, { mode: "get_config", section: "categories" })) as {
        config?: { categories?: { name?: string }[] };
      };
      const categories = body.config?.categories;
      if (!Array.isArray(categories)) throw new Error("Invalid SABnzbd category response");
      return categories.some((entry) => entry.name?.toLowerCase() === category.toLowerCase());
    };
    const present = await exists().catch((error: unknown) => {
      throw new Error(
        `SABnzbd "${config.name}": cannot read categories (${(error as Error).message}). ` +
          "An NZB-only API key cannot create categories: use the full API key or turn off creating missing categories."
      );
    });
    if (present) return;
    // A new category with SABnzbd's defaults (no folder override); existing categories are never edited.
    await this.#get(config, {
      mode: "set_config",
      section: "categories",
      keyword: category,
      name: category,
    });
    if (!(await exists()))
      throw new Error(`SABnzbd "${config.name}": category "${category}" could not be created`);
  }

  async #get(config: ClientConfig, params: Record<string, string>, boundedRead = false): Promise<unknown> {
    const res = await this.http.request(this.#url(config, params), boundedRead ? { timeoutMs: 5000, maxResponseBytes: 64 * 1024 } : {});
    const body = res.json() as { status?: boolean; error?: string };
    if (body && typeof body === "object" && body.error) {
      throw new Error(`SABnzbd "${config.name}": ${body.error}`);
    }
    return body;
  }

  async getStorage(config: ClientConfig): Promise<ClientStorageFolder[]> {
    // A positive queue limit prevents the provider's zero/unlimited interpretation from returning
    // an unbounded slot list. Capacity is in the header regardless of the selected queue page.
    const body = await this.#get(config, { mode: "queue", limit: "1" }, true) as { queue?: Record<string, unknown> };
    const queue = body?.queue ?? {};
    return ([ ["incomplete", "1"], ["complete", "2"] ] as const).map(([role, suffix]) => ({
      role, freeBytes: storageGiB(queue[`diskspace${suffix}`]),
      totalBytes: storageGiB(queue[`diskspacetotal${suffix}`]), approximate: true,
    }));
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const body = (await this.#get(config, { mode: "version" })) as { version?: string };
      return { ok: true, version: body.version };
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
    const category = input.category ?? config.category;
    // Explicit per-client consent: an unknown category silently falls back to SABnzbd's default.
    if (category && config.settings.createMissingCategories === true)
      await this.#ensureCategory(config, category);
    if (input.fileContent) {
      const boundary = `----mediarr${Math.random().toString(36).slice(2)}`;
      const params: Record<string, string> = { mode: "addfile" };
      if (category) params["cat"] = category;
      if (input.releaseTitle) params["nzbname"] = input.releaseTitle;
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="name"; filename="${input.fileName ?? "release.nzb"}"\r\ncontent-type: application/x-nzb\r\n\r\n`
        ),
        Buffer.from(input.fileContent),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await this.http.request(this.#url(config, params), {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        body,
      });
      const parsed = res.json() as { status?: boolean; nzo_ids?: string[] };
      if (!parsed.status)
        throw new DownloadDispatchRejected(`SABnzbd "${config.name}": addfile rejected`);
      return { externalId: parsed.nzo_ids?.[0] ?? null };
    }

    if (!input.url) throw new Error("SABnzbd add requires a url or fileContent");
    const params: Record<string, string> = { mode: "addurl", name: input.url };
    if (category) params["cat"] = category;
    if (input.releaseTitle) params["nzbname"] = input.releaseTitle;
    const body = (await this.#get(config, params)) as { status?: boolean; nzo_ids?: string[] };
    if (!body.status)
      throw new DownloadDispatchRejected(`SABnzbd "${config.name}": addurl rejected`);
    return { externalId: body.nzo_ids?.[0] ?? null };
  }

  async getJobs(config: ClientConfig, filter?: { category?: string; externalIds?: readonly string[] }): Promise<ClientJob[]> {
    // Read queue first: jobs that leave it while we poll will then be visible in history.
    const queueBody = await this.#get(config, { mode: "queue" }) as {
        queue?: { slots?: SabQueueSlot[]; paused?: boolean };
      };
    const ids = [...new Set(filter?.externalIds ?? [])];
    const historySlots: SabHistorySlot[] = [];
    // A targeted history read reaches old tracked jobs without enumerating a shared client's
    // entire history. Unscoped observers still receive only the newest bounded page.
    for (let offset = 0; offset < Math.max(1, ids.length); offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      const historyBody = await this.#get(config, { mode: "history", limit: "100",
        ...(batch.length ? { nzo_ids: batch.join(",") } : {}),
      }) as { history?: { slots?: SabHistorySlot[] } };
      if (!Array.isArray(historyBody.history?.slots)) throw new Error("SABnzbd history listing is unavailable");
      historySlots.push(...historyBody.history.slots);
    }

    const jobs: ClientJob[] = [];
    for (const s of queueBody.queue?.slots ?? []) {
      if (filter?.category && s.cat !== filter.category) continue;
      const progress = s.percentage ? Number(s.percentage) / 100 : 0;
      jobs.push({
        externalId: s.nzo_id,
        name: s.filename,
        state: s.status === "Paused" ? "paused" : s.status === "Queued" ? "queued" : "downloading",
        ...(["Verifying", "Repairing", "Extracting", "Moving", "Running"].includes(s.status) ? { busy: true } : {}),
        progress,
        sizeBytes: s.mb ? Math.round(Number(s.mb) * 1_048_576) : null,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: s.cat ?? null,
        ...(typeof s.cat === "string" ? { nativeCategory: s.cat } : {}),
        savePath: null,
        contentPath: null,
        seeding: false,
        errorMessage: null,
      });
    }
    for (const s of historySlots) {
      if (filter?.category && s.category !== filter.category) continue;
      const failed = s.status === "Failed";
      // SABnzbd moves an item into history BEFORE post-processing finishes: Queued, Verifying,
      // Repairing, Extracting, Moving and Running are all still in flight there. Only the terminal
      // "Completed" status means the payload at `storage` is fully present — reporting anything
      // earlier as completed made the orchestrator import half-extracted directories.
      const completed = s.status === "Completed";
      jobs.push({
        externalId: s.nzo_id,
        name: s.name,
        state: failed ? "failed" : completed ? "completed" : "downloading",
        ...(!failed && !completed ? { busy: true } : {}),
        progress: failed ? 0 : completed ? 1 : 0.99,
        sizeBytes: s.bytes ?? null,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: s.category ?? null,
        ...(typeof s.category === "string" ? { nativeCategory: s.category } : {}),
        savePath: s.storage ? dirnameish(s.storage) : null,
        contentPath: s.storage ?? null, // final unpacked location — the import identity anchor
        seeding: false,
        errorMessage: failed ? s.fail_message || "SABnzbd reported failure" : null,
      });
    }
    return jobs;
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    await this.#get(config, { mode: "queue", name: "pause", value: externalId });
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    await this.#get(config, { mode: "queue", name: "resume", value: externalId });
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    // queue item first; if it was already in history, remove there
    const queueResult = (await this.#get(config, {
      mode: "queue",
      name: "delete",
      value: externalId,
      del_files: options.deleteData ? "1" : "0",
    })) as { status?: boolean };
    if (!queueResult.status) {
      await this.#get(config, {
        mode: "history",
        name: "delete",
        value: externalId,
        del_files: options.deleteData ? "1" : "0",
      });
    }
  }

  /** Donor quirk preserved: Force (2) is the closest thing to "move to top". */
  async setPriority(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priority: "top" | "normal"
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setPriority");
    await this.#get(config, {
      mode: "queue",
      name: "priority",
      value: externalId,
      value2: priority === "top" ? "2" : "0",
    });
  }
}

interface SabQueueSlot {
  nzo_id: string;
  filename: string;
  status: string;
  percentage?: string;
  mb?: string;
  cat?: string;
}

interface SabHistorySlot {
  nzo_id: string;
  name: string;
  status: string;
  bytes?: number;
  category?: string;
  storage?: string;
  fail_message?: string;
}

function dirnameish(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx > 0 ? p.slice(0, idx) : p;
}
