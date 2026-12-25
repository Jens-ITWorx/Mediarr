import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SafeHttpClient } from "@mediarr/networking";
import {
  clientBaseUrl,
  completeTorrentInventory,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type ClientJob,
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
} from "./types.js";
import { infohashFromMagnet, infohashFromTorrentFile } from "./infohash.js";
import { DownloadDispatchRejected } from "./errors.js";
import { isDelugeEmptyRedirect, isDelugeUrlRateLimit } from "./deluge-url-rejection.js";
import {
  SCOPED_FILM_PILOT_CATEGORY,
  ScopedFilmPilotError,
  type ScopedFilmPilotAddInput,
  type ScopedFilmPilotBinding,
  type ScopedFilmPilotEvidence,
} from "./scoped-film-pilot.js";

const PILOT_LABEL = SCOPED_FILM_PILOT_CATEGORY;
const V1_HASH = /^[a-f0-9]{40}$/;
const PILOT_ADD_OPTIONS = {
  add_paused: true,
  auto_managed: false,
  move_completed: false,
  remove_at_ratio: false,
  stop_at_ratio: false,
};
const PILOT_STATUS_FIELDS = [
  "hash",
  "state",
  "paused",
  "label",
  "name",
  "save_path",
  "files",
  "move_completed",
  "remove_at_ratio",
  "stop_at_ratio",
  "is_auto_managed",
];

function rpcError(name: string, method: string, message = "rpc error"): Error {
  if (method === "core.add_torrent_url") {
    if (isDelugeUrlRateLimit(message))
      return new DownloadDispatchRejected("Deluge could not retrieve the torrent file (HTTP 429); no torrent was added.", "provider-fetch");
    if (isDelugeEmptyRedirect(message))
      return new DownloadDispatchRejected("The torrent provider returned an empty redirect; no torrent was added.", "provider-fetch");
  }
  return new Error(`Deluge "${name}": ${message}`);
}

/** Deluge Web JSON API (/json): auth.login cookie session, core.* methods, label plugin for
 * categories when present. */
