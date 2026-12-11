import { useMemo } from "react";
import { RHYTHM_WEEKS, uploadRhythm } from "../lib/creator-upload-rhythm.js";
import { t } from "../i18n/messages.js";

/** OM122: a small bar chart of uploads per week over the last three months, with its sum as text. */
export function UploadRhythmChart({ publishedAt }: { publishedAt: readonly (string | null | undefined)[] }) {
  const rhythm = useMemo(() => uploadRhythm(publishedAt, Date.now()), [publishedAt]);
  if (rhythm.dated === 0)
    return <span className="text-meta text-ink-3">{t("uploadRhythm.unknown")}</span>;
  const max = Math.max(1, ...rhythm.weeks);
  const barWidth = 6;
  const gap = 2;
  const height = 24;
  const summary = t("uploadRhythm.summary", { count: rhythm.total, weeks: RHYTHM_WEEKS });
  return (
    <span className="inline-flex items-end gap-2">
      <svg
        role="img"
        aria-label={t("uploadRhythm.label", { weeks: rhythm.weeks.join(", ") })}
        width={RHYTHM_WEEKS * (barWidth + gap)}
        height={height}
        viewBox={`0 0 ${RHYTHM_WEEKS * (barWidth + gap)} ${height}`}
        className="text-accent"
      >
        {rhythm.weeks.map((count, index) => {
          const h = count === 0 ? 1 : Math.max(3, Math.round((count / max) * height));
          return (
            <rect
              key={index}
              x={index * (barWidth + gap)}
              y={height - h}
              width={barWidth}
              height={h}
              rx={1}
              fill="currentColor"
              opacity={count === 0 ? 0.25 : 1}
            />
          );
        })}
      </svg>
      <span className="text-meta text-ink-2">{summary}</span>
    </span>
  );
}
