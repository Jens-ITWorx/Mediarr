import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import type { ClientConfig, ClientJob, DownloadClientAdapter } from "@mediarr/download-clients";
import { RemotePathMapper, type PathMapping } from "@mediarr/storage";

/** Bounds: a validation reads at most this many jobs and reports at most this many folders. */
const MAX_JOBS = 500;
const MAX_FOLDERS = 50;

export type MappingCheck = "ok" | "missing" | "not_a_directory" | "not_readable" | "timed_out";

export type ObservedPathCheck =
  /** maps through a configured mapping to a reachable folder inside its local root */
  | "ok"
  /** no configured mapping covers the client-reported folder */
  | "unmapped"
  /** a mapping applies, but the mapped folder is missing or escapes its local root */
  | "unreachable";

export interface ClientPathValidation {
  mappings: { remotePrefix: string; localPrefix: string; local: MappingCheck }[];
  observed: {
    remotePath: string;
    jobs: number;
    check: ObservedPathCheck;
    mappedTo: string | null;
  }[];
  jobsInspected: number;
  observedTruncated: boolean;
  /** configured entries exist but the import rejects the list as a whole */
  mappingListRejected: boolean;
  /** An authenticated, unfiltered native inventory was returned in full. */
  completeInventory?: boolean;
  verdict: "ok" | "problems" | "no_evidence";
  summary: string;
}

const dirOf = (job: ClientJob): string | null => {
  const raw = job.savePath ?? null;
  if (raw) return raw.replace(/[\\/]+$/, "") || raw;
  const content = job.contentPath;
  if (!content) return null;
  const normalized = content.replace(/[\\/]+$/, "");
  const cut = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return cut > 0 ? normalized.slice(0, cut) : null;
};

async function checkLocal(prefix: string): Promise<MappingCheck> {
  const info = await stat(prefix).catch(() => null);
  if (!info) return "missing";
  if (!info.isDirectory()) return "not_a_directory";
  return (await access(prefix, constants.R_OK).then(
    () => true,
    () => false
  ))
    ? "ok"
    : "not_readable";
}

/**
 * The mappings the import path uses: the whole list is rejected on any malformed entry (more than
 * 16, blank or overlong prefixes, NUL), prefixes are trimmed, and a blackhole client without
 * mappings maps its own output folder onto itself.
 */
export function parseDownloadPathMappings(value: unknown): PathMapping[] {
  if (!Array.isArray(value) || value.length > 16) return [];
  const mappings: PathMapping[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const { remotePrefix, localPrefix } = item as Record<string, unknown>;
    if (
      typeof remotePrefix !== "string" ||
      typeof localPrefix !== "string" ||
      remotePrefix.trim().length === 0 ||
      localPrefix.trim().length === 0 ||
      remotePrefix.length > 2048 ||
      localPrefix.length > 2048 ||
      remotePrefix.includes("\0") ||
      localPrefix.includes("\0")
    )
      return [];
    mappings.push({ remotePrefix: remotePrefix.trim(), localPrefix: localPrefix.trim() });
  }
  return mappings;
}

/** Clients whose files Mediarr fetches itself, into a folder of its own. */
const SELF_FETCHING_KINDS = new Set(["realdebrid", "getcomics"]);

export function importPathMappings(kind: string, settings: Record<string, unknown>): PathMapping[] {
  const configured = parseDownloadPathMappings(settings.pathMappings);
  if (kind === "blackhole" && configured.length === 0) {
    const outputDir = settings.outputDir;
    if (typeof outputDir === "string" && path.isAbsolute(outputDir))
      configured.push({ remotePrefix: outputDir, localPrefix: outputDir });
  }
  // Real-Debrid files are fetched by Mediarr itself, so its download directory is already local
  if (SELF_FETCHING_KINDS.has(kind) && configured.length === 0) {
    const downloadDir = settings.downloadDir;
    if (typeof downloadDir === "string" && path.isAbsolute(downloadDir.trim()))
      configured.push({ remotePrefix: downloadDir.trim(), localPrefix: downloadDir.trim() });
  }
  return configured;
}

/** A stalled network mount must not hang the check: unanswered filesystem probes time out. */
const PROBE_TIMEOUT_MS = 5000;
function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), PROBE_TIMEOUT_MS);
    }),
  ]);
}

/**
 * Validates completed-download path mappings against what the client actually reports (#87):
 * every mapping's local folder must exist and be readable, and every folder the client saves
 * Mediarr's jobs into must map through a mapping to a reachable folder inside its local root.
 * Read-only: it lists the client's jobs and stats local folders; it changes nothing.
 */
