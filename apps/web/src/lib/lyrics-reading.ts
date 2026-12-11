/**
 * VI053: the reader's place in synced lyrics. Mediarr does not play audio, so "current" is the
 * line the reader picked; arrow keys move it, and it stays inside the lyrics.
 */
export function moveLyricsLine(current: number | null, key: string, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowDown" || key === "j") return current === null ? 0 : Math.min(count - 1, current + 1);
  if (key === "ArrowUp" || key === "k") return current === null ? 0 : Math.max(0, current - 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "Escape") return null;
  return current;
}
