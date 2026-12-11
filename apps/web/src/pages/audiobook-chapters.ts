import { t } from "../i18n/messages.js";
export interface ChapterDraft {
  title: string;
  start: string;
  end: string;
}
export interface ChapterValue {
  idx: number;
  title: string;
  startSeconds: number;
  endSeconds: number | null;
}

/** Accept seconds or a conventional mm:ss / hh:mm:ss timeline, retaining subsecond precision. */
export function parseChapterTime(value: string): number | null {
  const text = value.trim();
  if (!/^(?:\d+:){0,2}\d+(?:\.\d{1,3})?$/.test(text)) return null;
  const parts = text.split(":").map(Number);
  if (parts.length > 1 && parts.slice(1).some((part) => part >= 60)) return null;
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return Number.isFinite(seconds) ? seconds : null;
}

export function chapterPayload(drafts: ChapterDraft[], duration?: number | null): ChapterValue[] {
  let previousStart = -1;
  let previousEnd: number | null = null;
  return drafts.map((draft, idx) => {
    const prefix = t("residual.chapter_value0_1802e4", { value0: idx + 1 });
    const start = parseChapterTime(draft.start);
    const end = draft.end.trim() ? parseChapterTime(draft.end) : null;
    if (!draft.title.trim()) throw new Error(prefix + "enter a title.");
    if (start === null || (draft.end.trim() && end === null))
      throw new Error(prefix + "use seconds, mm:ss or hh:mm:ss for the time.");
    if (start < previousStart || (previousEnd !== null && start < previousEnd))
      throw new Error(prefix + "chapters must be in order and cannot overlap.");
    if (end !== null && end <= start) throw new Error(prefix + "the end must be after the start.");
    if (duration != null && (start > duration || (end !== null && end > duration)))
      throw new Error(prefix + "the time exceeds the audiobook duration.");
    previousStart = start;
    previousEnd = end ?? previousEnd;
    return { idx, title: draft.title.trim(), startSeconds: start, endSeconds: end };
  });
}
