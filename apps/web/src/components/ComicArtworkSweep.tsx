import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../lib/api.js";
import {
  comicArtworkSweepActive,
  parseComicArtworkSweepReport,
  type ComicArtworkSweepJob,
} from "../lib/comic-artwork-sweep.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";

/**
 * OM063 — progress and report of the "Fetch covers" job. Only reads after the operator started
 * the job here, so opening the comics library never fires this request.
 */
export function ComicArtworkSweepStatus({ started }: { started: boolean }) {
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ["comics", "artwork-sweep"],
    queryFn: () => api<{ job: ComicArtworkSweepJob | null }>("/comics/artwork-sweep"),
    enabled: started,
    refetchInterval: (query) => (comicArtworkSweepActive(query.state.data?.job) ? 2000 : false),
  });
  const job = status.data?.job ?? null;
  const active = comicArtworkSweepActive(job);
  useEffect(() => {
    if (job && !active) void qc.invalidateQueries({ queryKey: ["comics", "series"] });
  }, [active, job, qc]);
  if (!started || !job) return null;
  const report = parseComicArtworkSweepReport(job.report);
  return (
    <div role="status" className="border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2">
      {active ? (
        job.progress
          ? t("comicArtwork.progress", { current: formatNumber(job.progress.current), total: formatNumber(job.progress.total) })
          : t("comicArtwork.queued")
      ) : job.status !== "succeeded" ? (
        t("comicArtwork.failed")
      ) : !report ? (
        t("comicArtwork.unknownReport")
      ) : report.skipped === "no-provider" ? (
        t("comicArtwork.noProvider", { count: report.considered })
      ) : (
        <>
          {t("comicArtwork.report", {
            considered: report.considered,
            covered: report.covered,
            noCover: report.noCover,
            failed: report.failed,
          })}
          {report.remaining > 0 ? ` ${t("comicArtwork.remaining", { count: report.remaining })}` : ""}
        </>
      )}
    </div>
  );
}
