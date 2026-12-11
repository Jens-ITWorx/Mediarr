import { t } from "../i18n/messages.js";
/** Current monitored, aired episode demand; raw file counts are not completeness. */
export interface SeriesDesiredState {
  monitored: boolean;
  desiredEpisodeCount: number;
  completeEpisodeCount: number;
  missingEpisodeCount: number;
  /** FE017: the series ended (server-side status or provider metadata); absent means unknown */
  ended?: boolean | undefined;
}

export function seriesDesiredState(series: SeriesDesiredState): {
  tone: "neutral" | "warning" | "success" | "info";
  label: string;
  /** a Material Symbols name drawn beside the label */
  icon?: string;
} {
  if (!series.monitored) return { tone: "neutral", label: t("homePage.unmonitored") };
  if (series.missingEpisodeCount > 0)
    return { tone: "warning", label: t("residual.value0_missing_9bfc19", { value0: series.missingEpisodeCount }) };
  // FE017: an ended series with every aired episode in place is finished, not merely current
  if (series.desiredEpisodeCount > 0 && series.ended === true)
    return { tone: "info", label: t("seriesState.finished"), icon: "task_alt" };
  if (series.desiredEpisodeCount > 0) return { tone: "success", get label() { return t("residual.current_demand_complete_b86f02"); } };
  return { tone: "neutral", get label() { return t("residual.no_aired_demand_3d6257"); } };
}
