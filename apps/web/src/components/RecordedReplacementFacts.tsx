import { activityItemSchema, videoReplacementBindingSchema, type ActivityItem, type VideoReplacementBinding } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { recordedUpgradeQuality } from "../lib/video-upgrade-history.js";

/** Capture-time basenames only. No asset URLs, current-file lookups or inferred recycle outcomes. */
export function RecordedReplacementFacts({ binding, compact = false }: { binding?: VideoReplacementBinding; compact?: boolean }) {
  const parsed = videoReplacementBindingSchema.safeParse(binding);
  if (!parsed.success || parsed.data.status === "unknown")
    return <p className="text-meta text-ink-3">{t("recordedReplacement.unknown")}</p>;
  const recorded = parsed.data;
  return <div className="min-w-0 space-y-1 break-words text-meta">
    <ul className="min-w-0 space-y-1">
      {recorded.oldFiles.map(file => <li key={file.assetId}>
        <span className="text-ink-3">{t("recordedReplacement.old")}: </span>
        <span className="break-all">{file.fileName}</span>
        <span> · {file.quality ? recordedUpgradeQuality(file.quality) : t("recordedReplacement.qualityUnknown")} · {t(file.disposition === "recycled" ? "recordedReplacement.recycled" : file.disposition === "retained" ? "recordedReplacement.retained" : "recordedReplacement.dispositionUnknown")}</span>
      </li>)}
    </ul>
    <p><span className="text-ink-3">{t("recordedReplacement.new")}: </span><span className="break-all">{recorded.newFile.fileName}</span> · {recorded.newFile.quality ? recordedUpgradeQuality(recorded.newFile.quality) : t("recordedReplacement.qualityUnknown")}</p>
    {!compact && <p className="text-ink-3">{t("recordedReplacement.recorded")}</p>}
  </div>;
}

/** A first import is not a replacement. Show unknown only on a recorded upgrade-origin row. */
export function ActivityReplacementFacts({ item }: { item: Pick<ActivityItem, "replacementHistory" | "origin" | "phase"> }) {
  const parsed = activityItemSchema.shape.replacementHistory.safeParse(item.replacementHistory);
  if (!parsed.success || !parsed.data || parsed.data.status === "unknown")
    return item.origin === "upgrade" && item.phase === "COMPLETED" ? <RecordedReplacementFacts /> : null;
  const entries = parsed.data.entries;
  const facts = <div className="min-w-0 space-y-2">{entries.map(entry => <RecordedReplacementFacts key={entry.historyId} binding={entry.binding} compact />)}</div>;
  return <div className="mt-1 min-w-0 text-meta">
    {entries.length === 1 && entries[0]!.binding.status === "recorded" && entries[0]!.binding.oldFiles.length === 1 ? facts :
      <details><summary className="cursor-pointer text-ink-3">{t("recordedReplacement.title")}</summary>{facts}</details>}
  </div>;
}
