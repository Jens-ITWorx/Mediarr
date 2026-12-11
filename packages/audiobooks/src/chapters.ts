import type { AudiobookChapterSource } from "@mediarr/database";

/**
 * Chapters are structured media metadata, not embedded strings. They may come from the file
 * (embedded), a metadata provider, or a manual correction. A manual correction LOCKS the chapter
 * set — provider/embedded evidence can never silently overwrite it. All merges are validated
 * (monotonic, non-overlapping, within the timeline) and carry provenance.
 */

export interface ChapterInput {
  idx: number;
  title: string;
  startSeconds: number;
  endSeconds?: number | null;
}

export interface ChapterRecord extends ChapterInput {
  endSeconds: number | null;
  source: AudiobookChapterSource;
  locked: boolean;
  provenance: string | null;
}

export interface ChapterIssue {
  idx: number;
  problem: "negative-start" | "out-of-order" | "start-after-end" | "overlap" | "beyond-timeline" | "empty-title";
  detail: string;
}

/** Structural validation. Flags problems — never mutates (the constitution: evidence, not silent fixes). */
export function validateChapters(chapters: ChapterInput[], totalDurationSeconds?: number | null): ChapterIssue[] {
  const issues: ChapterIssue[] = [];
  const sorted = [...chapters].sort((a, b) => a.idx - b.idx);
  let prevStart = -Infinity;
  let prevEnd: number | null = null;
  for (const ch of sorted) {
    if (ch.startSeconds < 0) issues.push({ idx: ch.idx, problem: "negative-start", detail: `${ch.startSeconds}s` });
    if (ch.startSeconds < prevStart) issues.push({ idx: ch.idx, problem: "out-of-order", detail: `${ch.startSeconds}s < previous ${prevStart}s` });
    if (ch.endSeconds != null && ch.endSeconds <= ch.startSeconds) issues.push({ idx: ch.idx, problem: "start-after-end", detail: `${ch.startSeconds}s ≥ ${ch.endSeconds}s` });
    if (prevEnd != null && ch.startSeconds + 0.001 < prevEnd) issues.push({ idx: ch.idx, problem: "overlap", detail: `${ch.startSeconds}s < previous end ${prevEnd}s` });
    if (totalDurationSeconds != null && ch.startSeconds > totalDurationSeconds + 1) issues.push({ idx: ch.idx, problem: "beyond-timeline", detail: `${ch.startSeconds}s > ${totalDurationSeconds}s` });
    if (totalDurationSeconds != null && ch.endSeconds != null && ch.endSeconds > totalDurationSeconds + 1) issues.push({ idx: ch.idx, problem: "beyond-timeline", detail: `end ${ch.endSeconds}s > ${totalDurationSeconds}s` });
    if (!ch.title.trim()) issues.push({ idx: ch.idx, problem: "empty-title", detail: "blank chapter title" });
    prevStart = ch.startSeconds;
    prevEnd = ch.endSeconds ?? prevEnd;
  }
  return issues;
}

export interface MergeResult {
  result: ChapterRecord[];
  applied: boolean;
  reason: string;
  skippedLocked: number;
}

/**
 * Applies incoming chapter evidence to the current set. Manual input replaces and LOCKS the set.
 * Provider/embedded evidence is refused when the current set is manually locked (so a background
 * chapter lookup can never clobber a manual correction), and otherwise replaces the unlocked set.
 */
export function applyChapterEvidence(
  current: ChapterRecord[],
  incoming: ChapterInput[],
  source: AudiobookChapterSource,
  opts: { provenance?: string } = {}
): MergeResult {
  const provenance = opts.provenance ?? null;
  if (source === "manual") {
    return { result: incoming.map((c) => ({ ...c, endSeconds: c.endSeconds ?? null, source, locked: true, provenance })), applied: true, reason: "manual chapters applied and locked", skippedLocked: 0 };
  }
  const lockedCount = current.filter((c) => c.locked).length;
  if (lockedCount > 0) {
    return { result: current, applied: false, reason: `refused: ${lockedCount} manually locked chapter(s) present`, skippedLocked: lockedCount };
  }
  return { result: incoming.map((c) => ({ ...c, endSeconds: c.endSeconds ?? null, source, locked: false, provenance })), applied: true, reason: `${source} chapters applied`, skippedLocked: 0 };
}
