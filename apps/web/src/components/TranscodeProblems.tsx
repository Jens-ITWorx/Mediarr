import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { readTranscodeProblems, transcodeAdvice, transcodeCauseLabel } from "../lib/transcode-problems.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

/**
 * FE051: files the media servers reported transcoding on two or more evenings, with the cause the
 * server named and a link to the title, where a compatible version can be searched. Loads only
 * when asked; the evidence comes from reading the live sessions above.
 */
export function TranscodeProblems() {
  const headingId = useId();
  const query = useQuery({
    queryKey: ["integrations", "transcode-problems"],
    queryFn: async ({ signal }) => readTranscodeProblems(await api<unknown>("/integrations/transcode-problems", { signal })),
    enabled: false,
    retry: false,
  });
  const data = query.data;
  return (
    <section aria-labelledby={headingId} className="grid gap-2 border-t border-rule pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 id={headingId} className="text-ui font-semibold">{t("transcodeProblems.title")}</h4>
        <Button onClick={() => void query.refetch()} disabled={query.isFetching}>
          {query.isFetching ? t("transcodeProblems.loading") : data ? t("transcodeProblems.refresh") : t("transcodeProblems.load")}
        </Button>
      </div>
      <p className="text-meta text-ink-3">{t("transcodeProblems.hint")}</p>
      {query.isError && (
        <p role="alert" className="text-meta text-danger">
          {query.error instanceof Error ? query.error.message : t("transcodeProblems.failed")}
        </p>
      )}
      {data && data.problems.length === 0 && (
        <p role="status" className="text-meta text-ink-3">
          {data.observations === 0 ? t("transcodeProblems.noEvidence") : t("transcodeProblems.none", { days: data.windowDays })}
        </p>
      )}
      {data && data.problems.length > 0 && (
        <ul className="grid gap-2" aria-label={t("transcodeProblems.title")}>
          {data.problems.map((problem) => (
            <li key={problem.key} className="grid gap-1 rounded-control border border-rule px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-ink">{problem.title ?? t("transcodeProblems.untitled")}</span>
                <StateChip tone="warning">{t("transcodeProblems.times", { count: problem.times })}</StateChip>
                {problem.causes.map((entry) => (
                  <StateChip key={entry.cause} tone="neutral">{t(transcodeCauseLabel(entry.cause))}</StateChip>
                ))}
              </div>
              <p className="text-meta text-ink-3">
                {t("transcodeProblems.lastSeen", { at: formatDateTime(problem.lastSeen) })}
                {problem.videoFrom || problem.audioFrom
                  ? ` · ${t("transcodeProblems.source", { video: problem.videoFrom ?? "?", audio: problem.audioFrom ?? "?" })}`
                  : ""}
              </p>
              <p className="text-meta text-ink-2">{t(transcodeAdvice(problem))}</p>
              {problem.owner ? (
                problem.owner.kind === "movie" ? (
                  <Link to="/movie/$id" params={{ id: problem.owner.id }} className="text-meta text-accent underline">
                    {t("transcodeProblems.openTitle")}
                  </Link>
                ) : (
                  <Link to="/series/$id" params={{ id: problem.owner.id }} className="text-meta text-accent underline">
                    {t("transcodeProblems.openTitle")}
                  </Link>
                )
              ) : (
                <p className="text-meta text-ink-3">{t("transcodeProblems.noOwner")}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
