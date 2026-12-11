import { t } from "../i18n/messages.js";
import { formatDateTime } from "../lib/format.js";
import { indexerPausePhase, type IndexerPause } from "../lib/indexer-pause.js";
import { UiIcon } from "./UiIcon.js";

/**
 * FE071: one line under an indexer row that says it is paused after repeated errors, until when,
 * and that Mediarr retests it by itself. Renders nothing when there is no failure streak.
 */
export function IndexerPauseNote({ pause }: { pause: IndexerPause | null | undefined }) {
  const phase = indexerPausePhase(pause, new Date());
  if (!phase) return null;
  const when = (iso: string | null) => (iso ? formatDateTime(iso) : t("uxHealth.indexerPause.soon"));
  const text =
    phase.phase === "paused"
      ? t("uxHealth.indexerPause.paused", { streak: phase.streak, until: formatDateTime(phase.until) })
      : phase.phase === "retest-pending"
        ? t("uxHealth.indexerPause.pending", { streak: phase.streak, due: when(phase.dueAt) })
        : phase.phase === "retest-failed"
          ? t("uxHealth.indexerPause.failed", { at: formatDateTime(phase.at), due: when(phase.dueAt) })
          : t("uxHealth.indexerPause.passed", { at: formatDateTime(phase.at) });
  return (
    <p role="status" className="flex items-start gap-1 text-meta text-ink-2">
      <UiIcon name={phase.phase === "retest-passed" ? "check_circle" : "pause_circle"} className="text-ui" />
      <span>{text}</span>
    </p>
  );
}
