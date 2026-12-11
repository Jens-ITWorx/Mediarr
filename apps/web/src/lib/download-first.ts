import type { DownloadRow } from "@mediarr/contracts/list-responses";
import type { ClientCapabilityView } from "./client-job-controls.js";

/**
 * OP028 — whether a download row may offer "Download first": it waits in its client's queue (the
 * client reported a queue place, OP125), it can be addressed at the client, and that client's kind
 * declares it can move a job to the top. Unknown capability offers nothing rather than a dead button.
 */
export function canDownloadFirst(
  row: Pick<DownloadRow, "status" | "queue" | "downloadClientId" | "externalClientJobId">,
  view: ClientCapabilityView | undefined
): boolean {
  if (!row.queue || !row.downloadClientId || !row.externalClientJobId) return false;
  if (row.status !== "sent" && row.status !== "downloading") return false;
  if (row.queue.position === 1) return false;
  const kind = view?.clients?.find((client) => client.id === row.downloadClientId)?.kind;
  const capabilities = kind ? view?.supportedKinds?.find((entry) => entry.kind === kind)?.capabilities : undefined;
  return capabilities?.supportsSetPriority === true;
}
