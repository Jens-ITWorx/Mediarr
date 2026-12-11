/** OM088 — the feed's own chapters / transcript for one podcast episode. */
export type FeedExtrasResponse =
  | { kind: "chapters" | "transcript"; status: "none" | "unavailable" | "unreadable" }
  | { kind: "chapters"; status: "ok"; chapters: Array<{ startSeconds: number; title: string }> }
  | { kind: "transcript"; status: "ok"; text: string };

/** "4:05" or "1:02:03" for a chapter start. */
export function chapterClock(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}
