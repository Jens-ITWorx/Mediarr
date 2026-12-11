import type { DownloadRow, DownloadRowImport } from "@mediarr/contracts/list-responses";
import { t, type MessageKey } from "../i18n/messages.js";
import { formatBytes } from "./format.js";
import { compactDuration } from "./activity-row-hints.js";

/**
 * Pure views for the Downloads rows that read client and import-journal evidence:
 * OP038 tracker problems, OP125 queue place, OP063 where an import landed and OP039 whether
 * removing the torrent in the client is safe for the library copy.
 */

const UNREGISTERED =
  /unregistered|not registered|torrent not found|infohash not found|unknown torrent|torrent (?:has been |was )?(?:deleted|removed|trumped|nuked)|trumped|nuked/i;
const TRACKER_FAILURE = /error|fail|timed? ?out|unreachable|refused|denied|not authori[sz]ed|forbidden|could not connect|connection/i;
const TRACKER_OK = /announce ok|^ok$|working|success/i;

export interface TrackerProblem {
  kind: "unregistered" | "trackerError";
  /** the tracker's or client's own words */
  message: string;
  explanation: string;
}

/**
 * OP038: a torrent the tracker no longer knows ("unregistered torrent") will never finish; a tracker
 * that reports an error may recover after a fresh announce. Only what the client reported is used:
 * no tracker text means no problem shown (and nothing guessed).
 */
export function trackerProblem(row: Pick<DownloadRow, "status" | "transfer">): TrackerProblem | null {
  if (row.status === "imported" || row.status === "failed" || row.status === "abandoned") return null;
  const tracker = row.transfer?.trackerState?.trim() || null;
  const error = row.transfer?.errorMessage?.trim() || null;
  const unregistered = [tracker, error].find((text) => text && UNREGISTERED.test(text));
  if (unregistered)
    return { kind: "unregistered", message: unregistered, explanation: t("downloadEvidence.tracker.unregistered") };
  if (tracker && !TRACKER_OK.test(tracker) && TRACKER_FAILURE.test(tracker))
    return { kind: "trackerError", message: tracker, explanation: t("downloadEvidence.tracker.error") };
  return null;
}

/** OP125: "Plaats 4 · start na ±25 min"; a side that cannot be known says "onbekend". */
export function queueText(row: Pick<DownloadRow, "queue">): string | null {
  const queue = row.queue;
  if (!queue) return null;
  const place = queue.position == null ? t("downloadEvidence.queue.placeUnknown") : t("downloadEvidence.queue.place", { position: queue.position });
  const start =
    queue.expectedStartSeconds == null
      ? t("downloadEvidence.queue.startUnknown")
      : queue.expectedStartSeconds < 60
        ? t("downloadEvidence.queue.startSoon")
        : t("downloadEvidence.queue.startAfter", { duration: compactDuration(queue.expectedStartSeconds * 1000) });
  return `${place} · ${start}`;
}

const MODE_LABEL: Record<NonNullable<DownloadRowImport["files"][number]["mode"]>, MessageKey> = {
  hardlink: "downloadEvidence.mode.hardlink",
  reflink: "downloadEvidence.mode.reflink",
  copy: "downloadEvidence.mode.copy",
  move: "downloadEvidence.mode.move",
};

export function importModeLabel(mode: DownloadRowImport["files"][number]["mode"]): string {
  return mode ? t(MODE_LABEL[mode]) : t("downloadEvidence.mode.unknown");
}

export interface LandingView {
  files: { path: string; size: string; mode: string; placed: boolean }[];
  /** files in the plan beyond the ones listed */
  more: number;
}

/**
 * OP063: where an imported row's files landed — library path, size and how (hardlink, copy, …),
 * read from the import journal. Null for a row that is not imported; an imported row without a
 * readable plan gets an empty list so the page can say the landing place was not recorded.
 */
export function landingView(row: Pick<DownloadRow, "status" | "importOutcome">): LandingView | null {
  if (row.status !== "imported") return null;
  const outcome = row.importOutcome;
  if (!outcome) return { files: [], more: 0 };
  return {
    files: outcome.files.map((file) => ({
      path: file.path,
      size: file.sizeBytes == null ? t("downloadEvidence.sizeUnknown") : formatBytes(file.sizeBytes),
      mode: importModeLabel(file.mode),
      placed: file.placed,
    })),
    more: Math.max(0, outcome.totalFiles - outcome.files.length),
  };
}

export interface RemovalSafety {
  tone: "safe" | "caution" | "unsafe" | "unknown";
  text: string;
}

/**
 * OP039: is removing this torrent in the client (for instance "remove at ratio") safe for the
 * library? Read-only, from the import journal: a hardlink or a separate copy/reflink keeps the
 * library file when the client deletes its data; a move left the client without its own copy; a row
 * not (fully) imported yet still has its only copy in the client. Shown only while the client seeds
 * or a seed goal applies. This is journal evidence, not a live filesystem check.
 */
export function removalSafety(row: Pick<DownloadRow, "status" | "transfer" | "seedRatioGoal" | "importOutcome">): RemovalSafety | null {
  const seedingContext = row.transfer?.seeding === true || (row.seedRatioGoal != null && row.seedRatioGoal > 0 && row.transfer != null);
  if (!seedingContext) return null;
  const outcome = row.importOutcome;
  if (!outcome || outcome.files.length === 0 || outcome.files.some((file) => !file.placed))
    return row.status === "imported" && !outcome
      ? { tone: "unknown", text: t("downloadEvidence.removal.unknown") }
      : { tone: "unsafe", text: t("downloadEvidence.removal.notImported") };
  const modes = new Set(outcome.files.map((file) => file.mode));
  if (modes.has(null)) return { tone: "unknown", text: t("downloadEvidence.removal.unknown") };
  if (modes.has("move")) return { tone: "caution", text: t("downloadEvidence.removal.moved") };
  if (modes.size === 1 && modes.has("hardlink")) return { tone: "safe", text: t("downloadEvidence.removal.hardlink") };
  return { tone: "safe", text: t("downloadEvidence.removal.copy") };
}
