import { t } from "../i18n/messages.js";
import { chapterSegments, clockDuration, type TimelineChapter } from "../lib/chapter-timeline.js";
import { Tooltip } from "./ui/Tooltip.js";

/**
 * VI055: an audiobook's chapters as one horizontal bar with a boundary at each chapter's position;
 * pointing at or tapping a segment shows its number, title and length. The chapter list below stays
 * the full, keyboard-reachable record; this bar is the overview, so it reads as one image.
 */
export function ChapterTimeline({
  chapters,
  durationSeconds,
}: {
  chapters: readonly TimelineChapter[];
  durationSeconds: number | null | undefined;
}) {
  const segments = chapterSegments(chapters, durationSeconds);
  if (segments.length < 2) return null;
  const total = Math.max(durationSeconds ?? 0, ...segments.map((s) => s.startSeconds + s.seconds));
  return (
    <figure className="mb-3">
      <div
        role="img"
        aria-label={t("vima.chapters.timelineLabel", { count: segments.length, total: clockDuration(total) })}
        className="relative h-3 overflow-hidden rounded-full bg-interactive"
      >
        {segments.map((segment, position) => (
          <Tooltip
            key={`${segment.index}-${segment.startSeconds}`}
            content={t("vima.chapters.segment", {
              number: segment.index + 1,
              name: segment.title,
              length: clockDuration(segment.seconds),
            })}
          >
            <span
              aria-hidden="true"
              className={`absolute inset-y-0 border-l border-canvas transition-colors hover:bg-info ${position % 2 ? "bg-ink-3/30" : "bg-ink-3/55"}`}
              style={{ left: `${segment.offset * 100}%`, width: `${segment.width * 100}%` }}
            />
          </Tooltip>
        ))}
      </div>
      <figcaption className="mt-1 flex justify-between text-meta tabular-nums text-ink-3">
        <span>0:00</span>
        <span>{clockDuration(total)}</span>
      </figcaption>
    </figure>
  );
}
