import { applicationReason } from "../i18n/application-message.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MusicRenditionSlotReview } from "@mediarr/contracts";
import { api, ApiRequestError } from "../lib/api.js";
import {
  describeSlotGoal,
  describeTechnical,
  musicRenditionSlotPath,
  parseMusicRenditionSlot,
  qualityLabels,
  replaceableTracks,
  replaceBody,
  upgradeTracks,
} from "../lib/music-rendition-slot.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t, t as tr } from "../i18n/messages.js";

type Purpose = "replace" | "upgrade";
type Outcome = { status: string; reason?: string | null; filesRecycled?: number };

const statusTone: Record<MusicRenditionSlotReview["slotStatus"], string> = {
  meets: "text-ink-2",
  upgrade_wanted: "text-warning",
  unknown: "text-ink-3",
  empty: "text-ink-3",
};
const statusText: Record<MusicRenditionSlotReview["slotStatus"], string> = {
  get meets() { return tr("musicRenditionSlot.everyAnalyzedTrackMeetsThe"); },
  get upgrade_wanted() { return tr("musicRenditionSlot.upgradeWanted"); },
  get unknown() { return tr("musicRenditionSlot.qualityPartlyUnknown"); },
  get empty() { return tr("musicRenditionSlot.noRegisteredTracks"); },
};

/**
 * Ledger #279 — one rendition slot on the album page: its quality goal, the per-track verdict from
 * recorded audio analysis, and the reviewed replacement of exact files. Confirmed files go to the
 * recycle bin through the deletion journal and the tracks become wanted for this slot, so the
 * desired acquisition fetches the better copy. Nothing is overwritten in place.
 */
