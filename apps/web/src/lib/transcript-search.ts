import { t } from "../i18n/messages.js";

/** FE110: the answer of `/integrations/transcription/search`. */
export interface TranscriptHit {
  episodeId: string;
  showId: string;
  showTitle: string;
  episodeTitle: string;
  publishedAt: string | null;
  matches: { startSeconds: number; text: string }[];
  stale: boolean;
}

export interface TranscriptSearch {
  query: string;
  searched: number;
  hits: TranscriptHit[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function readTranscriptSearch(value: unknown): TranscriptSearch {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.hits)) throw new Error(t("transcriptSearch.invalid"));
  return {
    query: typeof value.query === "string" ? value.query : "",
    searched: typeof value.searched === "number" ? value.searched : 0,
    hits: value.hits.filter(isRecord).flatMap((hit): TranscriptHit[] =>
      typeof hit.episodeId === "string" && typeof hit.showId === "string" && Array.isArray(hit.matches)
        ? [{
            episodeId: hit.episodeId,
            showId: hit.showId,
            showTitle: typeof hit.showTitle === "string" ? hit.showTitle : "",
            episodeTitle: typeof hit.episodeTitle === "string" ? hit.episodeTitle : "",
            publishedAt: typeof hit.publishedAt === "string" ? hit.publishedAt : null,
            matches: hit.matches.filter(isRecord).flatMap((match) =>
              typeof match.startSeconds === "number" && typeof match.text === "string" ? [{ startSeconds: match.startSeconds, text: match.text }] : []
            ),
            stale: hit.stale === true,
          }]
        : []
    ),
  };
}

/** "1:02:03" / "4:05" moment in an episode. */
export function formatMoment(totalSeconds: number): string {
  const whole = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** A search runs only for two or more characters (the server ignores shorter queries too). */
export const canSearchTranscripts = (query: string): boolean => query.trim().length >= 2;
