/**
 * OM088 — chapters and transcripts a podcast feed publishes (podcast:chapters / podcast:transcript)
 * shown under the show notes. Parsing is pure and bounded; what cannot be read is reported as
 * unreadable instead of guessed. The fetch itself goes through the podcast routes' SafeHttpClient.
 */
export interface FeedChapter {
  startSeconds: number;
  title: string;
}

export const FEED_EXTRAS_MAX_BYTES = 1_000_000;
const MAX_CHAPTERS = 500;
const MAX_TRANSCRIPT_CHARS = 200_000;

/** Podcast namespace JSON chapters: { chapters: [{ startTime, title }] }. Null when unreadable. */
export function parseFeedChapters(raw: string): FeedChapter[] | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const list = (value as { chapters?: unknown })?.chapters;
  if (!Array.isArray(list)) return null;
  const chapters: FeedChapter[] = [];
  for (const entry of list) {
    const row = entry as { startTime?: unknown; title?: unknown; toc?: unknown };
    if (row.toc === false) continue;
    const start = typeof row.startTime === "number" ? row.startTime : Number(row.startTime);
    const title = typeof row.title === "string" ? row.title.replace(/\s+/g, " ").trim() : "";
    if (!Number.isFinite(start) || start < 0 || !title) continue;
    chapters.push({ startSeconds: Math.floor(start), title: title.slice(0, 300) });
    if (chapters.length === MAX_CHAPTERS) break;
  }
  chapters.sort((a, b) => a.startSeconds - b.startSeconds);
  return chapters;
}

export type TranscriptKind = "vtt" | "srt" | "json" | "html" | "text";

export function transcriptKind(contentType: string | null | undefined, url: string): TranscriptKind | null {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return "";
    }
  })();
  if (type === "text/vtt" || path.endsWith(".vtt")) return "vtt";
  if (type === "application/x-subrip" || type === "application/srt" || path.endsWith(".srt")) return "srt";
  if (type === "application/json" || path.endsWith(".json")) return "json";
  if (type === "text/html" || path.endsWith(".html") || path.endsWith(".htm")) return "html";
  if (type === "text/plain" || path.endsWith(".txt")) return "text";
  return null;
}

const TIMING = /^\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}/;

/** Plain readable transcript text; null when the format is unknown or nothing readable remains. */
export function transcriptText(raw: string, kind: TranscriptKind): string | null {
  let text: string;
  if (kind === "json") {
    try {
      const segments = (JSON.parse(raw) as { segments?: unknown }).segments;
      if (!Array.isArray(segments)) return null;
      const lines: string[] = [];
      let speaker: string | null = null;
      for (const segment of segments) {
        const row = segment as { body?: unknown; speaker?: unknown };
        if (typeof row.body !== "string" || !row.body.trim()) continue;
        const who = typeof row.speaker === "string" && row.speaker.trim() ? row.speaker.trim() : null;
        if (who && who !== speaker) lines.push(`${who}:`);
        speaker = who ?? speaker;
        lines.push(row.body.trim());
      }
      text = lines.join("\n");
    } catch {
      return null;
    }
  } else if (kind === "vtt" || kind === "srt") {
    const lines = raw.replace(/\r/g, "").split("\n");
    const kept: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === "WEBVTT" || trimmed.startsWith("WEBVTT ") || trimmed.startsWith("NOTE")) continue;
      if (/^\d+$/.test(trimmed) || TIMING.test(trimmed)) continue;
      const clean = trimmed.replace(/<[^>]+>/g, "").trim();
      if (clean && kept[kept.length - 1] !== clean) kept.push(clean);
    }
    text = kept.join("\n");
  } else if (kind === "html") {
    text = raw
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n");
  } else {
    text = raw.replace(/\r/g, "").trim();
  }
  if (!text.trim()) return null;
  return text.length > MAX_TRANSCRIPT_CHARS ? `${text.slice(0, MAX_TRANSCRIPT_CHARS)}…` : text;
}
