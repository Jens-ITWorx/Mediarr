import { sql, type Db } from "@mediarr/database";

/**
 * FE110: search the podcast transcripts Mediarr already stored (speech-to-text, migration 0121) for
 * a word or phrase and answer which episodes say it and at what moment. Read-only; playing the
 * episode stays the job of the player (Audiobookshelf or the podcast app).
 */

export interface TranscriptCue {
  startSeconds: number;
  text: string;
}

const TIME = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/;

function seconds(stamp: string): number | null {
  const match = TIME.exec(stamp.trim());
  if (!match) return null;
  const [, h, m, s, ms] = match;
  return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms!.padEnd(3, "0")) / 1000;
}

/** WebVTT (or SRT) cues: start time and the cue text on one line. */
export function parseCues(content: string): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  for (const block of content.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const timing = lines.findIndex((line) => line.includes("-->"));
    if (timing < 0) continue;
    const start = seconds(lines[timing]!.split("-->")[0]!);
    if (start === null) continue;
    const text = lines
      .slice(timing + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) cues.push({ startSeconds: Math.round(start * 10) / 10, text });
  }
  return cues;
}

/** Cues that contain the query (case- and accent-insensitive). */
export function matchingCues(cues: readonly TranscriptCue[], query: string, limit = 5): TranscriptCue[] {
  const fold = (value: string) => value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  const needle = fold(query.trim());
  if (!needle) return [];
  return cues.filter((cue) => fold(cue.text).includes(needle)).slice(0, limit);
}

export interface TranscriptHit {
  episodeId: string;
  showId: string;
  showTitle: string;
  episodeTitle: string;
  publishedAt: string | null;
  matches: TranscriptCue[];
  /** the transcript was made from an older file than the one Mediarr has now */
  stale: boolean;
}

const MAX_TRANSCRIPTS = 200;

export async function searchTranscripts(db: Db, query: string): Promise<{ version: 1; query: string; searched: number; hits: TranscriptHit[] }> {
  const term = query.trim().slice(0, 100);
  if (term.length < 2) return { version: 1, query: term, searched: 0, hits: [] };
  const escaped = term.replace(/[\\%_]/g, (char) => `\\${char}`);
  const rows = await db
    .selectFrom("media_transcripts as t")
    .innerJoin("podcast_episodes as e", (join) => join.on(sql`t.resource_ref`, "=", sql`'podcast-episode:' || e.identity_id`))
    .innerJoin("podcast_shows as s", "s.identity_id", "e.show_identity_id")
    .select([
      "t.content",
      "t.file_asset_id",
      "e.identity_id as episodeId",
      "e.title as episodeTitle",
      "e.published_at as publishedAt",
      "e.file_asset_id as currentFile",
      "s.identity_id as showId",
      "s.title as showTitle",
    ])
    .where(sql<boolean>`lower(t.content) like ${`%${escaped.toLowerCase()}%`} escape '\\'`)
    .orderBy("e.published_at", "desc")
    .limit(MAX_TRANSCRIPTS)
    .execute();
  const hits: TranscriptHit[] = [];
  for (const row of rows) {
    const matches = matchingCues(parseCues(row.content), term);
    if (matches.length === 0) continue;
    hits.push({
      episodeId: row.episodeId,
      showId: row.showId,
      showTitle: row.showTitle,
      episodeTitle: row.episodeTitle,
      publishedAt: row.publishedAt,
      matches,
      stale: row.currentFile !== row.file_asset_id,
    });
  }
  return { version: 1, query: term, searched: rows.length, hits: hits.slice(0, 50) };
}
