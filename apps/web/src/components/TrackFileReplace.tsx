import { applicationReason } from "../i18n/application-message.js";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

/**
 * Reviewed track replacement (master TODO 279): the operator confirms exactly this file (its
 * revision), it goes to the recycle bin through the deletion journal, and the track is wanted
 * again so the normal acquisition fetches a better copy. Nothing is deleted outright.
 */
export function TrackFileReplace({
  endpoint,
  revision,
  fileName,
  disabled,
  onBusy,
  onDone,
}: {
  endpoint: string;
  revision: string;
  fileName: string;
  disabled: boolean;
  onBusy?: (busy: boolean) => void;
  /** the outcome message; the file leaves this list on success, so the parent shows it */
  onDone?: (message: string) => void;
}) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const replace = useMutation({
    mutationFn: () =>
      api<{ status: string; reason?: string | null }>(endpoint, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: revision }),
      }),
    onMutate: () => onBusy?.(true),
    onSettled: async (data) => {
      onBusy?.(false);
      setConfirming(false);
      if (data?.status === "removed") {
        onDone?.(
          t("residual.value0_is_in_the_recycle_bin_and_the_track_is_wanted_bb9f5b", { value0: fileName })
        );
      }
      // the list refreshes either way, so a stale review is never retried as is
      await Promise.allSettled(
        [
          "music-track-files",
          "music-track-mappings",
          "wanted",
          "album",
          "artist",
          "activity",
          "media-history",
        ].map((key) => qc.invalidateQueries({ queryKey: [key] }))
      );
    },
  });
  const outcome = replace.data;
  if (!confirming)
    return (
      <div className="min-w-0">
        <Button variant="secondary" disabled={disabled} onClick={() => setConfirming(true)}>
          <UiIcon name="swap_horiz" />{t("trackFileReplace.replaceFile")}</Button>
        {outcome && outcome.status !== "removed" && (
          <p role="alert" className="mt-1 text-xs text-danger">
            {outcome.status === "plan_only"
              ? (applicationReason(outcome) ?? t("trackFileReplace.safeModeIsOnThe"))
              : (applicationReason(outcome) ?? t("trackFileReplace.theReplacementNeedsReview"))}
          </p>
        )}
        {replace.isError && (
          <p role="alert" className="mt-1 text-xs text-danger">
            {t("trackFileReplace.refreshTheFileListAnd", { message: replace.error.message })}</p>
        )}
      </div>
    );
  return (
    <div className="min-w-0 rounded-control border border-rule p-2 text-xs">
      <p className="text-ink">{t("trackFileReplace.move")}<span className="">{fileName}</span>{t("trackFileReplace.toTheRecycleBinAnd")}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="danger" disabled={replace.isPending} onClick={() => replace.mutate()}>
          {replace.isPending ? t("trackFileReplace.replacing") : t("trackFileReplace.recycleAndMarkWanted")}
        </Button>
        <Button disabled={replace.isPending} onClick={() => setConfirming(false)}>{t("trackFileReplace.cancel")}</Button>
      </div>
      {replace.isError && (
        <p role="alert" className="mt-1 text-danger">
          {replace.error.message}
        </p>
      )}
    </div>
  );
}
