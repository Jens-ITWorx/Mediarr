import type { VideoUpgradeHistoryEntry } from "@mediarr/contracts";
import { formatDateTime } from "../lib/format.js";
import { recordedUpgradeQuality, recordedUpgradeScore } from "../lib/video-upgrade-history.js";
import { t } from "../i18n/messages.js";
import { StateChip } from "./ui/index.js";
import { RecordedReplacementFacts } from "./RecordedReplacementFacts.js";
/** Recorded import/admission facts only, separate from present files/current profile configuration. */
export function RecordedUpgradeFacts({ entry }: { entry: VideoUpgradeHistoryEntry }) {
  return <div className="min-w-0 space-y-2 break-words text-meta">
    <div className="flex flex-wrap items-center gap-2"><StateChip tone={entry.outcome === "upgraded" ? "success" : entry.outcome === "old_retained" ? "neutral" : "warning"}>{t(`recordedUpgrade.outcome.${entry.outcome}`)}</StateChip><time dateTime={entry.recordedAt} className="text-ink-3">{formatDateTime(entry.recordedAt)}</time></div>
    {entry.episode && <p>{t("recordedUpgrade.episode", { season: String(entry.episode.seasonNumber).padStart(2, "0"), episode: String(entry.episode.episodeNumber).padStart(2, "0"), title: entry.episode.title ?? "" })}</p>}
    <p>{t("recordedUpgrade.slot", { slot: entry.slot })}</p>
    <dl className="grid min-w-0 gap-2 sm:grid-cols-2">
      <div><dt className="text-ink-3">{t("recordedUpgrade.beforeQuality")}</dt><dd>{recordedUpgradeQuality(entry.before.quality)}</dd></div>
      <div><dt className="text-ink-3">{t("recordedUpgrade.afterQuality")}</dt><dd>{recordedUpgradeQuality(entry.after.quality)}</dd></div>
      <div><dt className="text-ink-3">{t("recordedUpgrade.beforeScore")}</dt><dd>{recordedUpgradeScore(entry.before.formatScore)}</dd></div>
      <div><dt className="text-ink-3">{t("recordedUpgrade.afterScore")}</dt><dd>{recordedUpgradeScore(entry.after.formatScore)}</dd></div>
    </dl>
    <p>{t(`recordedUpgrade.reason.${entry.reason}`)}</p>
    <RecordedReplacementFacts {...(entry.replacement ? { binding: entry.replacement } : {})} />
    <p className="text-ink-3">{t("recordedUpgrade.recordedFacts")}</p>
    {entry.editionId && <details className="min-w-0 text-ink-3"><summary className="cursor-pointer">{t("recordedUpgrade.editionScope")}</summary><p className="break-all">{entry.editionId}</p></details>}
  </div>;
}
