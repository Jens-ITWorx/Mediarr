/**
 * VI055: chapters as segments of one horizontal bar. Each chapter runs from its start to its own
 * end, else to the next chapter's start, else to the end of the book. Positions are fractions of
 * the whole; a chapter whose length cannot be known (no end, no next chapter, no duration) is left
 * out instead of guessed, and nothing is drawn when no length is known at all.
 */
export interface TimelineChapter {
  title: string;
  startSeconds: number;
  endSeconds: number | null;
}

export interface TimelineSegment {
  index: number;
  title: string;
  startSeconds: number;
  seconds: number;
  /** 0..1 from the left edge */
  offset: number;
  /** 0..1 of the whole bar */
  width: number;
}

export function chapterSegments(
  chapters: readonly TimelineChapter[],
  durationSeconds: number | null | undefined
): TimelineSegment[] {
  const ordered = chapters
    .map((chapter, index) => ({ ...chapter, index }))
    .filter((chapter) => Number.isFinite(chapter.startSeconds) && chapter.startSeconds >= 0)
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const ends = ordered.map((chapter, position) => {
    if (chapter.endSeconds !== null && Number.isFinite(chapter.endSeconds) && chapter.endSeconds > chapter.startSeconds)
      return chapter.endSeconds;
    const next = ordered[position + 1];
    if (next && next.startSeconds > chapter.startSeconds) return next.startSeconds;
    if (durationSeconds && durationSeconds > chapter.startSeconds) return durationSeconds;
    return null;
  });
  const lastEnd = Math.max(0, ...ends.filter((end): end is number => end !== null));
  const total = Math.max(durationSeconds && durationSeconds > 0 ? durationSeconds : 0, lastEnd);
  if (total <= 0) return [];
  const segments: TimelineSegment[] = [];
  ordered.forEach((chapter, position) => {
    const end = ends[position];
    if (end === null || end === undefined) return;
    segments.push({
      index: chapter.index,
      title: chapter.title,
      startSeconds: chapter.startSeconds,
      seconds: end - chapter.startSeconds,
      offset: chapter.startSeconds / total,
      width: (end - chapter.startSeconds) / total,
    });
  });
  return segments;
}

/** "1:02:05" or "4:09": hours only when there are any. */
export function clockDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