export class DelugeAdapter implements DownloadClientAdapter {
  readonly kind = "deluge";
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: ["skip", "low", "normal", "high"],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    supportsRemoveWithData: true,
    supportsCategories: true, // via label plugin; add tolerates its absence
    supportsSetCategory: true, // label.set_torrent; an EXPLICIT change surfaces a missing plugin
    supportsSetPriority: false, // web API exposes no queue reorder without plugins
    supportsFilePriorities: true,
    reportsFiles: true,
    supportsMoveCompleted: true,
    supportsSeedPolicy: true,
    supportsSeedPolicyRemoval: true, // remove_at_ratio - destructive, never implied by a ratio
    reportsTrackers: true,
    supportsReannounce: true,
    supportsTransferLimits: false,
    supportsAlternativeSpeedLimits: false,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
    reportsTransferRates: true,
    reportsInFlightJobs: true,
    supportsTags: true, // labels
  } as const;

  readonly #cookies = new Map<string, string>();
  #requestId = 0;

  constructor(private readonly http: SafeHttpClient) {}

  async #call(
    config: ClientConfig,
    method: string,
    params: unknown[] = [],
    retryAuthentication = true
  ): Promise<unknown> {
    const doCall = async (cookie: string | undefined) =>
      this.http.request(`${clientBaseUrl(config)}/json`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify({ id: ++this.#requestId, method, params }),
      });

    let cookie = this.#cookies.get(config.id);
    if (!cookie && method !== "auth.login") {
      cookie = await this.#login(config);
    }
    const res = await doCall(cookie);
    if (res.statusCode >= 300 && res.statusCode < 400) throw new Error("Deluge RPC endpoint redirected.");
    const body = res.json() as { result?: unknown; error?: { message?: string } | null };
    if (body.error) {
      // stale session → re-login once
      if (
        retryAuthentication &&
        method !== "auth.login" &&
        /not authenticated/i.test(body.error.message ?? "")
      ) {
        const fresh = await this.#login(config);
        const retry = await doCall(fresh);
        if (retry.statusCode >= 300 && retry.statusCode < 400) throw new Error("Deluge RPC endpoint redirected.");
        const retryBody = retry.json() as { result?: unknown; error?: { message?: string } | null };
        if (retryBody.error) throw rpcError(config.name, method, retryBody.error.message);
        return retryBody.result;
      }
      throw rpcError(config.name, method, body.error.message);
    }
    return body.result;
  }

  async #login(config: ClientConfig): Promise<string> {
    const res = await this.http.request(`${clientBaseUrl(config)}/json`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: ++this.#requestId,
        method: "auth.login",
        params: [config.password ?? ""],
      }),
    });
    if (res.statusCode >= 300 && res.statusCode < 400) throw new Error("Deluge login endpoint redirected.");
    const body = res.json() as { result?: boolean };
    const setCookie = res.headers["set-cookie"];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    if (!body.result || !cookieHeader)
      throw new Error(`Deluge "${config.name}": authentication failed`);
    const session = cookieHeader.split(";")[0]!;
    this.#cookies.set(config.id, session);
    return session;
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const connected = (await this.#call(config, "web.connected")) as boolean;
      return connected
        ? { ok: true }
        : { ok: false, message: "Deluge web UI is not connected to a daemon" };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }

  async readReplacementReadiness(config: ClientConfig) {
    try {
      const prefs = await this.#call(config, "core.get_config_values", [["download_location", "move_completed"]]);
      const labels = await this.#call(config, "label.get_labels");
      const jobs = await this.#call(config, "core.get_session_state");
      if (!prefs || typeof prefs !== "object" || !("download_location" in prefs) ||
        typeof prefs.download_location !== "string" || !("move_completed" in prefs) ||
        prefs.move_completed !== false || !Array.isArray(labels) || labels.length > 64 ||
        !labels.every((label): label is string => typeof label === "string") || !Array.isArray(jobs))
        throw new Error("Deluge did not provide an inventory, labels and a single download directory.");
      for (const label of labels) {
        const policy = await this.#call(config, "label.get_options", [label]);
        if (!isRecord(policy) || policy.auto_add !== false || policy.apply_move_completed !== false ||
          policy.apply_queue !== false || policy.apply_max !== false)
          throw new Error("A Deluge label has an automatic storage, queue or transfer policy.");
      }
      return { directory: prefs.download_location, labels, jobCount: jobs.length };
    } finally {
      this.#cookies.delete(config.id);
    }
  }

  async add(
    cap: EffectCapability,
    config: ClientConfig,
    input: AddDownloadInput
  ): Promise<AddDownloadResult> {
    assertCapability(cap, "ACQUISITION", "download.add");
    let externalId: string | null = null;
    if (input.url?.startsWith("magnet:")) {
      externalId = infohashFromMagnet(input.url);
      await this.#call(config, "core.add_torrent_magnet", [
        input.url,
        { add_paused: input.paused ?? false },
      ]);
    } else if (input.fileContent) {
      externalId = infohashFromTorrentFile(input.fileContent);
      await this.#call(config, "core.add_torrent_file", [
        input.fileName ?? "release.torrent",
        Buffer.from(input.fileContent).toString("base64"),
        { add_paused: input.paused ?? false },
      ]);
    } else if (input.url) {
      const added = await this.#call(config, "core.add_torrent_url", [
        input.url,
        { add_paused: input.paused ?? false },
      ]);
      if (typeof added === "string" && V1_HASH.test(added.toLowerCase()))
        externalId = added.toLowerCase();
    } else {
      throw new Error("Deluge add requires a url or fileContent");
    }

    const label = input.category ?? config.category;
    if (label && externalId) {
      // Explicit per-client consent: Deluge silently leaves a torrent unlabelled for an unknown
      // label, so the missing label is created first (labels are lower-case in Deluge).
      if (config.settings.createMissingCategories === true)
        await this.#ensureLabel(config, label.toLowerCase()).catch(() => undefined);
      // Deluge only knows lower-case labels: "TV" as configured never matched and left the torrent
      // unlabelled.
      await this.#call(config, "label.set_torrent", [externalId, label.toLowerCase()]).catch(
        () => undefined
      );
    }
    return { externalId };
  }

  async addScopedFilmPilot(
    cap: EffectCapability,
    config: ClientConfig,
    input: ScopedFilmPilotAddInput,
    binding: ScopedFilmPilotBinding
  ): Promise<ScopedFilmPilotEvidence> {
    assertPilotDispatch(cap);
    const hash = validatePilotBinding(binding);
    if (input.url || !input.fileContent || input.fileContent.byteLength > 4 * 1024 * 1024)
      throw new ScopedFilmPilotError("verified-torrent-file-required", hash, "not-submitted");
    const file = Buffer.from(input.fileContent);
    if (infohashFromTorrentFile(file, { requirePlainV1Metainfo: true }) !== hash)
      throw new ScopedFilmPilotError("torrent-file-hash-mismatch", hash, "not-submitted");

    let existing: unknown;
    try {
      await this.#assertPilotLabelOptions(config, hash, "not-submitted", true);
      existing = await this.#call(config, "core.get_session_state");
    } catch (error) {
      if (error instanceof ScopedFilmPilotError) throw error;
      throw new ScopedFilmPilotError("native-preflight-unavailable", hash, "not-submitted");
    }
    if (
      !Array.isArray(existing) ||
      existing.length > 10_000 ||
      !existing.every(
        (id): id is string => typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(id)
      )
    )
      throw new ScopedFilmPilotError("invalid-native-inventory", hash, "not-submitted");
    if (existing.some((id) => id.toLowerCase() === hash))
      throw new ScopedFilmPilotError("duplicate-hash", hash, "not-submitted");

    let added: unknown;
    try {
      assertPilotDispatch(cap);
      // Deluge accepts this as the uploaded filename. The generated basename is independent of
      // all indexer input and is distinct for each expected torrent identity.
      added = await this.#call(
        config,
        "core.add_torrent_file",
        [
          hash + ".torrent",
          file.toString("base64"),
          { ...PILOT_ADD_OPTIONS, download_location: binding.expectedSavePath },
        ],
        false
      );
    } catch {
      throw new ScopedFilmPilotError("native-add-unconfirmed", hash, "submission-unknown");
    }
    if (added !== hash)
      throw new ScopedFilmPilotError("native-add-identity-unconfirmed", hash, "submission-unknown");

    try {
      await this.#pilotEvidence(config, binding, hash, "", true);
      await this.#assertPilotLabelOptions(config, hash, "paused");
      assertPilotDispatch(cap);
      await this.#call(config, "label.set_torrent", [hash, PILOT_LABEL], false);
      return await this.#pilotEvidence(config, binding, hash, PILOT_LABEL, true);
    } catch (error) {
      const disposition = await this.#holdPilot(config, binding, hash, cap, true);
      throw new ScopedFilmPilotError(
        error instanceof ScopedFilmPilotError ? error.reason : "native-label-unconfirmed",
        hash,
        disposition
      );
    }
  }

  async resumeScopedFilmPilot(
    cap: EffectCapability,
    config: ClientConfig,
    binding: ScopedFilmPilotBinding
  ): Promise<void> {
    assertPilotDispatch(cap);
    const hash = validatePilotBinding(binding);
    await this.#assertPilotLabelOptions(config, hash, "pause-unconfirmed");
    await this.#pilotEvidence(config, binding, hash, PILOT_LABEL, true);
    assertPilotDispatch(cap);
    try {
      await this.#call(config, "core.resume_torrent", [[hash]], false);
    } catch {
      const disposition = await this.#holdPilot(config, binding, hash, cap, false);
      throw new ScopedFilmPilotError(
        "native-resume-unconfirmed",
        hash,
        disposition === "paused" ? "paused" : "resume-unknown"
      );
    }
  }

  verifyScopedFilmPilot(
    config: ClientConfig,
    binding: ScopedFilmPilotBinding
  ): Promise<ScopedFilmPilotEvidence> {
    return this.#pilotEvidence(config, binding, validatePilotBinding(binding), PILOT_LABEL, false);
  }

  async #assertPilotLabelOptions(
    config: ClientConfig,
    hash: string,
    disposition: "not-submitted" | "paused" | "pause-unconfirmed",
    checkOtherLabels = false
  ): Promise<void> {
    try {
      const labels = await this.#call(config, "label.get_labels");
      if (!Array.isArray(labels) || !labels.includes(PILOT_LABEL))
        throw new ScopedFilmPilotError("dedicated-label-missing", hash, disposition);
      const options = await this.#call(config, "label.get_options", [PILOT_LABEL]);
      if (
        !isRecord(options) ||
        options.auto_add !== false ||
        options.apply_max !== false ||
        options.apply_move_completed !== false ||
        options.apply_queue !== false
      )
        throw new ScopedFilmPilotError("dedicated-label-options-unsafe", hash, disposition);
      if (checkOtherLabels) {
        // The native Label plugin can assign a tracker-matching label during TorrentAddedEvent.
        // Fail before the add if another label can apply its own storage or queue options.
        if (labels.length > 64 || labels.some((label) => typeof label !== "string"))
          throw new ScopedFilmPilotError("native-label-inventory-invalid", hash, disposition);
        for (const label of labels) {
          if (label === PILOT_LABEL) continue;
          const other = await this.#call(config, "label.get_options", [label]);
          if (!isRecord(other) || other.auto_add !== false)
            throw new ScopedFilmPilotError("native-auto-label-unverified", hash, disposition);
        }
      }
    } catch (error) {
      if (error instanceof ScopedFilmPilotError) throw error;
      throw new ScopedFilmPilotError("dedicated-label-unavailable", hash, disposition);
    }
  }

  async #pilotStatus(config: ClientConfig, hash: string): Promise<Record<string, unknown>> {
    let raw: unknown;
    try {
      raw = await this.#call(config, "core.get_torrent_status", [hash, PILOT_STATUS_FIELDS]);
    } catch {
      throw new ScopedFilmPilotError("native-status-unavailable", hash, "pause-unconfirmed");
    }
    if (!isRecord(raw) || raw.hash !== hash)
      throw new ScopedFilmPilotError("native-identity-unconfirmed", hash, "pause-unconfirmed");
    return raw;
  }

  async #pilotEvidence(
    config: ClientConfig,
    binding: ScopedFilmPilotBinding,
    hash: string,
    label: "" | typeof PILOT_LABEL,
    requirePaused: boolean
  ): Promise<ScopedFilmPilotEvidence> {
    const raw = await this.#pilotStatus(config, hash);
    const paused = raw.paused === true && raw.state === "Paused" && raw.is_auto_managed === false;
    const refuse = (reason: string): never => {
      throw new ScopedFilmPilotError(reason, hash, paused ? "paused" : "pause-unconfirmed");
    };
    if (
      typeof raw.state !== "string" ||
      typeof raw.paused !== "boolean" ||
      (requirePaused && !paused)
    )
      refuse("native-pause-unconfirmed");
    if (raw.label !== label) refuse("label-mismatch");
    const savePath = binding.expectedSavePath;
    if (
      raw.save_path !== savePath ||
      raw.move_completed !== false ||
      raw.remove_at_ratio !== false ||
      raw.stop_at_ratio !== false ||
      raw.is_auto_managed !== false
    )
      refuse("native-storage-policy-mismatch");
    const files = pilotFiles(raw.files, raw.name);
    if (!files) return refuse("unsafe-files");
    const contentPath = savePath + "/" + files[0]!.split("/")[0];
    if (
      !(await Promise.resolve()
        .then(() => binding.verifyMappedPaths(savePath, contentPath, files))
        .catch(() => false))
    )
      refuse("mapped-paths-unverified");
    return {
      externalId: hash,
      category: PILOT_LABEL,
      savePath,
      contentPath,
      files,
      paused,
      nativeState: raw.state as string,
    };
  }

  async #holdPilot(
    config: ClientConfig,
    binding: ScopedFilmPilotBinding,
    hash: string,
    cap: EffectCapability,
    allowUnlabelled: boolean
  ): Promise<"paused" | "pause-unconfirmed"> {
    const isPaused = (status: Record<string, unknown>) =>
      status.paused === true && status.state === "Paused" && status.is_auto_managed === false;
    try {
      const current = await this.#pilotStatus(config, hash);
      if (isPaused(current)) return "paused";
      if (
        current.save_path !== binding.expectedSavePath ||
        (current.label !== PILOT_LABEL && !(allowUnlabelled && current.label === ""))
      )
        return "pause-unconfirmed";
      assertPilotDispatch(cap);
      await this.#call(config, "core.pause_torrent", [[hash]], false);
      if (isPaused(await this.#pilotStatus(config, hash))) return "paused";
    } catch {
      // No further writes are safe after an unconfirmed hold.
    }
    return "pause-unconfirmed";
  }

  async #ensureLabel(config: ClientConfig, label: string): Promise<void> {
    const exists = async () => {
      const labels = await this.#call(config, "label.get_labels");
      if (!Array.isArray(labels)) throw new Error("Invalid Deluge label response");
      return labels.includes(label);
    };
    if (await exists()) return;
    try {
      await this.#call(config, "label.add", [label]);
    } catch (error) {
      // a concurrent add wins the race; only a label that still does not exist is a failure
      if (!(await exists())) throw error;
    }
  }

  /** Authenticated core.get_torrents_status with empty filters and default diff=false is full. */
  async getJobsSnapshot(config: ClientConfig) {
    return completeTorrentInventory(await this.getJobs(config));
  }

  async getJobs(config: ClientConfig, filter?: { category?: string }): Promise<ClientJob[]> {
    const result = (await this.#call(config, "core.get_torrents_status", [
      filter?.category ? { label: filter.category.toLowerCase() } : {},
      [
        "name",
        "state",
        "progress",
        "total_size",
        "total_done",
        "total_uploaded",
        "ratio",
        "seeding_time",
        "eta",
        "download_payload_rate",
        "upload_payload_rate",
        "tracker_status",
        "label",
        "save_path",
        "message",
      ],
    ])) as Record<string, DelugeTorrent>;

    if (
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      Object.keys(result).length > 10_000 ||
      Object.values(result).some(
        (t) =>
          !t ||
          typeof t.name !== "string" ||
          typeof t.state !== "string" ||
          !Number.isFinite(t.progress)
      )
    )
      throw new Error("Deluge returned an invalid torrent inventory");
    return Object.entries(result).map(([hash, t]) => {
      let state: NormalizedJobState;
      const seeding = t.state === "Seeding";
      if (t.state === "Error") state = "failed";
      // Deluge's "Moving" holds progress 100 while relocating the payload — not importable yet.
      else if (t.state === "Moving" || t.state === "Checking" || t.state === "Allocating")
        state = "downloading";
      else if (t.progress >= 100) state = "completed";
      else if (t.state === "Paused") state = "paused";
      else if (t.state === "Queued" || t.state === "Allocating" || t.state === "Checking")
        state = "queued";
      else state = "downloading";
      return {
        externalId: hash.toLowerCase(),
        name: t.name,
        state,
        ...(["Moving", "Checking", "Allocating"].includes(t.state) ? { busy: true } : {}),
        progress: t.progress / 100,
        downloadedBytes: t.total_done ?? null,
        sizeBytes: t.total_size ?? null,
        uploadedBytes: t.total_uploaded ?? null,
        ratio: t.ratio != null && t.ratio >= 0 ? t.ratio : null,
        seedingTimeSeconds: t.seeding_time ?? null,
        etaSeconds: t.eta && t.eta > 0 ? t.eta : null,
        downloadSpeedBytesPerSecond: t.download_payload_rate ?? null,
        uploadSpeedBytesPerSecond: t.upload_payload_rate ?? null,
        trackerState: t.tracker_status || null,
        category: t.label || null,
        savePath: t.save_path ?? null,
        contentPath: t.save_path ? `${t.save_path.replace(/\/+$/, "")}/${t.name}` : null,
        seeding,
        errorMessage: t.state === "Error" ? (t.message ?? "Deluge error state") : null,
      };
    });
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    await this.#call(config, "core.pause_torrent", [[externalId]]);
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    await this.#call(config, "core.resume_torrent", [[externalId]]);
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    await this.#call(config, "core.remove_torrent", [externalId, options.deleteData]);
  }

  // ---- contract-level depth (§34) ------------------------------------------
  // Deluge exposes these through `core.set_torrent_options(ids, options)` plus the Label plugin.
  // Option keys are the documented TorrentOptions names (file_priorities, move_completed,
  // move_completed_path, stop_ratio, stop_at_ratio, remove_at_ratio).

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    const status = (await this.#call(config, "core.get_torrent_status", [
      externalId,
      ["files", "file_progress", "file_priorities"],
    ])) as {
      files?: { index?: number; path?: string; size?: number }[];
      file_progress?: number[];
      file_priorities?: number[];
    } | null;
    const files = status?.files ?? [];
    return files.map((f, i) => {
      const index = f.index ?? i;
      return {
        index,
        path: f.path ?? "",
        sizeBytes: f.size ?? 0,
        progress: status?.file_progress?.[index] ?? 0,
        priority: fromDelugePriority(status?.file_priorities?.[index]),
      };
    });
  }

  /**
   * Deluge takes the FULL priority array positionally, so a partial update must be merged onto the
   * client's current values — sending only the changed entries would silently reset every other file
   * to whatever landed at that index.
   */
  async setFilePriorities(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priorities: FilePriorityUpdate[]
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setFilePriorities");
    const current = await this.getFiles(config, externalId);
    if (current.length === 0)
      throw new Error(`Deluge "${config.name}": job has no files to prioritize`);
    const next = current.map((f) => toDelugePriority(f.priority));
    for (const update of priorities) {
      if (update.index < 0 || update.index >= next.length) {
        throw new Error(
          `Deluge "${config.name}": file index ${update.index} is outside this job (0..${next.length - 1})`
        );
      }
      next[update.index] = toDelugePriority(update.priority);
    }
    await this.#call(config, "core.set_torrent_options", [[externalId], { file_priorities: next }]);
  }

  async setCategory(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    category: string | null
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setCategory");
    // The Label plugin is optional. Unlike `add` (where a missing label must not fail the download),
    // an EXPLICIT category change that cannot be applied is a real failure and is surfaced.
    await this.#call(config, "label.set_torrent", [externalId, category ?? ""]);
  }

  async getMoveCompleted(
    config: ClientConfig,
    externalId: string
  ): Promise<ClientMoveCompletedState> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(externalId))
      throw new Error("Invalid torrent identity");
    const raw = (await this.#call(config, "core.get_torrent_status", [
      externalId,
      ["move_completed", "move_completed_path", "total_size"],
    ])) as { move_completed?: unknown; move_completed_path?: unknown; total_size?: unknown } | null;
    if (
      !raw ||
      typeof raw.move_completed !== "boolean" ||
      !(raw.move_completed_path === null || typeof raw.move_completed_path === "string") ||
      (raw.move_completed && !raw.move_completed_path)
    )
      throw new Error("Deluge did not prove the native completion policy");
    return {
      mode: "after-completion",
      enabled: raw.move_completed,
      path:
        typeof raw.move_completed_path === "string" && raw.move_completed_path
          ? raw.move_completed_path
          : null,
      canDisable: true,
      totalSizeBytes:
        typeof raw.total_size === "number" &&
        Number.isSafeInteger(raw.total_size) &&
        raw.total_size >= 0
          ? raw.total_size
          : null,
    };
  }
  async setMoveCompleted(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { enabled: boolean; path?: string | null }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setMoveCompleted");
    if (options.enabled && !options.path) {
      throw new Error("move-completed requires a destination path");
    }
    const opts: Record<string, unknown> = { move_completed: options.enabled };
    if (options.enabled) opts.move_completed_path = options.path;
    await this.#call(config, "core.set_torrent_options", [[externalId], opts]);
  }

  async setSeedPolicy(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    policy: SeedPolicyUpdate
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setSeedPolicy");
    const opts: Record<string, unknown> = {};
    if (policy.stopRatio == null) {
      opts.stop_at_ratio = false;
    } else {
      if (!(policy.stopRatio > 0)) throw new Error("stopRatio must be greater than 0");
      opts.stop_at_ratio = true;
      opts.stop_ratio = policy.stopRatio;
    }
    // remove_at_ratio DELETES the torrent when the ratio is hit. It is destructive, so it is only
    // ever sent when the caller explicitly asked for it — never implied by setting a ratio.
    if (policy.removeAtRatio !== undefined) opts.remove_at_ratio = policy.removeAtRatio === true;
    await this.#call(config, "core.set_torrent_options", [[externalId], opts]);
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
    // Deluge has a per-torrent stop ratio and no per-torrent seed time. A pure ratio goal stops at
    // the ratio; any time goal turns the per-torrent stop off so it keeps seeding until Mediarr's
    // cleanup gate sees the time met. remove_at_ratio is always false: Mediarr owns cleanup.
    const ratioOnly = goal.minRatio != null && goal.minSeedTimeSeconds == null;
    const native: Record<string, number | boolean> = ratioOnly
      ? { stop_at_ratio: true, stop_ratio: goal.minRatio!, remove_at_ratio: false }
      : { stop_at_ratio: false, remove_at_ratio: false };
    await this.#call(config, "core.set_torrent_options", [[externalId], native]);
    return { enforcement: ratioOnly ? "stops-at-goal" : "keeps-seeding", native };
  }

  async getTrackers(config: ClientConfig, externalId: string): Promise<ClientTracker[]> {
    const status = (await this.#call(config, "core.get_torrent_status", [
      externalId,
      ["trackers", "tracker_status"],
    ])) as {
      trackers?: { url?: string; tier?: number; message?: string }[];
      tracker_status?: string;
    } | null;
    const trackers = status?.trackers ?? [];
    return trackers.map((t) => ({
      url: t.url ?? "",
      // Deluge reports one overall tracker_status; per-tracker it exposes only the message.
      status: t.message || status?.tracker_status || null,
      tier: t.tier ?? null,
      peers: null,
    }));
  }

  async reannounce(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.reannounce");
    await this.#call(config, "core.force_reannounce", [[externalId]]);
  }
}

