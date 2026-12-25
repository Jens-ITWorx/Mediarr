import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SafeHttpClient } from "@mediarr/networking";
import { HttpRequestError } from "@mediarr/networking";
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

/** Transmission RPC (2.40+/4.x): POST /transmission/rpc with X-Transmission-Session-Id handshake. */
export class TransmissionAdapter implements DownloadClientAdapter {
  readonly kind = "transmission";
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: ["skip", "low", "normal", "high"],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    supportsRemoveWithData: true,
    supportsCategories: false, // Transmission has no categories; download-dir subfolders instead
    supportsSetCategory: false,
    supportsSetPriority: true,
    supportsFilePriorities: true,
    reportsFiles: true,
    supportsMoveCompleted: true,
    supportsSeedPolicy: true,
    // Transmission stops at the ratio; it never deletes the torrent for you. Declaring this false is
    // what keeps a "remove at ratio" control from appearing for a client that cannot honour it.
    supportsSeedPolicyRemoval: false,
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

  readonly #sessions = new Map<string, string>();

  constructor(private readonly http: SafeHttpClient) {}

  #rpcUrl(config: ClientConfig): string {
    return `${clientBaseUrl(config)}/transmission/rpc`;
  }

  async #call(
    config: ClientConfig,
    method: string,
    args: Record<string, unknown> = {}
  ): Promise<unknown> {
    const doCall = async (sessionId: string | undefined) =>
      this.http.request(this.#rpcUrl(config), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(sessionId ? { "x-transmission-session-id": sessionId } : {}),
          ...(config.username
            ? {
                authorization: `Basic ${Buffer.from(`${config.username}:${config.password ?? ""}`).toString("base64")}`,
              }
            : {}),
        },
        body: JSON.stringify({ method, arguments: args }),
      });

    try {
      const res = await doCall(this.#sessions.get(config.id));
      return this.#unwrap(config, res.json());
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 409) {
        // standard handshake: the 409 response carries the session id to retry with
        const header = err.headers?.["x-transmission-session-id"];
        const sessionId = Array.isArray(header) ? header[0] : header;
        if (!sessionId) throw new Error("Transmission 409 without X-Transmission-Session-Id");
        this.#sessions.set(config.id, sessionId);
        const res = await doCall(sessionId);
        return this.#unwrap(config, res.json());
      }
      throw err;
    }
  }

  #unwrap(config: ClientConfig, body: unknown): unknown {
    const parsed = body as { result?: string; arguments?: unknown };
    if (parsed.result !== "success") {
      throw new Error(`Transmission "${config.name}": ${parsed.result ?? "unknown error"}`);
    }
    return parsed.arguments;
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      const args = (await this.#call(config, "session-get")) as { version?: string };
      return { ok: true, version: args.version };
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
    const args: Record<string, unknown> = { paused: input.paused ?? false };
    if (input.correlationId) args["labels"] = [input.correlationId];
    let precomputed: string | null = null;
    if (input.fileContent) {
      args["metainfo"] = Buffer.from(input.fileContent).toString("base64");
      precomputed = infohashFromTorrentFile(input.fileContent);
    } else if (input.url) {
      args["filename"] = input.url;
      if (input.url.startsWith("magnet:")) precomputed = infohashFromMagnet(input.url);
    } else {
      throw new Error("Transmission add requires a url or fileContent");
    }
    const result = (await this.#call(config, "torrent-add", args)) as {
      "torrent-added"?: { hashString?: string };
      "torrent-duplicate"?: { hashString?: string };
    };
    const hash =
      result["torrent-added"]?.hashString ?? result["torrent-duplicate"]?.hashString ?? precomputed;
    return { externalId: hash?.toLowerCase() ?? null };
  }

  /** A successful authenticated torrent-get with no ids includes all torrents. */
  async getJobsSnapshot(config: ClientConfig) {
    return completeTorrentInventory(await this.getJobs(config));
  }

  async getJobs(config: ClientConfig): Promise<ClientJob[]> {
    const args = (await this.#call(config, "torrent-get", {
      fields: [
        "hashString",
        "name",
        "status",
        "percentDone",
        "totalSize",
        "uploadedEver",
        "uploadRatio",
        "secondsSeeding",
        "eta",
        "downloadDir",
        "error",
        "errorString",
        "isFinished",
        "queuePosition",
        "rateDownload",
        "labels",
      ],
    })) as { torrents?: TransmissionTorrent[] };

    if (
      !args ||
      !Array.isArray(args.torrents) ||
      args.torrents.length > 10_000 ||
      args.torrents.some(
        (t) =>
          !t ||
          typeof t.hashString !== "string" ||
          typeof t.name !== "string" ||
          !Number.isFinite(t.status) ||
          !Number.isFinite(t.percentDone)
      )
    )
      throw new Error("Transmission returned an invalid torrent inventory");
    return args.torrents.map((t) => {
      // status: 0 stopped, 1/2 verify, 3 queued dl, 4 downloading, 5 queued seed, 6 seeding
      // error: 0 ok, 1 tracker warning, 2 tracker error, 3 local error. Only a LOCAL error (3) is a
      // definitive failure; tracker warnings/errors are routinely transient (one dead tracker among
      // many, an announce hiccup) while the transfer continues over DHT/PEX/other trackers. Mapping
      // those to "failed" made the poller fail and permanently blocklist healthy releases.
      let state: NormalizedJobState;
      const seeding = t.status === 5 || t.status === 6;
      const busy = t.status === 1 || t.status === 2;
      if (t.error === 3) state = "failed";
      else if (busy) state = "downloading";
      else if (t.percentDone >= 1) state = "completed";
      else if (t.status === 0) state = "paused";
      else if (t.status === 3) state = "queued";
      else state = "downloading";
      return {
        externalId: t.hashString.toLowerCase(),
        name: t.name,
        state,
        progress: t.percentDone,
        ...(busy ? { busy: true } : {}),
        sizeBytes: t.totalSize ?? null,
        uploadedBytes: t.uploadedEver ?? null,
        ratio: t.uploadRatio != null && t.uploadRatio >= 0 ? t.uploadRatio : null,
        seedingTimeSeconds: t.secondsSeeding ?? null,
        etaSeconds: t.eta != null && t.eta >= 0 ? t.eta : null,
        ...(t.rateDownload != null && t.rateDownload >= 0
          ? { downloadSpeedBytesPerSecond: t.rateDownload }
          : {}),
        // OP125: Transmission's queue order (0-based, lower = sooner)
        ...(typeof t.queuePosition === "number" && t.queuePosition >= 0
          ? { queuePosition: t.queuePosition }
          : {}),
        // OP038: error 1 = tracker warning, 2 = tracker error; the message is the tracker's own words
        ...(t.errorString && (t.error === 1 || t.error === 2)
          ? { trackerState: t.errorString }
          : {}),
        category: null,
        tags: Array.isArray(t.labels)
          ? t.labels.filter((label): label is string => typeof label === "string")
          : [],
        savePath: t.downloadDir ?? null,
        contentPath: t.downloadDir ? `${t.downloadDir.replace(/\/+$/, "")}/${t.name}` : null,
        seeding,
        // Surface any errorString (including a transient tracker warning) for operator visibility,
        // but a non-local warning does NOT change state to failed above.
        errorMessage: t.errorString || null,
      };
    });
  }

  async pause(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    await this.#call(config, "torrent-stop", { ids: [externalId] });
  }

  async resume(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    await this.#call(config, "torrent-start", { ids: [externalId] });
  }

  async remove(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    await this.#call(config, "torrent-remove", {
      ids: [externalId],
      "delete-local-data": options.deleteData,
    });
  }

  async setPriority(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priority: "top" | "normal"
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setPriority");
    await this.#call(config, priority === "top" ? "queue-move-top" : "queue-move-bottom", {
      ids: [externalId],
    });
  }

  // ---- contract-level depth ------------------------------------------------
  // Argument names follow the Transmission RPC spec (files / fileStats, files-wanted /
  // files-unwanted, priority-high|normal|low, seedRatioLimit + seedRatioMode, torrent-set-location,
  // torrent-reannounce).

  async getFiles(config: ClientConfig, externalId: string): Promise<ClientJobFile[]> {
    const args = (await this.#call(config, "torrent-get", {
      ids: [externalId],
      fields: ["files", "fileStats"],
    })) as { torrents?: { files?: TrFile[]; fileStats?: TrFileStat[] }[] };
    const torrent = args.torrents?.[0];
    const files = torrent?.files ?? [];
    const stats = torrent?.fileStats ?? [];
    return files.map((f, i) => {
      const stat = stats[i];
      const length = f.length ?? 0;
      return {
        index: i,
        path: f.name ?? "",
        sizeBytes: length,
        progress:
          length > 0 ? Math.min(1, (stat?.bytesCompleted ?? f.bytesCompleted ?? 0) / length) : 0,
        // "wanted: false" is Transmission's skip; priority only means anything for wanted files.
        priority: stat?.wanted === false ? "skip" : fromTrPriority(stat?.priority),
      };
    });
  }

  /**
   * Transmission expresses selection and priority as SEPARATE index lists, so one update becomes one
   * torrent-set with up to five lists. Skipping is `files-unwanted` rather than a priority value —
   * conflating the two would make "skip" merely deprioritise, and the file would still download.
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
          `Transmission "${config.name}": file index ${update.index} is outside this job (0..${max})`
        );
      }
    }
    const wanted: number[] = [];
    const unwanted: number[] = [];
    const high: number[] = [];
    const normal: number[] = [];
    const low: number[] = [];
    for (const update of priorities) {
      if (update.priority === "skip") {
        unwanted.push(update.index);
        continue;
      }
      // Re-selecting matters: a file previously marked unwanted stays unwanted otherwise.
      wanted.push(update.index);
      if (update.priority === "high") high.push(update.index);
      else if (update.priority === "low") low.push(update.index);
      else normal.push(update.index);
    }
    const args: Record<string, unknown> = { ids: [externalId] };
    if (wanted.length > 0) args["files-wanted"] = wanted;
    if (unwanted.length > 0) args["files-unwanted"] = unwanted;
    if (high.length > 0) args["priority-high"] = high;
    if (normal.length > 0) args["priority-normal"] = normal;
    if (low.length > 0) args["priority-low"] = low;
    await this.#call(config, "torrent-set", args);
  }

  /**
   * Transmission moves the payload with torrent-set-location; `move: true` relocates the existing
   * data rather than merely looking for it there, which is the only behaviour that matches what
   * "put completed downloads here" means.
   */
  async getMoveCompleted(
    config: ClientConfig,
    externalId: string
  ): Promise<ClientMoveCompletedState> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(externalId))
      throw new Error("Invalid torrent identity");
    const raw = (await this.#call(config, "torrent-get", {
      ids: [externalId],
      fields: ["hashString", "downloadDir", "totalSize"],
    })) as { torrents?: { hashString?: unknown; downloadDir?: unknown; totalSize?: unknown }[] };
    if (!Array.isArray(raw?.torrents) || raw.torrents.length !== 1)
      throw new Error("Transmission did not prove the current torrent location");
    const row = raw.torrents[0]!;
    if (
      typeof row.hashString !== "string" ||
      row.hashString.toLowerCase() !== externalId.toLowerCase() ||
      typeof row.downloadDir !== "string" ||
      !row.downloadDir
    )
      throw new Error("Transmission torrent location identity changed");
    return {
      mode: "relocate-now",
      enabled: true,
      path: row.downloadDir,
      canDisable: false,
      totalSizeBytes:
        typeof row.totalSize === "number" &&
        Number.isSafeInteger(row.totalSize) &&
        row.totalSize >= 0
          ? row.totalSize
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
    if (!options.enabled) {
      throw new Error(
        `Transmission "${config.name}": a completed path cannot be un-set; set a path instead`
      );
    }
    if (!options.path) throw new Error("move-completed requires a destination path");
    await this.#call(config, "torrent-set-location", {
      ids: [externalId],
      location: options.path,
      move: true,
    });
  }

  async setSeedPolicy(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    policy: SeedPolicyUpdate
  ): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setSeedPolicy");
    if (policy.removeAtRatio === true) {
      // Refused rather than silently downgraded to "stop": the caller asked for the destructive
      // behaviour and must learn this client will not do it.
      throw new Error(
        `Transmission "${config.name}": stops at the ratio but never removes; use stop-at-ratio instead`
      );
    }
    if (policy.stopRatio == null) {
      // seedRatioMode 0 = follow the global setting. Clearing an override restores the global limit
      // rather than seeding forever.
      await this.#call(config, "torrent-set", { ids: [externalId], seedRatioMode: 0 });
      return;
    }
    if (!(policy.stopRatio > 0)) throw new Error("stopRatio must be greater than 0");
    // seedRatioMode 1 = honour this torrent's own limit.
    await this.#call(config, "torrent-set", {
      ids: [externalId],
      seedRatioLimit: policy.stopRatio,
      seedRatioMode: 1,
    });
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
    // Transmission has a per-torrent ratio limit but no seed-time limit. A pure ratio goal stops at
    // the ratio (mode 1); any time goal lifts the ratio limit (mode 2 = unlimited) so the torrent
    // keeps seeding until Mediarr's cleanup gate sees the time met. The idle limit is always lifted
    // so a global idle stop cannot end seeding early.
    const ratioOnly = goal.minRatio != null && goal.minSeedTimeSeconds == null;
    const native: Record<string, number> = ratioOnly
      ? { seedRatioLimit: goal.minRatio!, seedRatioMode: 1, seedIdleMode: 2 }
      : { seedRatioMode: 2, seedIdleMode: 2 };
    await this.#call(config, "torrent-set", { ids: [externalId], ...native });
    return { enforcement: ratioOnly ? "stops-at-goal" : "keeps-seeding", native };
  }

  async getTrackers(config: ClientConfig, externalId: string): Promise<ClientTracker[]> {
    const args = (await this.#call(config, "torrent-get", {
      ids: [externalId],
      fields: ["trackerStats"],
    })) as { torrents?: { trackerStats?: TrTrackerStat[] }[] };
    return (args.torrents?.[0]?.trackerStats ?? []).map((t) => ({
      url: t.announce ?? "",
      // The human-readable result is the useful one; the state code is the fallback.
      status:
        t.lastAnnounceResult ||
        (t.announceState != null ? (TR_ANNOUNCE_STATE[t.announceState] ?? null) : null),
      tier: typeof t.tier === "number" ? t.tier : null,
      peers:
        typeof t.lastAnnouncePeerCount === "number" && t.lastAnnouncePeerCount >= 0
          ? t.lastAnnouncePeerCount
          : null,
    }));
  }

  async reannounce(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.reannounce");
    await this.#call(config, "torrent-reannounce", { ids: [externalId] });
  }
}

/** Transmission file priority: -1 low, 0 normal, 1 high. */
function fromTrPriority(value: number | undefined): FilePriority {
  if (value === -1) return "low";
  if (value === 1) return "high";
  return "normal";
}

const TR_ANNOUNCE_STATE: Record<number, string> = {
  0: "inactive",
  1: "waiting",
  2: "queued",
  3: "announcing",
};

interface TrFile {
  name?: string;
  length?: number;
  bytesCompleted?: number;
}

interface TrFileStat {
  bytesCompleted?: number;
  wanted?: boolean;
  priority?: number;
}

interface TrTrackerStat {
  announce?: string;
  tier?: number;
  announceState?: number;
  lastAnnounceResult?: string;
  lastAnnouncePeerCount?: number;
}

interface TransmissionTorrent {
  hashString: string;
  name: string;
  status: number;
  percentDone: number;
  totalSize?: number;
  uploadedEver?: number;
  uploadRatio?: number;
  secondsSeeding?: number;
  eta?: number;
  downloadDir?: string;
  error?: number;
  errorString?: string;
  queuePosition?: number;
  rateDownload?: number;
  labels?: unknown[];
}
