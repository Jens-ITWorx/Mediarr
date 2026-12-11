import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { runWantedBulkSearch, type WantedBulkResult } from "../lib/wanted-bulk-search.js";
import { Button } from "./ui/index.js";

/**
 * FS078 — "Search missing (3)" in a season header: one automatic search per missing, followed,
 * aired episode (no grab on its way), instead of grabbing a whole season pack for two episodes.
 * Each search goes through the normal acquisition route, so Observe and every policy still apply.
 */
export function SeasonMissingSearch({
  seriesId,
  seasonNumber,
  episodes,
  disabled,
}: {
  seriesId: string;
  seasonNumber: number;
  episodes: readonly { identityId: string; episodeNumber: number }[];
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const [progress, setProgress] = useState<WantedBulkResult | null>(null);
  const search = useMutation({
    mutationKey: ["automatic-acquisition", "season-missing", seriesId, seasonNumber],
    mutationFn: () =>
      runWantedBulkSearch(
        episodes.map((episode) => ({
          resourceRef: `episode:${episode.identityId}`,
          title: `S${String(seasonNumber).padStart(2, "0")}E${String(episode.episodeNumber).padStart(2, "0")}`,
        })),
        (target) => api<unknown>("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef: target.resourceRef }) }),
        () => true,
        setProgress
      ),
    onSuccess: setProgress,
    onSettled: () => void qc.invalidateQueries({ queryKey: ["series", seriesId] }),
  });
  if (episodes.length === 0 && !progress) return null;
  const result = progress;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {episodes.length > 0 && (
        <Button
          variant="secondary"
          className="text-meta"
          aria-label={t("seasonMissing.searchFor", { season: seasonNumber, count: episodes.length })}
          disabled={disabled || search.isPending}
          onClick={() => search.mutate()}
        >
          {t("seasonMissing.search", { count: episodes.length })}
        </Button>
      )}
      {result && (
        <span role="status" className="text-meta text-ink-3">
          {search.isPending
            ? t("seasonMissing.progress", { done: result.completed, total: result.requested })
            : t("seasonMissing.result", { grabbed: result.grabbed, total: result.requested, failed: result.failed })}
        </span>
      )}
    </span>
  );
}