function assertPilotDispatch(cap: EffectCapability): void {
  assertCapability(cap, "ACQUISITION", "download.add");
  if (cap.op !== "download.add") throw new Error("Deluge film pilot requires a download.add grant");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safePathComponent(value: string): boolean {
  return Boolean(
    value &&
    value === value.trim() &&
    value !== "." &&
    value !== ".." &&
    !/[\u0000-\u001f\u007f\\/:]/.test(value)
  );
}

function validatePilotBinding(binding: ScopedFilmPilotBinding): string {
  if (!V1_HASH.test(binding.expectedInfohash))
    throw new ScopedFilmPilotError("invalid-infohash", "", "not-submitted");
  const path = binding.expectedSavePath;
  if (!path.startsWith("/") || !path.slice(1).split("/").every(safePathComponent))
    throw new ScopedFilmPilotError("invalid-save-path", binding.expectedInfohash, "not-submitted");
  return binding.expectedInfohash;
}

function pilotFiles(raw: unknown, name: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length !== 1 || typeof name !== "string" || !isRecord(raw[0]))
    return null;
  const { path, size } = raw[0];
  if (
    typeof path !== "string" ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0
  )
    return null;
  const [root, child, extra] = path.split("/");
  const leaf = child ?? root;
  if (
    root !== name ||
    !safePathComponent(root) ||
    extra !== undefined ||
    !leaf ||
    !safePathComponent(leaf) ||
    !/\.(mkv|mp4)$/i.test(leaf) ||
    /(?:^|[ ._-])sample(?:[ ._-]|$)/i.test(leaf)
  )
    return null;
  return [path];
}

/**
 * Deluge file priorities are 0..7, but only 0/1/4/7 are meaningful (Skip/Low/Normal/High). Mediarr
 * speaks in intent, so the mapping lives here and nowhere else.
 */
function toDelugePriority(priority: FilePriority): number {
  switch (priority) {
    case "skip":
      return 0;
    case "low":
      return 1;
    case "high":
      return 7;
    case "normal":
      return 4;
  }
}

function fromDelugePriority(value: number | undefined): FilePriority {
  if (value === undefined) return "normal";
  if (value <= 0) return "skip";
  if (value <= 3) return "low";
  if (value >= 6) return "high";
  return "normal";
}

interface DelugeTorrent {
  name: string;
  state: string;
  progress: number;
  total_size?: number;
  total_done?: number;
  total_uploaded?: number;
  ratio?: number;
  seeding_time?: number;
  eta?: number;
  download_payload_rate?: number;
  upload_payload_rate?: number;
  tracker_status?: string;
  label?: string;
  save_path?: string;
  message?: string;
}
