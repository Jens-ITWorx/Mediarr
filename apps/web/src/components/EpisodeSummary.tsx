import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";

/**
 * FS093 — which episode this is, above the technical file details: the provider's summary and the
 * runtime, fetched only when the episode is opened. Says so honestly when none is known yet.
 */
export function EpisodeSummary({ episodeId }: { episodeId: string }) {
  const summary = useQuery({
    queryKey: ["episode-summary", episodeId],
    queryFn: ({ signal }) =>
      api<{ overview: string | null; runtimeMinutes: number | null }>(
        `/episodes/${encodeURIComponent(episodeId)}/summary`,
        { signal }
      ),
    staleTime: 10 * 60_000,
  });
  if (summary.isPending) return <p className="mb-3 text-meta text-ink-3">{t("episodeSummary.loading")}</p>;
  if (summary.isError) return <p className="mb-3 text-meta text-ink-3">{t("episodeSummary.unavailable")}</p>;
  const { overview, runtimeMinutes } = summary.data;
  return (
    <div className="mb-4 max-w-prose space-y-1 text-meta">
      {runtimeMinutes != null && (
        <p className="text-ink-3">{t("episodeSummary.runtime", { minutes: runtimeMinutes })}</p>
      )}
      <p className={overview ? "text-ink-2" : "text-ink-3"}>{overview ?? t("episodeSummary.none")}</p>
    </div>
  );
}
