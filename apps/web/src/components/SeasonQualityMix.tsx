import { seasonQualityMix, type SeasonQualityFile } from "../lib/season-quality-mix.js";
import { qualityLabel } from "../lib/quality-label.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";

export function SeasonQualityMix({ episodes }: { episodes: readonly { identityId: string; files: readonly SeasonQualityFile[] }[] }) {
  const mix = seasonQualityMix(episodes);
  return <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-2" aria-label={t("seasonQuality.label")}>
    <span>{t("seasonQuality.label")}:</span>
    {mix.qualities.map(({ quality, episodes: count }) => <span key={quality}>{t("seasonQuality.count", { count: formatNumber(count), quality: qualityLabel(quality) ?? quality })}</span>)}
    {mix.unknownEpisodes > 0 && <span>{t("seasonQuality.unknown", { count: formatNumber(mix.unknownEpisodes) })}</span>}
    {mix.currentEpisodes === 0 && <span>{t("seasonQuality.empty")}</span>}
    {mix.mixed && <span className="rounded-control border border-rule px-1.5 py-0.5 font-medium">{t("seasonQuality.mixed")}</span>}
    {mix.qualities.reduce((sum, quality) => sum + quality.episodes, 0) + mix.unknownEpisodes > mix.currentEpisodes && <span>{t("seasonQuality.multiple")}</span>}
  </span>;
}
