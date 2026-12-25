import { t } from "../i18n/messages.js";

export interface TitleRefreshResult {
  metadata: "queued" | "reused" | "skipped" | "failed";
  episodes: "queued" | "reused" | "skipped" | "failed";
  filesQueued: number;
}

/** What "Refresh & scan" started, in one sentence per part. */
export function titleRefreshSummary(kind: "movie" | "series", result: TitleRefreshResult): string[] {
  const lines: string[] = [];
  lines.push(
    result.metadata === "failed" ? t("titleRefresh.metadataFailed") : t("titleRefresh.metadataQueued")
  );
  if (kind === "series" && (result.episodes === "queued" || result.episodes === "reused"))
    lines.push(t("titleRefresh.episodesQueued"));
  lines.push(
    result.filesQueued === 1
      ? t("titleRefresh.fileQueued")
      : result.filesQueued > 0
        ? t("titleRefresh.filesQueued", { count: result.filesQueued })
        : t("titleRefresh.noFiles")
  );
  return lines;
}
