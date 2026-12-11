/**
 * OM045 — a chapter list that hides a broken audiobook: numbered chapters that skip a number,
 * silent stretches between chapters, a missing tail after the last chapter, and titles that occur
 * twice. Any finding marks the audiobook as incomplete with the reasons, before someone finds out
 * halfway through listening. Tolerances keep rounding and short credits quiet.
 */
export const CHAPTER_GAP_SECONDS = 30;
export const CHAPTER_TAIL_SECONDS = 120;

export type ChapterProblem =
  | { kind: "numberGap"; after: number; missing: number }
  | { kind: "timeGap"; index: number; seconds: number }
  | { kind: "tail"; seconds: number }
  | { kind: "duplicateTitle"; title: string; count: number };

interface ChapterLike {
  title: string;
  startSeconds: number;
  endSeconds: number | null;
}

const NUMBERED = /^(?:chapter|hoofdstuk|kapitel|chapitre|part|deel|track)?\s*0*(\d{1,4})\b/i;

export function chapterProblems(
  chapters: readonly ChapterLike[],
  durationSeconds: number | null | undefined
): ChapterProblem[] {
  const problems: ChapterProblem[] = [];
  const ordered = [...chapters].sort((a, b) => a.startSeconds - b.startSeconds);

  const numbers = ordered
    .map((chapter) => NUMBERED.exec(chapter.title.trim())?.[1])
    .map((n) => (n === undefined ? null : Number(n)));
  // only a list that is numbered throughout says anything about missing numbers
  if (ordered.length >= 3 && numbers.every((n) => n !== null)) {
    for (let i = 1; i < numbers.length; i++) {
      const prev = numbers[i - 1]!;
      const cur = numbers[i]!;
      if (cur > prev + 1) problems.push({ kind: "numberGap", after: prev, missing: cur - prev - 1 });
    }
  }

  for (let i = 1; i < ordered.length; i++) {
    const end = ordered[i - 1]!.endSeconds;
    if (end === null) continue;
    const gap = ordered[i]!.startSeconds - end;
    if (gap > CHAPTER_GAP_SECONDS) problems.push({ kind: "timeGap", index: i, seconds: Math.round(gap) });
  }

  const last = ordered.at(-1);
  if (last && last.endSeconds !== null && durationSeconds != null && durationSeconds > 0) {
    const tail = durationSeconds - last.endSeconds;
    if (tail > CHAPTER_TAIL_SECONDS) problems.push({ kind: "tail", seconds: Math.round(tail) });
  }

  const counts = new Map<string, { title: string; count: number }>();
  for (const chapter of ordered) {
    const key = chapter.title.trim().toLowerCase();
    if (!key) continue;
    const entry = counts.get(key) ?? { title: chapter.title.trim(), count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  for (const entry of counts.values())
    if (entry.count > 1) problems.push({ kind: "duplicateTitle", title: entry.title, count: entry.count });

  return problems;
}
