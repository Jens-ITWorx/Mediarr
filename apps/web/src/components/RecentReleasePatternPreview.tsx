import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DownloadListResponse } from "@mediarr/contracts/list-responses";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { recentReleaseMatches, recentReleaseNames } from "../lib/recent-release-preview.js";
import { specPatterns } from "../lib/regex-preview.js";
import { Button } from "./ui/index.js";

/**
 * VI071: "Try on my recent releases" loads the five newest release names from this library's own
 * download history once; from then on every title pattern is marked in them while you type. Loaded
 * only on request, so opening a format costs no extra read.
 */
export function RecentReleasePatternPreview({ spec }: { spec: unknown }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const [wanted, setWanted] = useState(false);
  const hasTitlePatterns = specPatterns(spec).some((entry) => entry.type === "title");
  const history = useQuery({
    // under "downloads", so privacy purges drop it with the other download lists
    queryKey: ["downloads", "recent-release-names", ...(scope ?? [])],
    enabled: wanted && scope !== null,
    staleTime: 60_000,
    queryFn: ({ signal }) => api<DownloadListResponse>("/downloads?state=history&limit=20", { signal }),
  });
  if (!hasTitlePatterns || !scope) return null;
  if (!wanted)
    return (
      <div className="mt-2">
        <Button variant="ghost" onClick={() => setWanted(true)}>
          {t("vima.recentReleases.try")}
        </Button>
      </div>
    );
  if (history.isPending)
    return (
      <p role="status" className="mt-2 text-meta text-ink-3">
        {t("common.loading")}
      </p>
    );
  if (history.isError)
    return (
      <p role="alert" className="mt-2 text-meta text-danger">
        {t("vima.recentReleases.error")}{" "}
        <Button variant="ghost" onClick={() => void history.refetch()}>
          {t("common.retry")}
        </Button>
      </p>
    );
  const names = recentReleaseNames(history.data.downloads);
  if (!names.length)
    return <p className="mt-2 text-meta text-ink-3">{t("vima.recentReleases.none")}</p>;
  const matches = recentReleaseMatches(spec, names);
  return (
    <section className="mt-2" aria-label={t("vima.recentReleases.heading")}>
      <p className="text-meta font-medium text-ink-2">
        {t("vima.recentReleases.summary", { hits: matches.filter((m) => m.matched).length, total: matches.length })}
      </p>
      <ul className="mt-1 grid gap-1 text-meta">
        {matches.map((match) => (
          <li key={match.name} className="flex flex-wrap items-baseline gap-2">
            <span className="min-w-0 flex-1 break-all">
              {match.segments.map((segment, part) =>
                segment.match ? (
                  <mark key={part} className="bg-transparent text-ink underline decoration-info decoration-2 underline-offset-2">
                    {segment.text}
                  </mark>
                ) : (
                  <span key={part} className="text-ink-3">
                    {segment.text}
                  </span>
                )
              )}
            </span>
            <span className={match.matched ? "text-success" : "text-ink-3"}>
              {match.matched ? t("policyExperience.patternHits") : t("policyExperience.patternMisses")}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-meta text-ink-3">{t("vima.recentReleases.note")}</p>
    </section>
  );
}
