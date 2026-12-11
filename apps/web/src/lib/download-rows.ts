import { ACTIVE_GRAB_STATUSES } from "@mediarr/contracts/list-responses";
import type { DownloadRow } from "@mediarr/contracts/list-responses";
import type { ActivitySearch } from "./home-signals.js";
import { t } from "../i18n/messages.js";
import { formatBytes, formatNumber } from "./format.js";
import { compactDuration } from "./activity-row-hints.js";

/**
 * OP045: "via NZBgeek · release 3 d old" in an active row's meta line, to spot indexers that
 * deliver slow or dead releases. A side the server did not record is left out; null when neither is.
 */
export function releaseSourceText(
  row: { indexerName?: string | null | undefined; releasePublishedAt?: string | null | undefined },
  now: number = Date.now()
): string | null {
  const parts: string[] = [];
  const indexer = row.indexerName?.trim();
  if (indexer) parts.push(t("downloadsPage.viaIndexer", { indexer }));
  const published = row.releasePublishedAt ? Date.parse(row.releasePublishedAt) : Number.NaN;
  if (Number.isFinite(published) && now - published >= 0)
    parts.push(t("downloadsPage.releaseAge", { age: compactDuration(now - published) }));
  return parts.length ? parts.join(" · ") : null;
}

/** OP052: how many observed jobs are not on screen yet; 0 = all of them are. */
export function observedRemaining(total: number, loaded: number): number {
  return Math.max(0, total - loaded);
}

/**
 * Pure helpers for the Downloads page rows (OP030, OP046, OP048): where a row's timeline lives in
 * Activity, how a nameless magnet reads, and which observed jobs fold away.
 */

/** The Activity tab a grab with this status sits in (same buckets as the activity projection). */
export function activityTabForGrab(status: string): "active" | "attention" | "history" {
  if ((ACTIVE_GRAB_STATUSES as readonly string[]).includes(status) && status !== "reconciliation_required")
    return "active";
  if (status === "failed" || status === "reconciliation_required") return "attention";
  return "history";
}

/** OP030: Activity opened on this one download, narrowed to its title. */
export function downloadTimelineSearch(row: { id: string; status: string; resourceRef: string | null }): ActivitySearch {
  const tab = activityTabForGrab(row.status);
  return {
    ...(tab === "active" ? {} : { tab }),
    ...(row.resourceRef ? { entity: row.resourceRef } : {}),
    open: `grab:${row.id}`,
  };
}

const INFO_HASH = /^[0-9a-f]{40}$/i;
/** A magnet that never received metadata for this long is worth a warning. */
export const METADATA_STALL_MS = 30 * 60 * 1000;

export type ObservedName =
  | { kind: "name"; name: string }
  | { kind: "metadata"; shortHash: string; stalled: boolean };

/** OP046: a client job named only by its 40-character info hash is still fetching metadata. */
export function observedJobName(job: { name: string; firstSeenAt: string }, now: number = Date.now()): ObservedName {
  const name = job.name.trim();
  if (!INFO_HASH.test(name)) return { kind: "name", name: job.name };
  const seen = Date.parse(job.firstSeenAt);
  return {
    kind: "metadata",
    shortHash: name.slice(0, 8).toLowerCase(),
    stalled: Number.isFinite(seen) && now - seen >= METADATA_STALL_MS,
  };
}

/** OP048: finished and seeding jobs fold away so the few transfers still moving stay on top. */
export function splitObservedJobs<T extends { state: string; seeding: boolean }>(jobs: readonly T[]): { moving: T[]; settled: T[] } {
  const moving: T[] = [];
  const settled: T[] = [];
  for (const job of jobs) (job.seeding || job.state === "completed" ? settled : moving).push(job);
  return { moving, settled };
}

type TransferRow = Pick<DownloadRow, "status" | "progress" | "transfer" | "seedRatioGoal">;

/** OP033: "3.2 of 8.4 GB" beside the percentage, from what the client last reported. */
export function transferBytesText(row: TransferRow): string | null {
  const size = row.transfer?.sizeBytes;
  if (size == null || size <= 0) return null;
  const done = row.transfer?.downloadedBytes ?? (row.progress != null ? Math.round(row.progress * size) : null);
  if (done == null) return t("downloadRows.sizeOnly", { size: formatBytes(size) });
  return t("downloadRows.bytesOf", { done: formatBytes(Math.min(done, size)), size: formatBytes(size) });
}

/** OP037: why the progress is unknown, instead of a bare "Unknown". */
export function unknownProgressReason(row: TransferRow): string {
  if (row.status === "pending" || row.status === "dispatching") return t("downloadRows.unknown.notSent");
  if (row.status === "dispatch_unknown") return t("downloadRows.unknown.dispatchUnknown");
  if (!row.transfer) return t("downloadRows.unknown.notSeen");
  if (row.transfer.state === "queued") return t("downloadRows.unknown.queued");
  if (row.transfer.state === "paused") return t("downloadRows.unknown.paused");
  return t("downloadRows.unknown.noProgress");
}

