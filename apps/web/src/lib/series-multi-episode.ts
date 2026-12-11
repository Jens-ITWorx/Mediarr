import { t } from "../i18n/messages.js";

interface EpisodeLike {
  identityId: string;
  episodeNumber: number;
  files: ReadonlyArray<{ id?: string | undefined; missing_since?: string | null | undefined }>;
}

export interface MultiEpisodeSpan {
  /** "E01–E02" or "E01, E03" — the episodes the one file covers */
  codes: string;
  /** the first covered episode carries the file; the others point back to it */
  first: boolean;
  text: string;
}

const code = (n: number) => `E${String(n).padStart(2, "0")}`;

/**
 * FS097: one present file that covers several episodes (S01E01-E02) is one linked set: every covered
 * row says so, so the second half neither looks missing nor counted twice. Only files with an id and
 * without a missing mark count; a file linked to a single episode adds nothing.
 */
export function multiEpisodeSpans(episodes: readonly EpisodeLike[]): Map<string, MultiEpisodeSpan> {
  const byFile = new Map<string, EpisodeLike[]>();
  for (const episode of episodes)
    for (const file of episode.files) {
      if (!file.id || file.missing_since) continue;
      const list = byFile.get(file.id) ?? [];
      if (!list.includes(episode)) list.push(episode);
      byFile.set(file.id, list);
    }
  const spans = new Map<string, MultiEpisodeSpan>();
  for (const covered of byFile.values()) {
    if (covered.length < 2) continue;
    const sorted = [...covered].sort((a, b) => a.episodeNumber - b.episodeNumber);
    const numbers = sorted.map((episode) => episode.episodeNumber);
    const contiguous = numbers.every((n, i) => i === 0 || n === numbers[i - 1]! + 1);
    const codes = contiguous
      ? `${code(numbers[0]!)}–${code(numbers.at(-1)!)}`
      : numbers.map(code).join(", ");
    sorted.forEach((episode, index) => {
      if (spans.has(episode.identityId)) return;
      spans.set(episode.identityId, {
        codes,
        first: index === 0,
        text:
          index === 0
            ? t("seriesMultiEpisode.carries", { codes })
            : t("seriesMultiEpisode.sharedWith", { episode: code(numbers[0]!), codes }),
      });
    });
  }
  return spans;
}
