import { t } from "../i18n/messages.js";
import { formatBytes } from "./format.js";

/** OM080: the three backfill choices and what the server estimated for each. */
export type BackfillChoice = "latest10" | "thisYear" | "all";
export const BACKFILL_CHOICES: readonly BackfillChoice[] = ["latest10", "thisYear", "all"];

export interface BackfillChoiceEstimate {
  episodes: number;
  knownBytes: number;
  unknownSize: number;
}
export interface PodcastBackfillEstimate {
  latest10: BackfillChoiceEstimate;
  thisYear: BackfillChoiceEstimate & { since: string };
  all: BackfillChoiceEstimate;
  alreadyDownloaded: number;
}

/** "8 episodes · about 80 MB (2 without a stated size)" — sizes are the feed's own claims. */
export function backfillEstimateLine(estimate: BackfillChoiceEstimate): string {
  if (estimate.episodes === 0) return t("podcastBackfill.nothingToFetch");
  const parts = [t(estimate.episodes === 1 ? "podcastBackfill.episodesOne" : "podcastBackfill.episodes", { count: estimate.episodes })];
  if (estimate.knownBytes > 0) parts.push(t("podcastBackfill.about", { size: formatBytes(estimate.knownBytes) }));
  if (estimate.unknownSize > 0)
    parts.push(
      estimate.unknownSize === estimate.episodes
        ? t("podcastBackfill.sizeUnknown")
        : t("podcastBackfill.someSizeUnknown", { count: estimate.unknownSize })
    );
  return parts.join(" · ");
}

/** The request body for a choice; "all" sends nothing, the server's long-standing default. */
export function backfillRequestBody(choice: BackfillChoice, estimate: PodcastBackfillEstimate | undefined): Record<string, unknown> {
  if (choice === "latest10") return { newest: 10 };
  if (choice === "thisYear") return { since: estimate?.thisYear.since ?? `${new Date().getUTCFullYear()}-01-01` };
  return {};
}