/** OP032: a seeding row's ratio against its goal, as text and as a 0–1 share for a short bar. */
export function seedGoalView(row: TransferRow): { text: string; share: number } | null {
  const transfer = row.transfer;
  if (!transfer?.seeding || transfer.ratio == null) return null;
  const ratio = formatNumber(Math.round(transfer.ratio * 100) / 100);
  const goal = row.seedRatioGoal;
  if (goal == null || goal <= 0) return { text: t("downloadRows.ratioOnly", { ratio }), share: 0 };
  return {
    text: t("downloadRows.ratioOfGoal", { ratio, goal: formatNumber(goal) }),
    share: Math.max(0, Math.min(1, transfer.ratio / goal)),
  };
}

export type ImportPhaseKey = "downloaded" | "checked" | "imported";
export type ImportPhaseState = "done" | "active" | "attention" | "pending";

/**
 * VI014: where a finished download sits between client and library — downloaded, checked (an
 * import plan exists) and imported. Null while the download is still transferring, so the row keeps
 * its progress bar until the client is done.
 */
export function importPhases(row: { status: string; importPlanned?: boolean | undefined }): { key: ImportPhaseKey; state: ImportPhaseState }[] | null {
  const finished = row.status === "completed" || row.status === "reconciliation_required" || row.status === "imported";
  if (!finished) return null;
  const imported = row.status === "imported";
  const planned = imported || row.importPlanned === true;
  return [
    { key: "downloaded", state: "done" },
    {
      key: "checked",
      state: planned ? "done" : row.status === "reconciliation_required" ? "attention" : "active",
    },
    {
      key: "imported",
      state: imported ? "done" : planned ? (row.status === "reconciliation_required" ? "attention" : "active") : "pending",
    },
  ];
}

/** OP064: how long an imported grab took from the grab to the moment it was finished. */
export function grabTurnaround(row: { status: string; grabbedAt: string; completedAt: string | null }): string | null {
  if (row.status !== "imported" || !row.completedAt) return null;
  const ms = Date.parse(row.completedAt) - Date.parse(row.grabbedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return t("downloadsPage.turnaround", { duration: compactDuration(ms) });
}

/**
 * OP050: after "Observe now", what the pass found per client — how many were read and which
 * could not be reached — instead of a bare "completed".
 */
export function observationSummary(
  clients: ReadonlyArray<{ name: string; enabled: boolean; health: { state: string } }>
): string | null {
  const enabled = clients.filter((client) => client.enabled);
  if (enabled.length === 0) return null;
  const failed = enabled.filter((client) => client.health.state === "failed");
  const read = enabled.length - failed.length;
  const base = t(read === 1 ? "downloadsPage.observedClientsOne" : "downloadsPage.observedClients", { count: read });
  return failed.length === 0
    ? base
    : `${base} · ${t("downloadsPage.observedUnreachable", { names: failed.map((client) => client.name).join(", ") })}`;
}

/** OP058: enabled clients in the list; switched-off ones fold away together. */
export function enabledFirst<T extends { enabled: boolean }>(clients: readonly T[]): { enabled: T[]; disabled: T[] } {
  return { enabled: clients.filter((c) => c.enabled), disabled: clients.filter((c) => !c.enabled) };
}

/**
 * OP035: "Upgrade: WEBDL-720p → Bluray-1080p" for a grab that replaces a present file; a side the
 * server could not read says "onbekend" rather than guessing. Null when the row is no upgrade.
 */
export function upgradeView(row: { upgrade?: { from: string | null; to: string | null } | null | undefined }): { text: string; label: string } | null {
  if (!row.upgrade) return null;
  const unknown = t("downloads.upgrade.unknown");
  const from = row.upgrade.from?.trim() || unknown;
  const to = row.upgrade.to?.trim() || unknown;
  return { text: t("downloads.upgrade", { from, to }), label: t("downloads.upgrade.label", { from, to }) };
}

/** AU-G02: how long a paused or idle observed download may sit before it counts as stuck. */
export const STUCK_AFTER_DAYS = 7;

/**
 * AU-G02: an observed download that is paused, or queued/downloading without any progress, and was
 * first seen more than a week ago. Read-only: the label only helps find old leftovers in a client.
 */
export function isStuckObserved(
  job: { state: string; progress: number; seeding: boolean; firstSeenAt: string },
  now: number
): boolean {
  if (job.seeding || job.state === "completed" || job.state === "failed") return false;
  const idle = job.state === "paused" || job.progress <= 0;
  const seen = Date.parse(job.firstSeenAt);
  return idle && Number.isFinite(seen) && now - seen > STUCK_AFTER_DAYS * 86_400_000;
}

export function stuckObservedSummary(
  jobs: readonly { state: string; progress: number; seeding: boolean; firstSeenAt: string; sizeBytes: number | null }[],
  now: number
): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const job of jobs) {
    if (!isStuckObserved(job, now)) continue;
    count++;
    bytes += job.sizeBytes ?? 0;
  }
  return { count, bytes };
}
