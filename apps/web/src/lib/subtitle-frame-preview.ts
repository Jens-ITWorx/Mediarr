/**
 * VI059: the timing preview shows one chosen cue as it reads on screen: white text with a shadow at
 * the bottom of a 16:9 frame over the title's backdrop. Only cues the server sent text for can be
 * chosen; without text (or outside the privacy scope) the frame is not drawn.
 */
export interface PreviewCue {
  line: number;
  startMs: number;
  endMs: number;
  syncedStartMs: number;
  syncedEndMs: number;
  text?: string[] | undefined;
}

/** "1:02:03.450" or "2:03.450": a cue time as a player shows it. */
export function cueClock(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  const tail = `${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${tail}` : `${minutes}:${tail}`;
}

/** The cues that carry text, as choices labelled with their new start time and first words. */
export function previewCueChoices(cues: readonly PreviewCue[]): { index: number; label: string }[] {
  return cues.flatMap((cue, index) => {
    const first = cue.text?.find((line) => line.trim() !== "");
    if (!first) return [];
    const words = first.length > 40 ? `${first.slice(0, 39)}…` : first;
    return [{ index, label: `${cueClock(cue.syncedStartMs)} · ${words}` }];
  });
}
