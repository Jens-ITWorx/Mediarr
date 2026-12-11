import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";

/** VI023: a season premiere or finale carries a small label with its own icon. */
export function MilestoneMark({ milestone, compact = false }: { milestone?: "premiere" | "finale" | undefined; compact?: boolean }) {
  if (!milestone) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 text-label font-medium uppercase tracking-label text-accent">
      <UiIcon name={milestone === "premiere" ? "play_circle" : "flag"} className="text-meta" />
      <span className={compact ? "sr-only" : ""}>{t(`calendar.milestone.${milestone}`)}</span>
    </span>
  );
}