export function MusicRenditionSlot({
  albumId,
  representationId,
}: {
  albumId: string;
  representationId: string;
}) {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState<Purpose | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["music-rendition-slot", albumId, representationId],
    queryFn: async ({ signal }) =>
      parseMusicRenditionSlot(
        await api<unknown>(musicRenditionSlotPath(albumId, representationId), { signal }),
        albumId,
        representationId
      ),
    retry: false,
    staleTime: 0,
  });
  const review = query.isSuccess && query.fetchStatus === "idle" ? query.data : null;
  const replace = useMutation({
    mutationFn: (purpose: Purpose) => {
      if (!review) throw new Error(tr("musicRenditionSlot.refreshTheSlotFirst"));
      const ids = purpose === "upgrade" ? upgradeTracks(review).map((t) => t.trackId) : [...selected];
      return api<Outcome>(`${musicRenditionSlotPath(albumId, representationId)}/replace`, {
        method: "POST",
        body: JSON.stringify(replaceBody(review, ids, purpose)),
      });
    },
    onSettled: async (data) => {
      setConfirming(null);
      setSelected(new Set());
      if (data?.status === "removed")
        setNotice(
          t("residual.value0_file_s_are_in_the_recycle_bin_and_those_track_3ffd96", { value0: data.filesRecycled ?? 0 })
        );
      else if (data?.status === "plan_only")
        setNotice(applicationReason(data) ?? t("trackFileReplace.safeModeIsOnThe"));
      else if (data) setNotice(applicationReason(data) ?? t("trackFileReplace.theReplacementNeedsReview"));
      // a stale review is never retried as is
      await Promise.allSettled(
        [
          "music-rendition-slot",
          "music-rendition-files",
          "music-representation-readiness",
          "wanted",
          "album",
          "activity",
        ].map((key) => qc.invalidateQueries({ queryKey: [key] }))
      );
    },
  });
  if (query.isError)
    return (
      <div role="alert" className="mb-3 border-l-2 border-danger pl-3 text-meta">
        <p className="font-medium text-ink">{tr("musicRenditionSlot.slotQualityUnknown")}</p>
        <p>
          {query.error instanceof ApiRequestError && query.error.status === 401
            ? tr("musicRenditionSlot.yourSessionExpired")
            : tr("musicRenditionSlot.theSlotSTrackEvidence")}
        </p>
      </div>
    );
  if (!review) return <p className="mb-3 text-meta">{tr("musicRenditionSlot.checkingSlotQuality")}</p>;
  const selectable = replaceableTracks(review);
  const upgrades = upgradeTracks(review);
  const busy = replace.isPending || query.isFetching;
  const toggle = (trackId: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  const count = confirming === "upgrade" ? upgrades.length : selected.size;
  return (
    <section aria-label={tr("musicRenditionSlot.slotQualityAndTrackFiles")} className="mb-3 border-b border-rule pb-3 text-meta">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className={`font-medium ${statusTone[review.slotStatus]}`}>{statusText[review.slotStatus]}</p>
        <p className="text-ink-3">{tr("musicRenditionSlot.goal", { describeSlotGoal: describeSlotGoal(review) })}</p>
      </div>
      <p className="mt-1 text-ink-3">
        {tr("musicRenditionSlot.registeredMeetBelowGoalUnanalyzed", { registered: review.summary.registered, tracks: review.summary.tracks, meets: review.summary.meets, upgradeWanted: review.summary.upgradeWanted, unknown: review.summary.unknown, value: review.summary.offTarget ? t("residual.value0_off_target_5ac522", { value0: review.summary.offTarget }) : "" })}
      </p>
      {!review.access.canManage && review.access.reason && (
        <p className="mt-1 text-ink-3">{review.access.reason}</p>
      )}
      <ul className="mt-2 divide-y divide-rule">
        {review.tracks
          .filter((track) => track.file)
          .map((track) => {
            const technical = describeTechnical(track);
            const canSelect = review.access.canManage && !!track.file?.revision;
            return (
              <li key={track.trackId} className="flex min-w-0 items-start gap-2 py-1.5">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-label={tr("musicRenditionSlot.selectForReplacement", { title: track.title ?? track.file?.fileName ?? t("residual.track_2bb8bf") })}
                  disabled={!canSelect || busy}
                  checked={selected.has(track.trackId)}
                  onChange={() => toggle(track.trackId)}
                />
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <p className="text-ink">
                    <span className="text-ink-3">
                      {track.disc}.{track.number}
                    </span>{" "}
                    {track.title ?? tr("musicRenditionSlot.unknownTitle")}
                  </p>
                  <p className="text-ink-3">
                    {track.quality ? qualityLabels[track.quality.status] : tr("musicRenditionSlot.recordedMissing")}
                    {technical ? ` · ${technical}` : ""}
                  </p>
                  {track.quality?.reasons.map((reason) => (
                    <p key={reason} className="text-ink-2">
                      {reason}
                    </p>
                  ))}
                  {track.file?.blocked && <p className="text-ink-3">{track.file.blocked}</p>}
                </div>
              </li>
            );
          })}
      </ul>
      {confirming ? (
        <div className="mt-2 rounded-control border border-rule p-2">
          <p className="text-ink">{tr("musicRenditionSlot.moveTrackFileSOf", { count })}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button variant="danger" disabled={replace.isPending} onClick={() => replace.mutate(confirming)}>
              {replace.isPending ? tr("musicRenditionSlot.recycling") : tr("musicRenditionSlot.recycleAndMarkWanted")}
            </Button>
            <Button disabled={replace.isPending} onClick={() => setConfirming(null)}>{tr("musicRenditionSlot.cancel")}</Button>
          </div>
        </div>
      ) : (
        review.access.canManage &&
        selectable.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={busy || upgrades.length === 0}
              onClick={() => {
                setNotice(null);
                setConfirming("upgrade");
              }}
            >
              <UiIcon name="upgrade" />{tr("musicRenditionSlot.upgradeBelowGoal", { length: upgrades.length })}</Button>
            <Button
              variant="secondary"
              disabled={busy || selected.size === 0}
              onClick={() => {
                setNotice(null);
                setConfirming("replace");
              }}
            >
              <UiIcon name="swap_horiz" />{tr("musicRenditionSlot.replaceSelected", { size: selected.size })}</Button>
          </div>
        )
      )}
      {(notice || replace.isError) && (
        <p role="status" className="mt-2 text-ink-2">
          {replace.isError ? tr("musicRenditionSlot.refreshTheSlotAndReview", { message: replace.error.message }) : notice}
        </p>
      )}
    </section>
  );
}
