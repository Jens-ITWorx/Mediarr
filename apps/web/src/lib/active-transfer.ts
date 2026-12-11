import { t } from "../i18n/messages.js";

/** A grab the download client is still working on, as one short status for a hero or row. */
export interface TransferLike {
  status: string;
  progress: number | null;
  grabbedAt: string;
}

/** Statuses where the title is on its way: grabbed, queued, downloading or waiting for import. */
const ON_THE_WAY = new Set([
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
]);

export function isOnTheWay(status: string): boolean {
  return ON_THE_WAY.has(status);
}

/** The most recent grab that is still on its way, or null. */
export function activeTransfer<T extends TransferLike>(downloads: readonly T[]): T | null {
  return (
    [...downloads]
      .filter((d) => isOnTheWay(d.status))
      .sort((a, b) => Date.parse(b.grabbedAt) - Date.parse(a.grabbedAt))[0] ?? null
  );
}

/** The grab's 0–1 progress fraction as a whole percentage. */
export function progressPercent(progress: number | null): number | null {
  if (progress == null || !Number.isFinite(progress) || progress < 0) return null;
  return Math.round(Math.min(1, progress) * 100);
}

/** "Downloading 45%", "Queued" or "Importing". */
export function transferLabel(transfer: { status: string; progress: number | null }): string {
  if (transfer.status === "completed") return t("transfer.importing");
  if (transfer.status === "downloading") {
    const percent = progressPercent(transfer.progress);
    return percent === null
      ? t("transfer.downloading")
      : t("transfer.downloadingPercent", { percent });
  }
  return t("transfer.queued");
}

/** FS027 — a finished download that has not been imported for this long is stuck, not "importing". */
export const IMPORT_STUCK_AFTER_MS = 30 * 60_000;

export interface StuckTransfer {
  kind: "import" | "reconcile";
  /** ISO time the stuck state began (download finished, or the grab) */
  since: string;
}

/**
 * FS027 — the newest grab that is stuck: downloaded but not imported for half an hour (the file is
 * there, the title only looks missing), or a dispatch that needs manual reconciliation.
 */
export function stuckTransfer(
  downloads: readonly (TransferLike & { completedAt?: string | null })[],
  now: number = Date.now()
): StuckTransfer | null {
  const newest = [...downloads].sort((a, b) => Date.parse(b.grabbedAt) - Date.parse(a.grabbedAt));
  for (const d of newest) {
    if (d.status === "reconciliation_required") return { kind: "reconcile", since: d.grabbedAt };
    if (d.status === "completed") {
      const since = d.completedAt ?? d.grabbedAt;
      const at = Date.parse(since);
      if (Number.isFinite(at) && now - at >= IMPORT_STUCK_AFTER_MS) return { kind: "import", since };
      return null;
    }
    if (d.status === "imported") return null;
  }
  return null;
}
