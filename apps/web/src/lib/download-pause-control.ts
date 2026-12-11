import { downloadPauseControlReadSchema, downloadPauseControlReceiptSchema, type DownloadPauseControlRead } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

export type DownloadPauseFlow = { operationId: string; stage: "pending" | "uncertain" } | null;
export function settleDownloadPauseFlow(old: DownloadPauseFlow | undefined, operationId: string, next: DownloadPauseFlow): DownloadPauseFlow | undefined {
  return old?.operationId === operationId ? next : old;
}

export function readDownloadPauseControl(value: unknown, grabId: string, resourceRef: string | null): DownloadPauseControlRead {
  const parsed = downloadPauseControlReadSchema.safeParse(value);
  if (!parsed.success || parsed.data.grabId !== grabId || parsed.data.resourceRef !== resourceRef) throw new Error(t("downloadPause.invalidEvidence"));
  return parsed.data;
}
export function readDownloadPauseReceipt(value: unknown, grabId: string, action: "pause" | "resume") {
  const parsed = downloadPauseControlReceiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.grabId !== grabId || parsed.data.action !== action ||
    (parsed.data.outcome === "confirmed" && (action === "pause" ? parsed.data.state !== "paused" : !["queued", "downloading"].includes(parsed.data.state))))
    throw new Error(t("downloadPause.invalidEvidence"));
  return parsed.data;
}
