import { assertCapability, type EffectCapability } from "@mediarr/effects";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type ClientCapabilities,
  type ClientJob,
  type ConnectionTestResult,
  type DownloadClientAdapter,
} from "./types.js";
import { torrentPayloadName } from "./infohash.js";

/**
 * Blackhole transport: drops .torrent/.nzb files into a watch directory an external client
 * monitors, and reports only a nonempty regular-file tree that has settled in the output directory.
 * settings: { watchDir, outputDir, protocol?: "torrent" | "usenet" }.
 *
 * Identity is the PAYLOAD NAME, because that is the only identity this transport can ever observe
 * again: add() returns `blackhole:<info.name>` (torrents) or `blackhole:<dropped basename>` (NZBs),
 * getJobs() reports the still-unconsumed watch file as queued under the same id and the payload
 * appearing in the output directory as completed under it. An infohash would be strictly better
 * identity but nothing on the completion side could ever match it. Between watch consumption and
 * payload appearance the job is INVISIBLE — declared via reportsInFlightJobs: false so the poller
 * holds instead of failing on absence. The weakest adapter by design, kept for exotic setups.
 */
export class BlackholeAdapter implements DownloadClientAdapter {
  readonly kind = "blackhole";
  // A watch folder is write-and-forget: once the file is dropped there is no job to talk to, so
  // every control capability is false. The UI hides those controls rather than offering ones that
  // would fail.
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: false,
    supportsRemove: false,
    supportsRemoveWithData: false,
    supportsCategories: false,
    supportsSetCategory: false,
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
    // Between watch-consumption and payload appearance there is NOTHING to enumerate.
    reportsInFlightJobs: false,
    supportsTags: false,
  } as const;

  capabilitiesFor(config: ClientConfig): ClientCapabilities {
    const protocol = config.settings["protocol"];
    if (protocol !== undefined && protocol !== "torrent" && protocol !== "usenet")
      throw new Error("Blackhole protocol must be torrent or usenet");
    return { ...this.capabilities, protocol: protocol ?? "torrent" };
  }

  #dirs(config: ClientConfig): { watchDir: string; outputDir: string } {
    const watchDir = String(config.settings["watchDir"] ?? "");
    const outputDir = String(config.settings["outputDir"] ?? "");
    if (!watchDir || !outputDir) {
      throw new Error(
        `Blackhole "${config.name}" requires settings.watchDir and settings.outputDir`
      );
    }
    return { watchDir, outputDir };
  }

  async testConnection(config: ClientConfig): Promise<ConnectionTestResult> {
    try {
      this.capabilitiesFor(config);
      const { watchDir, outputDir } = this.#dirs(config);
      await fsp.access(watchDir);
      await fsp.access(outputDir);
      return { ok: true };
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
    const { watchDir } = this.#dirs(config);
    if (!input.fileContent) {
      throw new Error("Blackhole requires pre-fetched fileContent (.torrent/.nzb bytes)");
    }
    const name = sanitize(input.fileName ?? input.releaseTitle ?? "release.torrent");
    await fsp.mkdir(watchDir, { recursive: true });
    await fsp.writeFile(path.join(watchDir, name), input.fileContent);
    // The id must be something getJobs() can OBSERVE later: the torrent's internal payload name
    // (what the external client materializes in outputDir), falling back to the dropped basename
    // for NZBs, whose output directory is conventionally named after the .nzb file.
    const payloadName = torrentPayloadName(input.fileContent) ?? stripExtension(name);
    return { externalId: `blackhole:${payloadName}` };
  }

  async getJobs(config: ClientConfig): Promise<ClientJob[]> {
    const { watchDir, outputDir } = this.#dirs(config);
    const jobs = new Map<string, ClientJob>();

    // Output only wins after the entire regular-file tree has settled. A folder's existence alone
    // says nothing about whether an external downloader has finished writing its children.
    for (const entry of await fsp.readdir(outputDir).catch(() => [] as string[])) {
      const full = path.join(outputDir, entry);
      const evidence = await settledPayload(full);
      jobs.set(`blackhole:${entry}`, {
        externalId: `blackhole:${entry}`,
        name: entry,
        state: evidence.complete ? "completed" : "downloading",
        progress: evidence.complete ? 1 : 0,
        ...(!evidence.complete ? { busy: true } : {}),
        sizeBytes: evidence.bytes,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: null,
        savePath: outputDir,
        contentPath: evidence.complete ? full : null,
        seeding: false,
        errorMessage: evidence.error,
      });
    }

    // Dropped files the external watcher has not consumed yet: visible as queued. A .torrent's id
    // uses its payload name (matching add()); other files fall back to the stripped basename.
    for (const entry of await fsp.readdir(watchDir).catch(() => [] as string[])) {
      const full = path.join(watchDir, entry);
      const stat = await fsp.stat(full).catch(() => null);
      if (!stat?.isFile()) continue;
      let payloadName: string | null = null;
      if (entry.toLowerCase().endsWith(".torrent")) {
        const bytes = await fsp.readFile(full).catch(() => null);
        if (bytes) payloadName = torrentPayloadName(bytes);
      }
      const externalId = `blackhole:${payloadName ?? stripExtension(entry)}`;
      if (jobs.has(externalId)) continue;
      jobs.set(externalId, {
        externalId,
        name: entry,
        state: "queued",
        progress: 0,
        sizeBytes: null,
        uploadedBytes: null,
        ratio: null,
        seedingTimeSeconds: null,
        etaSeconds: null,
        category: null,
        savePath: watchDir,
        contentPath: null,
        seeding: false,
        errorMessage: null,
      });
    }

    return [...jobs.values()];
  }
}