export async function validateClientPaths(
  adapter: DownloadClientAdapter,
  config: ClientConfig,
  options: { requireComplete?: boolean; verifyNativeInventory?: boolean } = {}
): Promise<ClientPathValidation> {
  const mappings = importPathMappings(config.kind, config.settings);
  const raw = config.settings.pathMappings;
  const mappingListRejected =
    Array.isArray(raw) && raw.length > 0 && parseDownloadPathMappings(raw).length === 0;
  const mapper = new RemotePathMapper(mappings);
  const checkedMappings = await Promise.all(
    mappings.map(async (mapping) => ({
      remotePrefix: mapping.remotePrefix,
      localPrefix: mapping.localPrefix,
      local: await withTimeout(checkLocal(mapping.localPrefix), "timed_out" as MappingCheck),
    }))
  );
  const snapshot = options.verifyNativeInventory ? await adapter.getJobsSnapshot?.(config) : undefined;
  const inventoryAt = Date.parse(snapshot?.observedAt ?? "");
  const now = Date.now();
  const validSnapshot = snapshot?.authenticated === true && snapshot.complete === true &&
    Number.isFinite(inventoryAt) && inventoryAt <= now && now - inventoryAt <= PROBE_TIMEOUT_MS;
  const returned = snapshot?.jobs ?? await adapter.getJobs(config, config.category ? { category: config.category } : undefined);
  const jobs = returned.slice(0, MAX_JOBS);
  const folders = new Map<string, number>();
  for (const job of jobs) {
    const dir = dirOf(job);
    if (dir) folders.set(dir, (folders.get(dir) ?? 0) + 1);
  }
  const sorted = [...folders.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const observed = await Promise.all(
    sorted.slice(0, MAX_FOLDERS).map(async ([remotePath, count]) => {
      if (mapper.toLocal(remotePath) === null)
        return { remotePath, jobs: count, check: "unmapped" as const, mappedTo: null };
      const contained = await withTimeout(mapper.resolveContained(remotePath), null);
      return contained
        ? { remotePath, jobs: count, check: "ok" as const, mappedTo: contained.path }
        : {
            remotePath,
            jobs: count,
            check: "unreachable" as const,
            mappedTo: mapper.toLocal(remotePath),
          };
    })
  );
  const badMappings = checkedMappings.filter((m) => m.local !== "ok").length;
  const badFolders = observed.filter((o) => o.check !== "ok").length;
  const incomplete = Boolean(snapshot && !validSnapshot) || (options.requireComplete &&
    (returned.length > jobs.length || jobs.some(job => !dirOf(job)) || sorted.length > observed.length));
  // A client Mediarr runs itself (GetComics, Real-Debrid) writes into Mediarr's own folder, so
  // with no extra mapping there is no remote path to prove: a writable folder is the whole proof.
  const ownFolder =
    SELF_FETCHING_KINDS.has(config.kind) && parseDownloadPathMappings(raw).length === 0 &&
    !mappingListRejected && checkedMappings.length === 1 && checkedMappings[0]!.local === "ok" &&
    (await withTimeout(
      access(checkedMappings[0]!.localPrefix, constants.W_OK).then(() => true, () => false),
      false
    ))
      ? checkedMappings[0]!.localPrefix
      : null;
  const verdict =
    badMappings || badFolders || mappingListRejected || incomplete
      ? "problems"
      : observed.length === 0 && ownFolder === null
        ? "no_evidence"
        : "ok";
  const summary =
    verdict === "ok" && observed.length === 0 && ownFolder !== null
      ? `Mediarr downloads into its own folder ${ownFolder}, which it can write to.`
      : verdict === "ok"
      ? `All ${observed.length} folder(s) the client reported map to reachable local folders.`
      : verdict === "no_evidence"
        ? mappings.length === 0
          ? "No path mapping is configured and the client reported no Mediarr jobs yet."
          : "Mappings look valid; the client reported no Mediarr jobs to prove them against yet."
        : [
            mappingListRejected
              ? "The mapping list is rejected as a whole (a blank, overlong or extra entry), so imports use no mapping"
              : "",
            badMappings ? `${badMappings} mapping local folder(s) are missing or unreadable` : "",
            badFolders
              ? `${badFolders} reported folder(s) are unmapped or unreachable, so their downloads cannot be imported`
              : "",
            incomplete ? "Some reported jobs or folders could not be inspected" : "",
          ]
            .filter(Boolean)
            .join("; ") + ".";
  return {
    mappings: checkedMappings,
    observed,
    jobsInspected: jobs.length,
    observedTruncated: sorted.length > MAX_FOLDERS,
    mappingListRejected,
    ...(validSnapshot ? { completeInventory: true } : {}),
    verdict,
    summary,
  };
}
