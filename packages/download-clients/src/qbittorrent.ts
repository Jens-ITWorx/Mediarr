import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SafeHttpClient } from "@mediarr/networking";
import {
  clientBaseUrl,
  completeTorrentInventory,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type ClientJob,
  type ClientStorageFolder,
  type ConnectionTestResult,
  type ClientJobFile,
  type ClientMoveCompletedState,
  type ClientTracker,
  type DownloadClientAdapter,
  type FilePriority,
  type FilePriorityUpdate,
  type NormalizedJobState,
  type SeedPolicyUpdate,
  type SeedGoal,
  type SeedHandoffResult,
  type TransferLimits,
  type AlternativeSpeedLimits,
} from "./types.js";
import { infohashFromMagnet, infohashFromTorrentFile } from "./infohash.js";
import { DownloadDispatchRejected } from "./errors.js";
import { storageBytes } from "./storage.js";

/**
 * qBittorrent Web API v2 (qBittorrent 4.1+ through 5.x). Donor knowledge preserved: cookie
 * login, no hash returned on add, topPrio/bottomPrio-only priority. Improvements over donor:
 * deterministic infohash computed locally at add time, full state normalization incl. seeding,
 * save_path/content_path reporting, pause/resume/remove, category filtering.
 */
export class QBittorrentAdapter implements DownloadClientAdapter {
  readonly kind = "qbittorrent";
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: ["skip", "normal", "high"],
    filePriorityNormalization: {
      low: {
        normalizedTo: "normal",
        warning: "qBittorrent cannot preserve Low file priority; its wire value is Normal.",
      },
    },
    supportsPause: true,
    supportsRemove: true,
    supportsRemoveWithData: true,
    supportsCategories: true,
    supportsSetCategory: true,
    supportsSetPriority: true,
    supportsFilePriorities: true,
    reportsFiles: true,
    supportsMoveCompleted: true,
    supportsSeedPolicy: true,
    // shareLimitAction can be told to delete the torrent at the limit - declared separately because
    // it destroys data and must never be implied by merely setting a ratio.
    supportsSeedPolicyRemoval: true,
    reportsTrackers: true,
    supportsReannounce: true,
    supportsTransferLimits: true,
    supportsAlternativeSpeedLimits: true,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
    reportsTransferRates: true,
    reportsInFlightJobs: true,
    supportsTags: true,
  } as const;

  readonly #cookies = new Map<string, string>();

  constructor(private readonly http: SafeHttpClient) {}

  async #login(config: ClientConfig, force = false): Promise<string> {
    const cached = this.#cookies.get(config.id);
    if (cached && !force) return cached;
    const res = await this.http.request(`${clientBaseUrl(config)}/api/v2/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: new URL(clientBaseUrl(config)).origin,
        referer: `${clientBaseUrl(config)}/`,
      },
      body: new URLSearchParams({
        username: config.username ?? "",
        password: config.password ?? "",
      }).toString(),
    });
    const setCookie = res.headers["set-cookie"];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    // qBittorrent 5.2 returns 204 with an empty body; older releases return 200 "Ok.".
    // Both must issue a session cookie. Never accept an empty 200/401 as authentication success.
    if (
      !((res.statusCode === 200 && res.text().trim() === "Ok.") || res.statusCode === 204) ||
      !cookieHeader
    ) {
      throw new Error(`qBittorrent "${config.name}": authentication failed`);
    }
    const sid = cookieHeader.split(";")[0]!;
    this.#cookies.set(config.id, sid);
    return sid;
  }

  async #call(
    config: ClientConfig,
    path: string,
    options: {
      method?: "GET" | "POST";
      form?: Record<string, string>;
      boundedRead?: boolean;
      signal?: AbortSignal;
    } = {}
  ) {
    const request = async (cookie: string) =>
      this.http.request(`${clientBaseUrl(config)}${path}`, {
        method: options.method ?? "GET",
        headers: {
          cookie,
          origin: new URL(clientBaseUrl(config)).origin,
          referer: `${clientBaseUrl(config)}/`,
          ...(options.form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(options.form ? { body: new URLSearchParams(options.form).toString() } : {}),
        ...(options.boundedRead ? { timeoutMs: 5000, maxResponseBytes: 64 * 1024 } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    try {
      return await request(await this.#login(config));
    } catch (err) {
      // expired session → one forced re-login
      if (isSessionRejection(err)) return request(await this.#login(config, true));
      throw err;
    }
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const res = await this.#call(config, "/api/v2/app/version");
      return { ok: true, version: res.text() };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }

  async getStorage(config: ClientConfig): Promise<ClientStorageFolder[]> {
    // https://github.com/qbittorrent/qBittorrent/blob/master/src/webui/api/appcontroller.cpp
    // preferencesAction / getFreeSpaceAtPathAction. Unsupported older endpoints remain unknown.
    const preferences = async () => {
      const raw = (
        await this.#call(config, "/api/v2/app/preferences", { boundedRead: true })
      ).json() as Record<string, unknown>;
      const validPath = (value: unknown): value is string =>
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 4096 &&
        !/[\u0000-\u001f]/.test(value);
      if (
        !validPath(raw.save_path) ||
        typeof raw.temp_path_enabled !== "boolean" ||
        (raw.temp_path_enabled && !validPath(raw.temp_path))
      )
        throw new Error("Invalid client storage preferences");
      return {
        save: raw.save_path,
        temp: raw.temp_path_enabled ? (raw.temp_path as string) : null,
      };
    };
    const before = await preferences();
    const folders: ClientStorageFolder[] = [];
    for (const [role, path] of [
      ["default-save", before.save],
      ["incomplete", before.temp],
    ] as const) {
      if (path === null) continue;
      // This API measures the supplied path in the CLIENT's filesystem namespace. Older versions
      // may not support it; the caller retains unknown rather than reading the Mediarr host.
      const response = await this.#call(
        config,
        `/api/v2/app/getFreeSpaceAtPath?${new URLSearchParams({ path })}`,
        { boundedRead: true }
      );
      folders.push({
        role,
        freeBytes: storageBytes(response.text().trim()),
        totalBytes: null,
        approximate: false,
      });
    }
    const after = await preferences();
    if (before.save !== after.save || before.temp !== after.temp)
      throw new Error("Client storage preferences changed during observation");
    return folders;
  }

  async add(
    cap: EffectCapability,
    config: ClientConfig,
    input: AddDownloadInput
  ): Promise<AddDownloadResult> {
    assertCapability(cap, "ACQUISITION", "download.add");
    // deterministic identity BEFORE the client sees the torrent
    let externalId: string | null = null;
    if (input.url?.startsWith("magnet:")) externalId = infohashFromMagnet(input.url);
    else if (input.fileContent) externalId = infohashFromTorrentFile(input.fileContent);

    const category = input.category ?? config.category ?? undefined;
    const tags = qBittorrentTags(config.settings.tags, input.correlationId);
    // Explicit per-client consent only. Existing category paths are never edited.
    if (category && config.settings.createMissingCategories === true) {
      await this.#ensureCategory(config, category);
    }

    if (input.fileContent) {
      const boundary = `----mediarr${Math.random().toString(36).slice(2)}`;
      const parts: Buffer[] = [];
      const push = (name: string, value: string): void => {
        parts.push(
          Buffer.from(
            `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
          )
        );
      };
      if (category) push("category", category);
      if (tags.length) push("tags", tags.join(","));
      if (input.paused) {
        push("stopped", "true"); // qBit 5.x name
        push("paused", "true"); // qBit 4.x name
      }
      parts.push(
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="torrents"; filename="${input.fileName ?? "release.torrent"}"\r\ncontent-type: application/x-bittorrent\r\n\r\n`
        ),
        Buffer.from(input.fileContent),
        Buffer.from(`\r\n--${boundary}--\r\n`)
      );
      const res = await this.#call0(config, "/api/v2/torrents/add", Buffer.concat(parts), boundary);
      if (res.text().trim() === "Fails." && !(await this.#alreadyPresent(config, externalId)))
        throw new DownloadDispatchRejected("qBittorrent rejected the torrent");
      return { externalId };
    }

    if (!input.url) throw new Error("qBittorrent add requires a url or fileContent");
    const form: Record<string, string> = { urls: input.url };
    if (category) form["category"] = category;
    if (tags.length) form["tags"] = tags.join(",");
    if (input.paused) {
      form["stopped"] = "true"; // qBit 5.x name
      form["paused"] = "true"; // qBit 4.x name
    }
    const res = await this.#call(config, "/api/v2/torrents/add", { method: "POST", form });
    if (res.text().trim() === "Fails." && !(await this.#alreadyPresent(config, externalId)))
      throw new DownloadDispatchRejected("qBittorrent rejected the torrent");
    return { externalId };
  }

  /** A duplicate add also returns Fails. Confirm only the exact locally known identity. Never
   * change the existing torrent's category, tags, path or state while reconciling this response.
   * A transport failure here remains an unknown outcome rather than a proven content rejection.
   */
  async #alreadyPresent(config: ClientConfig, externalId: string | null): Promise<boolean> {
    if (!externalId) return false;
    const response = await this.#call(
      config,
      `/api/v2/torrents/info?hashes=${encodeURIComponent(externalId)}`
    );
    let records: unknown;
    try {
      records = response.json();
    } catch {
      return false;
    }
    if (!Array.isArray(records) || records.length !== 1) return false;
    const record: unknown = records[0];
    if (!record || typeof record !== "object" || Array.isArray(record)) return false;
    const job = record as Record<string, unknown>;
    return (
      typeof job.hash === "string" &&
      job.hash.toLowerCase() === externalId.toLowerCase() &&
      typeof job.name === "string" &&
      job.name.trim().length > 0 &&
      typeof job.state === "string" &&
      job.state.length > 0 &&
      typeof job.progress === "number" &&
      Number.isFinite(job.progress) &&
      job.progress >= 0 &&
      job.progress <= 1
    );
  }

  async #call0(config: ClientConfig, path: string, body: Buffer, boundary: string) {
    const request = (cookie: string) =>
      this.http.request(`${clientBaseUrl(config)}${path}`, {
        method: "POST",
        headers: {
          cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
          origin: new URL(clientBaseUrl(config)).origin,
          referer: `${clientBaseUrl(config)}/`,
        },
        body,
      });
    try {
      return await request(await this.#login(config));
    } catch (error) {
      if (isSessionRejection(error)) return request(await this.#login(config, true));
      throw error;
    }
  }

  async #ensureCategory(config: ClientConfig, category: string): Promise<void> {
    const exists = async (): Promise<boolean> => {
      const response = await this.#call(config, "/api/v2/torrents/categories");
      const categories = response.json();
      if (!categories || typeof categories !== "object" || Array.isArray(categories))
        throw new Error("Invalid qBittorrent category response");
      return Object.hasOwn(categories, category);
    };
    if (await exists()) return;
    try {
      await this.#call(config, "/api/v2/torrents/createCategory", {
        method: "POST",
        form: { category, savePath: "" },
      });
    } catch (error) {
      // Another worker may have created it between lookup and create. A reread proves success;
      // never swallow a failure if the requested exact category still does not exist.
      if (!(await exists())) throw error;
    }
  }

  /** The authenticated torrents/info endpoint without filters or limit returns the full list. */
  async getJobsSnapshot(config: ClientConfig) {
    return completeTorrentInventory(await this.getJobs(config));
  }

  async getJobs(config: ClientConfig, filter?: { category?: string }): Promise<ClientJob[]> {
    const query = filter?.category ? `?category=${encodeURIComponent(filter.category)}` : "";
    const res = await this.#call(config, `/api/v2/torrents/info${query}`);
    const torrents = res.json() as QbtTorrent[];
    if (
      !Array.isArray(torrents) ||
      torrents.length > 10_000 ||
      torrents.some(
        (t) =>
          !t ||
          typeof t.hash !== "string" ||
          typeof t.name !== "string" ||
          typeof t.state !== "string" ||
          !Number.isFinite(t.progress)
      )
    )
      throw new Error("qBittorrent returned an invalid torrent inventory");
    return torrents.map((t) => this.#normalize(t));
  }

  #normalize(t: QbtTorrent): ClientJob {
    const seedingStates = new Set(["uploading", "stalledUP", "queuedUP", "forcedUP", "checkingUP"]);
    const pausedStates = new Set(["pausedDL", "stoppedDL", "pausedUP", "stoppedUP"]);
    const erroredStates = new Set(["error", "missingFiles"]);
    const busy = t.state === "moving" || t.state.startsWith("checking");

    let state: NormalizedJobState;
    if (erroredStates.has(t.state)) state = "failed";
    // "moving" reports progress 1 while the payload is mid-relocation between disks; calling that
    // completed let import race the move. It stays in-flight until the client leaves the state.
    else if (busy) state = "downloading";
    else if (t.progress >= 1)
      state = "completed"; // seeding or done (paused seeds included)
    else if (pausedStates.has(t.state)) state = "paused";
    else if (t.state === "queuedDL" || t.state === "allocating") state = "queued";
    else state = "downloading";

    return {
      externalId: t.hash.toLowerCase(),
      name: t.name,
      state,
      progress: t.progress,
      ...(busy ? { busy: true } : {}),
      // qBittorrent exposes both `downloaded` (wire data transferred) and `completed` (payload
      // bytes completed). Mediarr's contract is the latter; a completed torrent can legitimately
      // report downloaded=0 when its payload was already present or was completed by a recheck.
      downloadedBytes: t.completed ?? t.downloaded ?? null,
      sizeBytes: t.size ?? null,
      uploadedBytes: t.uploaded ?? null,
      ratio: t.ratio ?? null,
      seedingTimeSeconds: t.seeding_time ?? null,
      etaSeconds: t.eta === 8640000 ? null : (t.eta ?? null),
      downloadSpeedBytesPerSecond: t.dlspeed ?? null,
      uploadSpeedBytesPerSecond: t.upspeed ?? null,
      // OP125: qBittorrent's `priority` is the queue position while queueing is enabled (≤ 0 = none)
      queuePosition: typeof t.priority === "number" && t.priority > 0 ? t.priority : null,
      category: t.category || null,
      ...(typeof t.category === "string" ? { nativeCategory: t.category } : {}),
      tags:
        typeof t.tags === "string"
          ? t.tags
              .split(",")
              .map((tag) => tag.trim())
              .filter(Boolean)
          : [],
      savePath: t.save_path ?? null,
      contentPath: t.content_path ?? null,
      seeding: seedingStates.has(t.state),
      errorMessage: erroredStates.has(t.state) ? `client state: ${t.state}` : null,
    };
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    // qBit 5 renamed pause→stop; try new endpoint first, fall back
    try {
      await this.#call(config, "/api/v2/torrents/stop", {
        method: "POST",
        form: { hashes: externalId },
      });
    } catch {
      await this.#call(config, "/api/v2/torrents/pause", {
        method: "POST",
        form: { hashes: externalId },
      });
    }
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    try {
      await this.#call(config, "/api/v2/torrents/start", {
        method: "POST",
        form: { hashes: externalId },
      });
    } catch {
      await this.#call(config, "/api/v2/torrents/resume", {
        method: "POST",
        form: { hashes: externalId },
      });
    }
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    await this.#call(config, "/api/v2/torrents/delete", {
      method: "POST",
      form: { hashes: externalId, deleteFiles: options.deleteData ? "true" : "false" },
    });
  }

  async setPriority(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priority: "top" | "normal"
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setPriority");
    const endpoint = priority === "top" ? "topPrio" : "bottomPrio"; // donor quirk: no numeric priority API
    await this.#call(config, `/api/v2/torrents/${endpoint}`, {
      method: "POST",
      form: { hashes: externalId },
    });
  }

  // ---- contract-level depth ------------------------------------------------
  // Endpoints and field names follow the qBittorrent WebUI API v2 torrents controller: files,
  // filePrio, setCategory, setLocation, setShareLimits, trackers, reannounce.

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    const res = await this.#call(
      config,
      `/api/v2/torrents/files?hash=${encodeURIComponent(externalId)}`
    );
    const files = res.json() as QbtFile[];
    return files.map((f, i) => ({
      index: f.index ?? i,
      path: f.name ?? "",
      sizeBytes: f.size ?? 0,
      progress: f.progress ?? 0,
      priority: fromQbtPriority(f.priority),
    }));
  }

  /**
   * qBittorrent takes file ids grouped per priority VALUE, so a mixed update becomes one call per
   * distinct priority. Only the named indexes change - unlike Deluge there is no positional array to
   * merge - but the indexes are still validated against the job so a typo cannot silently no-op.
   */
  async setFilePriorities(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priorities: FilePriorityUpdate[]
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setFilePriorities");
    if (priorities.length === 0) return;
    const known = await this.getFiles(config, externalId);
    const max = known.length - 1;
    for (const update of priorities) {
      if (update.index < 0 || update.index > max) {
        throw new Error(
          `qBittorrent "${config.name}": file index ${update.index} is outside this job (0..${max})`
        );
      }
    }
    const byPriority = new Map<number, number[]>();
    for (const update of priorities) {
      const value = toQbtPriority(update.priority);
      byPriority.set(value, [...(byPriority.get(value) ?? []), update.index]);
    }
    for (const [value, indexes] of byPriority) {
      await this.#call(config, "/api/v2/torrents/filePrio", {
        method: "POST",
        form: { hash: externalId, id: indexes.join("|"), priority: String(value) },
      });
    }
  }

  async setCategory(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    category: string | null
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setCategory");
    await this.#call(config, "/api/v2/torrents/setCategory", {
      method: "POST",
      form: { hashes: externalId, category: category ?? "" },
    });
  }

  async getMoveCompleted(
    config: ClientConfig,
    externalId: string
  ): Promise<ClientMoveCompletedState> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(externalId))
      throw new Error("Invalid torrent identity");
    const response = await this.#call(
        config,
        `/api/v2/torrents/info?hashes=${encodeURIComponent(externalId)}`
      ),
      raw = response.json();
    if (
      !Array.isArray(raw) ||
      raw.length !== 1 ||
      !raw[0] ||
      typeof raw[0].hash !== "string" ||
      raw[0].hash.toLowerCase() !== externalId.toLowerCase() ||
      typeof raw[0].save_path !== "string" ||
      !raw[0].save_path
    )
      throw new Error("qBittorrent did not prove the current torrent location");
    const row = raw[0] as { save_path: string; total_size?: unknown };
    return {
      mode: "relocate-now",
      enabled: true,
      path: row.save_path,
      canDisable: false,
      totalSizeBytes:
        typeof row.total_size === "number" &&
        Number.isSafeInteger(row.total_size) &&
        row.total_size >= 0
          ? row.total_size
          : null,
    };
  }
  /** setLocation relocates storage NOW; it is not a future-completion option. */
  async setMoveCompleted(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { enabled: boolean; path?: string | null }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setMoveCompleted");
    if (!options.enabled) {
      throw new Error(
        `qBittorrent "${config.name}": the completed path cannot be un-set through the API; set a path instead`
      );
    }
    if (!options.path) throw new Error("move-completed requires a destination path");
    await this.#call(config, "/api/v2/torrents/setLocation", {
      method: "POST",
      form: { hashes: externalId, location: options.path },
    });
  }

  async setSeedPolicy(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    policy: SeedPolicyUpdate
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setSeedPolicy");
    if (policy.stopRatio != null && !(policy.stopRatio > 0)) {
      throw new Error("stopRatio must be greater than 0");
    }
    // -2 restores the global limit; clearing an override must not mean "seed forever".
    const form: Record<string, string> = {
      hashes: externalId,
      ratioLimit: String(policy.stopRatio == null ? -2 : policy.stopRatio),
      seedingTimeLimit: "-2",
      inactiveSeedingTimeLimit: "-2",
    };
    // Only ever sent when the caller explicitly asked: "Remove" DELETES the torrent at the limit.
    if (policy.removeAtRatio !== undefined) {
      form.shareLimitAction = policy.removeAtRatio === true ? "Remove" : "Stop";
    }
    await this.#call(config, "/api/v2/torrents/setShareLimits", { method: "POST", form });
  }

  async applySeedGoal(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    goal: SeedGoal
  ): Promise<SeedHandoffResult> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setSeedPolicy");
    if (goal.minRatio != null && !(goal.minRatio > 0)) throw new Error("seed ratio goal must be greater than 0");
    if (goal.minSeedTimeSeconds != null && !(goal.minSeedTimeSeconds > 0))
      throw new Error("seed time goal must be greater than 0");
    // qBittorrent stops at whichever share limit is reached FIRST, so it can hold one dimension
    // exactly; a goal with ratio AND time lifts both limits (-1) and Mediarr's cleanup gate decides.
    // -1 (not -2 "global") everywhere: a lower global limit must never cut a tracker goal short.
    const single = (goal.minRatio == null) !== (goal.minSeedTimeSeconds == null);
    const ratioLimit = single && goal.minRatio != null ? goal.minRatio : -1;
    const seedingTimeLimit =
      single && goal.minSeedTimeSeconds != null ? Math.ceil(goal.minSeedTimeSeconds / 60) : -1;
    const native = {
      ratioLimit,
      seedingTimeLimit,
      inactiveSeedingTimeLimit: -1,
      // never "Remove": Mediarr owns cleanup after import (qBittorrent 5+, ignored by older)
      shareLimitAction: "Stop",
    };
    const form = Object.fromEntries(Object.entries({ hashes: externalId, ...native }).map(([k, v]) => [k, String(v)]));
    await this.#call(config, "/api/v2/torrents/setShareLimits", { method: "POST", form });
    return { enforcement: single ? "stops-at-goal" : "keeps-seeding", native };
  }

  async getTrackers(config: ClientConfig, externalId: string): Promise<ClientTracker[]> {
    const res = await this.#call(
      config,
      `/api/v2/torrents/trackers?hash=${encodeURIComponent(externalId)}`
    );
    const trackers = res.json() as QbtTracker[];
    return (
      trackers
        // qBittorrent lists DHT/PeX/LSD as pseudo-trackers; they are not announce targets and would
        // read as four broken trackers on every torrent.
        .filter((t) => /^(https?|udp):\/\//i.test(t.url ?? ""))
        .map((t) => ({
          url: t.url ?? "",
          status: t.msg || QBT_TRACKER_STATUS[t.status ?? -1] || null,
          tier: typeof t.tier === "number" && t.tier >= 0 ? t.tier : null,
          peers: typeof t.num_peers === "number" && t.num_peers >= 0 ? t.num_peers : null,
        }))
    );
  }

  /** Native mode and configured alternate limits, never a percentage-derived estimate. */
  async getAlternativeSpeedLimits(
    config: ClientConfig,
    signal?: AbortSignal
  ): Promise<AlternativeSpeedLimits> {
    const mode = (
      await this.#call(config, "/api/v2/transfer/speedLimitsMode", {
        boundedRead: true,
        ...(signal ? { signal } : {}),
      })
    )
      .text()
      .trim();
    if (mode !== "0" && mode !== "1")
      throw new Error("qBittorrent did not report a known speed limit mode");
    const preferences = (
      await this.#call(config, "/api/v2/app/preferences", {
        boundedRead: true,
        ...(signal ? { signal } : {}),
      })
    ).json() as Record<string, unknown>;
    const limit = (value: unknown): number | null =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
    return {
      enabled: mode === "1",
      downloadBytesPerSecond: limit(preferences?.alt_dl_limit),
      uploadBytesPerSecond: limit(preferences?.alt_up_limit),
    };
  }

  /** Explicit set is idempotent; never toggle after an uncertain response.
   * https://github.com/qbittorrent/qBittorrent/blob/master/src/webui/api/transfercontroller.cpp */
  async setAlternativeSpeedLimits(
    cap: EffectCapability,
    config: ClientConfig,
    enabled: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setAlternativeSpeedLimits");
    if (typeof enabled !== "boolean") throw new Error("Choose an explicit native speed limit mode");
    await this.#call(config, "/api/v2/transfer/setSpeedLimitsMode", {
      method: "POST",
      form: { mode: enabled ? "1" : "0" },
      ...(signal ? { signal } : {}),
    });
  }

  /** Global limits via the transfer API; qBittorrent reads 0 as unlimited. */
  async setTransferLimits(
    cap: EffectCapability,
    config: ClientConfig,
    limits: TransferLimits
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setTransferLimits");
    for (const [path, value] of [
      ["/api/v2/transfer/setDownloadLimit", limits.downloadBytesPerSecond],
      ["/api/v2/transfer/setUploadLimit", limits.uploadBytesPerSecond],
    ] as const) {
      if (value !== null && (!Number.isSafeInteger(value) || value <= 0))
        throw new Error("transfer limits must be positive whole bytes per second, or null");
      await this.#call(config, path, { method: "POST", form: { limit: String(value ?? 0) } });
    }
  }

  async reannounce(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.reannounce");
    await this.#call(config, "/api/v2/torrents/reannounce", {
      method: "POST",
      form: { hashes: externalId },
    });
  }
}

/** qBittorrent DownloadPriority: 0 Ignored, 1 Normal, 6 High, 7 Maximum. */
function toQbtPriority(priority: FilePriority): number {
  switch (priority) {
    case "skip":
      return 0;
    case "low":
      throw new Error(
        "qBittorrent does not support Low file priority; choose Skip, Normal or High"
      );
    case "normal":
      return 1;
    case "high":
      return 6;
  }
}

function fromQbtPriority(value: number | undefined): FilePriority {
  if (value === 0) return "skip";
  if (value === undefined || value === 1) return "normal";
  return "high";
}

/** Tracker status codes qBittorrent reports when it has no message of its own. */
const QBT_TRACKER_STATUS: Record<number, string> = {
  0: "disabled",
  1: "not contacted",
  2: "working",
  3: "updating",
  4: "not working",
};

interface QbtFile {
  index?: number;
  name?: string;
  size?: number;
  progress?: number;
  priority?: number;
}

interface QbtTracker {
  url?: string;
  status?: number;
  tier?: number;
  msg?: string;
  num_peers?: number;
}

interface QbtTorrent {
  hash: string;
  name: string;
  state: string;
  progress: number;
  size?: number;
  completed?: number;
  downloaded?: number;
  dlspeed?: number;
  upspeed?: number;
  /** queue position when torrent queueing is on (1 = first); 0 or -1 when not queued/disabled */
  priority?: number;
  tags?: string;
  uploaded?: number;
  ratio?: number;
  seeding_time?: number;
  eta?: number;
  category?: string;
  save_path?: string;
  content_path?: string;
}

/** Preserve correlation ids exactly: changing or splitting them makes lost-response adoption unsafe. */
export function qBittorrentTags(configured: unknown, correlationId?: string): string[] {
  if (configured != null && typeof configured !== "string")
    throw new Error("qBittorrent tags must be comma-separated text");
  const tags =
    typeof configured === "string"
      ? configured
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [];
  if (correlationId) {
    if (correlationId.includes(",") || correlationId.trim() !== correlationId)
      throw new Error("Invalid download correlation tag");
    tags.push(correlationId);
  }
  if (tags.length > 32 || tags.some((tag) => tag.length > 128 || /[\r\n\0]/.test(tag)))
    throw new Error(
      "qBittorrent tags must be at most 32 entries of 128 characters, without control characters"
    );
  return [...new Set(tags)];
}

function isSessionRejection(error: unknown): boolean {
  const code = (error as { statusCode?: number } | null)?.statusCode;
  return code === 401 || code === 403;
}
