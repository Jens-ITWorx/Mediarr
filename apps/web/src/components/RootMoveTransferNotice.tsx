import type { RootMoveTransfer } from "@mediarr/contracts/list-responses";
import { t } from "../i18n/messages.js";
import { formatBytes } from "../lib/format.js";

/** Older previews omit transfer metadata; current server refusals always fence confirmation. */
export function rootMoveTransferAllowed(transfer: RootMoveTransfer | undefined): boolean {
  return transfer?.supported !== false;
}

export function RootMoveTransferNotice({ transfer }: { transfer: RootMoveTransfer | undefined }) {
  if (!transfer) return null;
  const reason = transfer.reason === "incomplete-preview" ? t("rootMoveTransfer.incomplete")
    : transfer.reason === "linux-required" ? t("rootMoveTransfer.linuxRequired")
    : transfer.reason === "unsupported-filesystem" ? t("rootMoveTransfer.unsupportedFilesystem")
    : transfer.reason === "observation-unavailable" ? t("rootMoveTransfer.observationUnavailable")
    : null;
  return <div role="status" className="space-y-1 rounded-control border border-rule p-3 text-xs">
    <p>{transfer.mode === "rename" ? t("rootMoveTransfer.rename")
      : transfer.mode === "copy" ? t("rootMoveTransfer.copy") : t("rootMoveTransfer.unknown")}</p>
    {transfer.mode === "copy" && <>
      <p>{t("rootMoveTransfer.copyEstimate", {
        required: transfer.requiredBytes === null ? t("rootMoveTransfer.unavailable") : formatBytes(transfer.requiredBytes),
        available: transfer.availableBytes === null ? t("rootMoveTransfer.unavailable") : formatBytes(transfer.availableBytes),
      })}</p>
      <p className="text-ink-3">{t("rootMoveTransfer.noReservation")}</p>
    </>}
    {reason && <p className="text-warning">{reason}</p>}
    {!transfer.supported && <p className="text-warning">{t("rootMoveTransfer.blocked")}</p>}
  </div>;
}