const SETTLE_MS = 30_000;
const MAX_PAYLOAD_ENTRIES = 10_000;

/** Filesystem timestamps survive restarts. No marker or cached observation can assert completion.
 * This is deliberately only a watch-folder settling heuristic, never a client's completion receipt.
 */
async function settledPayload(root: string): Promise<{ complete: boolean; bytes: number | null; error: string | null }> {
  let count = 0, bytes = 0, files = 0;
  let complete = true;
  const cutoff = Date.now() - SETTLE_MS;
  const visit = async (target: string, depth: number): Promise<void> => {
    if (++count > MAX_PAYLOAD_ENTRIES || depth > 64) throw new Error("Blackhole payload exceeds the bounded settling scan; review it manually");
    const before = await fsp.lstat(target);
    if (before.isSymbolicLink() || (!before.isFile() && !before.isDirectory()))
      throw new Error("Blackhole payload contains a link or special file; review it manually");
    if (before.mtimeMs > cutoff || before.ctimeMs > cutoff) complete = false;
    if (before.isDirectory()) {
      const entries = await fsp.opendir(target);
      for await (const entry of entries) await visit(path.join(target, entry.name), depth + 1);
    } else {
      files++;
      bytes += before.size;
      if (!Number.isSafeInteger(bytes)) throw new Error("Blackhole payload size cannot be verified");
    }
    const after = await fsp.lstat(target);
    if (after.ino !== before.ino || after.dev !== before.dev || after.mode !== before.mode ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
      complete = false;
  };
  try {
    await visit(root, 0);
    return { complete: complete && files > 0 && bytes > 0, bytes, error: null };
  } catch (error) {
    // This row stays visible as held/in flight. Never import an unverified tree or turn a scan
    // failure into a content failure that blocklists the release.
    return { complete: false, bytes: null, error: error instanceof Error && error.message.startsWith("Blackhole")
      ? error.message : "Blackhole payload is changing or unavailable; completion is unverified" };
  }
}

function stripExtension(name: string): string {
  return name.replace(/\.(torrent|nzb)$/i, "");
}

function sanitize(name: string): string {
  return name
    .replace(/[/\\?%*:|"<>]/g, "_")
    .trim()
    .slice(0, 180);
}
