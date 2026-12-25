import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";

/** The movie's own follow switch, like the series one (PATCH /movies/:id, admin, not in Observe). */
export function MovieFollowSwitch({ movieId, monitored }: { movieId: string; monitored: boolean }) {
  const qc = useQueryClient();
  const session = useSession();
  const mode = useObserveMode();
  const disabled = session.data?.user.role !== "admin" || !mode.isSuccess || mode.data.observe;
  const follow = useMutation({
    mutationFn: (next: boolean) =>
      api(`/movies/${encodeURIComponent(movieId)}`, { method: "PATCH", body: JSON.stringify({ monitored: next }) }),
    onSuccess: () => invalidateVideoMonitoring(qc, "movie", movieId),
  });
  return (
    <>
      <button
        type="button"
        role="switch"
        aria-checked={monitored}
        disabled={disabled || follow.isPending}
        onClick={() => follow.mutate(!monitored)}
        className="inline-flex min-h-11 items-center gap-2 rounded-control border border-rule px-3 py-1.5 text-meta text-ink-2 hover:bg-interactive md:min-h-8"
      >
        {/* AU-E07: a switch names what it controls; its state shows as the track */}
        <span aria-hidden="true" className={`relative inline-block h-4 w-7 rounded-full transition-colors ${monitored ? "bg-accent" : "bg-rule-strong"}`}>
          <span className={`absolute top-0.5 size-3 rounded-full bg-on-accent transition-[left] motion-reduce:transition-none ${monitored ? "left-3.5" : "left-0.5"}`} />
        </span>
        {t("movieFollowSwitch.label")}
      </button>
      {follow.isError && (
        <span role="alert" className="text-meta text-danger">
          {follow.error instanceof Error ? follow.error.message : t("movieFollowSwitch.failed")}
        </span>
      )}
    </>
  );
}
