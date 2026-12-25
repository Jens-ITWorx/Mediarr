import { t } from "../i18n/messages.js";

/** What the operator chose in the "Remove from client" panel. Data deletion is never defaulted on. */
export interface DownloadRemovalChoice {
  deleteData: boolean;
  blocklist: boolean;
  searchAgain: boolean;
}

export const DEFAULT_DOWNLOAD_REMOVAL: DownloadRemovalChoice = { deleteData: false, blocklist: true, searchAgain: true };

export type DownloadRemovalOutcome = "removed" | "not_in_client" | "local_only";
export interface DownloadRemovalReceipt {
  grabId: string;
  outcome: DownloadRemovalOutcome;
  blocklisted: boolean;
  search: "queued" | "suppressed" | "not_requested";
}

/** Grabs that may still hold a client job (the server refuses the rest). */
const REMOVABLE = new Set<string>(["dispatch_unknown", "reconciliation_required", "sent", "downloading", "completed"]);
export function canRemoveFromClient(status: string | null | undefined): boolean {
  return typeof status === "string" && REMOVABLE.has(status);
}

const OUTCOMES = new Set<string>(["removed", "not_in_client", "local_only"]);
const SEARCHES = new Set<string>(["queued", "suppressed", "not_requested"]);

/** Accept only a receipt for this exact download; anything else is not evidence of a removal. */
export function readDownloadRemovalReceipt(value: unknown, grabId: string): DownloadRemovalReceipt {
  const row = value as Partial<DownloadRemovalReceipt> | null;
  if (
    !row ||
    typeof row !== "object" ||
    row.grabId !== grabId ||
    typeof row.outcome !== "string" ||
    !OUTCOMES.has(row.outcome) ||
    typeof row.blocklisted !== "boolean" ||
    typeof row.search !== "string" ||
    !SEARCHES.has(row.search)
  )
    throw new Error(t("downloadRemove.invalidReceipt"));
  return { grabId, outcome: row.outcome, blocklisted: row.blocklisted, search: row.search };
}

/** The confirmation question names the title and says plainly when data is deleted for good. */
export function downloadRemovalQuestion(title: string, choice: DownloadRemovalChoice): string {
  return t(choice.deleteData ? "downloadRemove.confirmWithData" : "downloadRemove.confirm", { title });
}

/** One sentence per thing that happened, in the order the server did it. */
export function downloadRemovalSummary(receipt: DownloadRemovalReceipt): string[] {
  const lines = [t(`downloadRemove.outcome.${receipt.outcome}`)];
  if (receipt.blocklisted) lines.push(t("downloadRemove.blocked"));
  if (receipt.search === "queued") lines.push(t("downloadRemove.searchQueued"));
  if (receipt.search === "suppressed") lines.push(t("downloadRemove.searchSuppressed"));
  return lines;
}
